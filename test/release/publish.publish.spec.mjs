// Publishing: the OIDC job publishes the exact tested tarball once and never
// clobbers; the GitHub job fills in a missing release/assets using the release
// commit's own CHANGELOG section as notes.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { asset, fails, notesOf, ok, REPO, releaseWith, SHA, TAG, TARBALL, VERSION,
	changelog, packageJson, packageLock, sandbox, sha256, sha512, tarball } from './publish.fixture.mjs';

let box;
let bytes;
let artifactDir;

/** A verified registry state matching the local tarball. */
const published = () => ({ version: VERSION,
	dist: { integrity: sha512(bytes), tarball: `https://registry.npmjs.org/ag-psd-renderer/-/${TARBALL}` } });
const onRegistry = publishedBytes => ({
	registry: published(), registryBytes: (publishedBytes ?? bytes).toString('base64') });

const env = (extra = {}) => ({ ARTIFACT_DIR: artifactDir, GITHUB_SHA: SHA, ...extra });

beforeEach(async () => {
	box = await sandbox();
	bytes = await tarball();
	artifactDir = await box.artifacts({ tgz: bytes });
});
afterEach(async () => { await box.cleanup(); });

describe('publish.mjs: OIDC npm publishing', () => {
	it('requires npm >= 11.5.1 before doing anything else', async () => {
		await box.patch({ cliVersion: '10.9.2' });
		fails(box.run('publish.mjs', env(), ['npm']), /11\.5\.1/);
		assert.deepEqual((await box.state()).writes, []);
	});

	it('publishes exactly the verified .tgz with provenance and no duplicate publish', async () => {
		ok(box.run('publish.mjs', env(), ['npm']));
		const state = await box.state();
		const publish = state.cli.filter(c => c.name === 'npm' && c.args[0] === 'publish');
		assert.equal(publish.length, 1);
		assert.ok(publish[0].args.includes(join(artifactDir, TARBALL)));
		assert.ok(publish[0].args.includes('--provenance'));
		assert.equal(state.registry.dist.integrity, sha512(bytes));
		assert.equal(sha256(Buffer.from(state.registryBytes, 'base64')), sha256(bytes));
		// A rerun after npm success must not publish again.
		ok(box.run('publish.mjs', env(), ['npm']));
		assert.equal((await box.state()).cli.filter(c => c.args[0] === 'publish').length, 1);
	});

	it('rejects a registry version whose integrity does not match the tested tarball', async () => {
		await box.patch({ registry: { version: VERSION,
			dist: { integrity: sha512(await tarball('different payload')),
				tarball: `https://registry.npmjs.org/ag-psd-renderer/-/${TARBALL}` } },
			registryBytes: (await tarball('different payload')).toString('base64') });
		fails(box.run('publish.mjs', env(), ['npm']), /integrity|different|registry/i);
		assert.equal((await box.state()).cli.filter(c => c.args[0] === 'publish').length, 0);
	});

	it('rejects a registry version with a different tarball byte content', async () => {
		await box.patch(onRegistry(await tarball('other bytes')));
		fails(box.run('publish.mjs', env(), ['npm']), /registry.*differs|bytes|sha256/i);
	});

	it('never runs npm ci in the OIDC job', async () => {
		ok(box.run('publish.mjs', env(), ['npm']));
		assert.ok((await box.state()).cli.every(c => !(c.name === 'npm' && c.args[0] === 'ci')));
	});

	it('verifies tag/registry consistency before publishing', async () => {
		await box.patch({ tags: { [TAG]: 'e'.repeat(40) } });
		fails(box.run('publish.mjs', env(), ['npm']), /tag/i);
	});
});

describe('publish.mjs: GitHub Release from the release commit changelog', () => {
	it('creates the release with the exact CHANGELOG.md version section as notes', async () => {
		await box.patch(onRegistry());
		ok(box.run('publish.mjs', env(), ['github']));
		const state = await box.state();
		assert.equal(state.releases.length, 1);
		assert.equal(state.releases[0].tag_name, TAG);
		assert.equal(state.releases[0].target_commitish, SHA);
		assert.equal(state.releases[0].body.trim(),
			notesOf(changelog()));
		assert.ok(state.releases[0].body.includes('packed release notes'));
		assert.ok(!state.releases[0].body.includes('## [0.0.1]'), 'notes must not include older sections');
		assert.deepEqual(state.http.filter(r => r.path.includes('graphql') || r.path.includes('/search')), [],
			'must not recompute notes from PRs');
	});

	it('reads CHANGELOG.md through the API at the exact release SHA', async () => {
		await box.patch(onRegistry());
		ok(box.run('publish.mjs', env(), ['github']));
		const reads = (await box.state()).http.filter(r => r.path.includes('/contents/CHANGELOG.md'));
		assert.equal(reads.length, 1);
		assert.ok(reads[0].path.includes(`ref=${SHA}`));
	});

	it('refuses to create a release when the changelog section is missing', async () => {
		await box.patch({ ...onRegistry(),
			contents: { 'package.json': packageJson(), 'package-lock.json': packageLock(),
				'CHANGELOG.md': changelog('## [0.0.1] - 2026-12-01\n\n- old\n') } });
		fails(box.run('publish.mjs', env(), ['github']), /changelog|section|notes/i);
		assert.equal((await box.state()).releases.length, 0);
	});

	it('uploads missing assets without clobber and refuses byte conflicts', async () => {
		await box.patch({ ...onRegistry(),
			releases: [releaseWith([], { body: notesOf(changelog()) })] });
		ok(box.run('publish.mjs', env(), ['github']));
		let state = await box.state();
		assert.deepEqual(state.uploads.map(u => u.name).sort(), ['SHA256SUMS', TARBALL]);
		assert.equal(state.uploads.find(u => u.name === TARBALL).digest, sha256(bytes));
		assert.deepEqual(state.cli, [], 'asset uploads use the API, not gh release upload --clobber');

		// A rerun with identical assets is a no-op, not an overwrite.
		ok(box.run('publish.mjs', env(), ['github']));
		state = await box.state();
		assert.equal(state.uploads.length, 2);
		assert.equal(state.releases.length, 1);

		// An existing asset with different bytes is a hard stop.
		await box.patch({ releases: [releaseWith([asset(TARBALL, 'f'.repeat(64))])],
			assetsBytes: { [TARBALL]: (await tarball('conflicting bytes')).toString('base64') } });
		fails(box.run('publish.mjs', env(), ['github']), /conflict|differ|clobber/i);
		assert.equal((await box.state()).uploads.length, 2);
	});

	it('verifies an existing release notes body against the changelog section', async () => {
		const notes = notesOf(changelog());
		await box.patch({ ...onRegistry(),
			releases: [releaseWith([asset(TARBALL, sha256(bytes), bytes.length),
				asset('SHA256SUMS', sha256(await box.read('artifacts', 'SHA256SUMS')))])],
			assetsBytes: { [TARBALL]: bytes.toString('base64'),
				'SHA256SUMS': (await box.read('artifacts', 'SHA256SUMS')).toString('base64') } });
		// First create with the correct body via a fresh release entry.
		await box.patch({ releases: [{ ...releaseWith([]), body: notes }] });
		ok(box.run('publish.mjs', env(), ['github']));
		const state = await box.state();
		assert.equal(state.releases[0].body, notes);
	});

	it('rejects mismatched registry version or integrity before touching GitHub', async () => {
		await box.patch({ registry: { version: '0.9.9', dist: { integrity: sha512(bytes) } } });
		fails(box.run('publish.mjs', env(), ['github']), /version|registry/i);
		assert.deepEqual((await box.state()).writes, []);
	});

	it('does not require OIDC permissions in the GitHub job', async () => {
		await box.patch(onRegistry());
		const result = box.run('publish.mjs', env({ GITHUB_TOKEN: 'fake-token', ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' }), ['github']);
		ok(result);
	});
});

describe('verify-artifacts.mjs and recovery of the tested tarball', () => {
	it('writes SHA256SUMS for exactly one expected tarball', async () => {
		const dir = await box.artifacts({ tgz: bytes, sums: false, subdir: 'pack' });
		ok(box.run('verify-artifacts.mjs', { VERSION }, [dir]));
		assert.deepEqual(await box.files('pack'), ['SHA256SUMS', TARBALL]);
		assert.equal((await box.read('pack', 'SHA256SUMS')).toString(), `${sha256(bytes)}  ${TARBALL}\n`);
	});

	it('rejects extra, missing or misnamed pack output', async () => {
		fails(box.run('verify-artifacts.mjs', {}, []), /usage|argument/i);
		const dir = await box.artifacts({ tgz: bytes, subdir: 'pack2',
			extra: [['extra.tgz', 'junk']] });
		fails(box.run('verify-artifacts.mjs', {}, [dir]), /unexpected|exactly one/i);
	});

	it('restores the exact original .tgz from a verified GitHub release asset', async () => {
		await box.patch({ registry: published(), registryBytes: null,
			releases: [releaseWith([asset(TARBALL, sha256(bytes), bytes.length)])],
			assetsBytes: { [TARBALL]: bytes.toString('base64') } });
		const dir = await box.artifacts({ tgz: null, sums: true, digest: sha256(bytes), subdir: 'restored' });
		ok(box.run('publish.mjs', env({ ARTIFACT_DIR: dir }), ['restore']));
		assert.deepEqual(await box.files('restored'), ['SHA256SUMS', TARBALL]);
		assert.deepEqual(await box.read('restored', TARBALL), bytes);
		assert.equal((await box.read('restored', 'SHA256SUMS')).toString(), `${sha256(bytes)}  ${TARBALL}\n`);
	});

	it('rejects a restored asset whose bytes do not match the registry integrity', async () => {
		const other = await tarball('conflicting bytes');
		await box.patch({ registry: published(), registryBytes: null,
			releases: [releaseWith([asset(TARBALL, sha256(other), other.length)])],
			assetsBytes: { [TARBALL]: other.toString('base64') } });
		const dir = await box.artifacts({ tgz: null, sums: true, digest: sha256(bytes), subdir: 'restored2' });
		fails(box.run('publish.mjs', env({ ARTIFACT_DIR: dir }), ['restore']), /integrity|differ|conflict/i);
	});
});

describe('publish.mjs: controlled recovery and npm latest protection', () => {
	it('refuses to publish an older version on the default latest tag', async () => {
		const latest = { version: '9.0.0', dist: { integrity: sha512(await tarball('newest')),
			tarball: 'https://registry.npmjs.org/ag-psd-renderer/-/ag-psd-renderer-9.0.0.tgz' } };
		await box.patch({ contents: {}, latest });
		// The fake registry is keyed by path; make /latest resolve to that version.
		ok(box.run('publish.mjs', env(), ['npm']));
		const publish = (await box.state()).cli.filter(c => c.name === 'npm' && c.args[0] === 'publish');
		assert.equal(publish.length, 1);
		assert.ok(publish[0].args.includes('--tag'), 'older versions must use a non-latest dist-tag');
		assert.ok(publish[0].args.includes(`release-${VERSION}`));
	});

	it('rejects an existing release with empty notes instead of silently succeeding', async () => {
		await box.patch(onRegistry());
		await box.patch({ releases: [releaseWith([])] });
		fails(box.run('publish.mjs', env(), ['github']), /empty or wrong notes|refusing to clobber/i);
		assert.deepEqual((await box.state()).uploads, []);
	});

	it('only restores bytes bound by the tested-artifact hash', async () => {
		const other = await tarball('unverified bytes existing on GitHub');
		await box.patch({ registry: null, registryBytes: null,
			releases: [releaseWith([asset(TARBALL, sha256(other), other.length)])],
			assetsBytes: { [TARBALL]: other.toString('base64') } });
		const dir = await box.artifacts({ tgz: null, sums: true, digest: sha256(bytes), subdir: 'binding' });
		fails(box.run('publish.mjs', env({ ARTIFACT_DIR: dir }), ['restore']),
			/hash binding|differs|integrity/i);
		assert.equal((await box.state()).cli.some(c => c.args[0] === 'publish'), false,
			'unverified existing assets must never be published to npm');
	});

	it('uses the plural releases/tags REST endpoint when resuming a release', async () => {
		await box.patch(onRegistry());
		ok(box.run('publish.mjs', env(), ['github']));
		const paths = (await box.state()).http.map(r => r.path);
		assert.ok(paths.some(p => p.includes(`/releases/tags/${TAG}`)));
		assert.ok(!paths.some(p => p.includes(`/releases/tag/${TAG}`)), 'invalid singular endpoint');
	});
});

describe('publish.mjs: registry latest is a semantic version', () => {
	it('accepts a /latest metadata response whose version is a real semver', async () => {
		await box.patch({ latest: { version: VERSION, dist: { integrity: sha512(bytes),
			tarball: `https://registry.npmjs.org/ag-psd-renderer/-/${TARBALL}` } } });
		ok(box.run('publish.mjs', env(), ['npm']));
		const publish = (await box.state()).cli.filter(c => c.args[0] === 'publish');
		assert.equal(publish.length, 1);
		assert.ok(!publish[0].args.includes('--tag'), 'same version stays on latest');
	});

	it('uses a non-latest dist-tag only when latest is a newer version', async () => {
		await box.patch({ latest: { version: '9.0.0', dist: { integrity: sha512(await tarball('newest')) } } });
		ok(box.run('publish.mjs', env(), ['npm']));
		const publish = (await box.state()).cli.filter(c => c.args[0] === 'publish');
		assert.ok(publish[0].args.includes(`release-${VERSION}`));
	});

	it('rejects a /latest response that is not a semantic version', async () => {
		await box.patch({ latest: { version: 'latest' } });
		fails(box.run('publish.mjs', env(), ['npm']), /registry.*version|semver|latest/i);
		assert.equal((await box.state()).cli.some(c => c.args[0] === 'publish'), false);
	});
});

describe('check-npm.mjs: Node 24 npm self-check', () => {
	it('accepts the bundled npm when it satisfies 11.5.1', async () => {
		ok(box.run('check-npm.mjs'));
		assert.deepEqual((await box.state()).cli, [{ name: 'npm', args: ['--version'] }]);
	});
	it('rejects an npm older than 11.5.1 without installing anything', async () => {
		await box.patch({ cliVersion: '10.9.2' });
		fails(box.run('check-npm.mjs'), /11\.5\.1/);
		assert.ok((await box.state()).cli.every(c => c.args[0] !== 'install'));
	});
});

describe('publish.mjs restore: the downloaded original artifact is the authority', () => {
	it('reuses the original tested .tgz and validates registry integrity', async () => {
		await box.patch(onRegistry());
		ok(box.run('publish.mjs', env(), ['restore']));
		const state = await box.state();
		assert.equal(state.cli.some(c => c.args[0] === 'publish'), false);
		assert.ok(state.http.some(r => r.path.includes(`/releases/tags/${TAG}`)) ||
			state.http.some(r => r.path.includes(`/git/ref/tags/${TAG}`)));
		assert.equal(sha256(await box.read('artifacts', TARBALL)), sha256(bytes));
	});

	it('refuses a downloaded artifact whose bytes do not match its SHA256SUMS', async () => {
		const other = await tarball('tampered artifact');
		await writeFile(join(artifactDir, TARBALL), other);
		fails(box.run('publish.mjs', env(), ['restore']), /conflicts with|hash binding|differs/i);
	});
});
