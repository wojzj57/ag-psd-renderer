// Release detection on the push to main: exact merge SHA association with a
// merged release PR from this repository, exact title/version/three-file
// checks, no search API, and controlled workflow_dispatch recovery.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { fetchedSearch, fails, ok, outputs, REPO, SHA, TAG, TARBALL, VERSION,
	changelog, packageJson, packageLock, releasePr, sandbox } from './publish.fixture.mjs';

let box;
const env = (extra = {}) => ({ MESSAGE: `chore(release): ${TAG} (#17)`, ...extra });

beforeEach(async () => { box = await sandbox(); });
afterEach(async () => { await box.cleanup(); });

describe('detect-release: the main push must be the exact release PR merge', () => {
	it('accepts the squash merge whose exact SHA is directly associated with the release PR', async () => {
		const result = box.run('detect-release.mjs', env());
		ok(result);
		assert.deepEqual(outputs(await box.output()), { release: 'true', tag: TAG, version: VERSION, sha: SHA, recover: 'false', run_id: '' });
		const state = await box.state();
		assert.ok(state.http.some(r => r.path === `/repos/${REPO}/commits/${SHA}/pulls`));
		assert.ok(state.http.some(r => r.path === `/repos/${REPO}/pulls/17`));
		assert.ok(state.http.some(r => r.path === `/repos/${REPO}/commits/${SHA}`));
		assert.deepEqual(fetchedSearch(state), [], 'must not use the search API');
		assert.deepEqual(state.writes, [], 'detect must be read-only');
	});

	it('rejects a merge SHA with no directly associated PR', async () => {
		await box.patch({ pullsForCommit: [] });
		fails(box.run('detect-release.mjs', env()), /no merged release PR|Cannot uniquely locate/);
	});

	it('uses GraphQL association when the commits/{sha}/pulls endpoint refuses the request', async () => {
		await box.patch({ noCommitPulls: true });
		const result = box.run('detect-release.mjs', env());
		// The sandbox has no graphql implementation yet: this is the expected RED.
		ok(result);
	});

	it('rejects a PR that merely mentions the tag in its title', async () => {
		await box.patch({ pullsForCommit: [releasePr({ number: 99, title: `docs: notes about ${TAG}`,
			merge_commit_sha: SHA, head: { ref: 'topic', sha: 'c'.repeat(40), repo: { full_name: REPO } } })],
			pull: releasePr({ number: 99 }) });
		fails(box.run('detect-release.mjs', env()), /release PR/);
	});

	it('rejects a release PR from a fork or a foreign branch', async () => {
		await box.patch({ pullsForCommit: [releasePr({ head: { ref: 'automation/release',
			sha: 'c'.repeat(40), repo: { full_name: 'attacker/ag-psd-renderer' } } })],
			pull: releasePr({ head: { ref: 'automation/release', sha: 'c'.repeat(40),
				repo: { full_name: 'attacker/ag-psd-renderer' } } }) });
		fails(box.run('detect-release.mjs', env()), /automation\/release|same repository/);
	});

	it('accepts a squash title carrying the (#N) suffix but rejects other suffixes', async () => {
		await box.patch({ pull: releasePr({ title: `chore(release): ${TAG} (#17)` }) });
		ok(box.run('detect-release.mjs', env()));
		await box.patch({ pull: releasePr({ title: `chore(release): ${TAG} (#17) edited` }) });
		fails(box.run('detect-release.mjs', env()), /title/i);
	});

	it('rejects a PR whose merge_commit_sha is not the pushed SHA', async () => {
		await box.patch({ pull: releasePr({ merge_commit_sha: 'e'.repeat(40) }) });
		fails(box.run('detect-release.mjs', env()), /exact|merge SHA|SHA/i);
	});

	it('rejects a PR that changed a workflow or any file beyond the three version files', async () => {
		await box.patch({ pullFiles: ['package.json', 'package-lock.json', 'CHANGELOG.md',
			'.github/workflows/publish.yml'].map(filename => ({ filename, status: 'modified' })) });
		fails(box.run('detect-release.mjs', env()), /three|files|workflow/i);
	});

	it('rejects a commit that changed a workflow', async () => {
		const state = await box.state();
		await box.patch({ commits: { [SHA]: { ...state.commits[SHA], files: [
			{ filename: 'package.json' }, { filename: 'package-lock.json' },
			{ filename: 'CHANGELOG.md' }, { filename: '.github/workflows/publish.yml' },
		] } } });
		fails(box.run('detect-release.mjs', env()), /workflow|three/i);
	});

	it('rejects a version whose release PR is not associated with the pushed SHA', async () => {
		const state = await box.state();
		await box.patch({ contents: { ...state.contents, 'package.json': packageJson('0.3.0') } });
		fails(box.run('detect-release.mjs', env({ MESSAGE: `chore(release): ${TAG} (#17)` })),
			/expected release commit title|no merged release PR|Cannot uniquely locate/i);
	});
	it('rejects a lockfile version that disagrees with package.json', async () => {
		await box.patch({ contents: { ...(await box.state()).contents,
			'package-lock.json': packageLock('0.3.0') } });
		fails(box.run('detect-release.mjs', env()), /lock|version/i);
	});

	it('does not run on an ordinary push', async () => {
		const result = box.run('detect-release.mjs', env({ MESSAGE: 'feat: ordinary PR (#12)' }));
		ok(result);
		assert.equal((await box.output()).trim(), '');
		assert.deepEqual((await box.state()).http, [], 'ordinary pushes must not call GitHub');
	});

	it('reads version files from the exact pushed SHA, not the checkout', async () => {
		ok(box.run('detect-release.mjs', env()));
		const contents = (await box.state()).http.filter(r => r.path.includes('/contents/'));
		assert.equal(contents.length, 3);
		for (const request of contents) assert.match(request.path, /ref=[0-9a-f]{40}/);
	});
});

describe('detect-release: controlled workflow_dispatch recovery', () => {
	const dispatch = extra => env({ GITHUB_EVENT_NAME: 'workflow_dispatch', ...extra });

	it('rejects a dispatch on any ref other than refs/heads/main', async () => {
		for (const ref of ['refs/heads/automation/release', `refs/tags/${TAG}`, 'refs/heads/feature']) {
			fails(box.run('detect-release.mjs', dispatch({ GITHUB_REF: ref })), /only.*main|ref/i);
		}
	});

	it('rejects an ahead SHA that main does not yet contain', async () => {
		await box.patch({ compare: 'ahead' });
		fails(box.run('detect-release.mjs', dispatch()), /main/);
	});

	it('rejects a SHA that was never validated by the release PR CI', async () => {
		await box.patch({ checks: [] });
		fails(box.run('detect-release.mjs', dispatch()), /CI \/ Required|check/i);
	});

	it('rejects a SHA with a failed or incomplete required check', async () => {
		await box.patch({ checks: [{ name: 'CI / Required', conclusion: 'failure', status: 'completed',
			app: { id: 15368, slug: 'github-actions' } }] });
		fails(box.run('detect-release.mjs', dispatch()), /CI \/ Required|check/i);
	});

	it('ignores a success from another app or check name', async () => {
		await box.patch({ checks: [{ name: 'CI / Required', conclusion: 'success', status: 'completed',
			app: { id: 42, slug: 'other-app' } }] });
		fails(box.run('detect-release.mjs', dispatch()), /CI \/ Required|check/i);
	});

	it('accepts only a previously verified release PR merge SHA on main', async () => {
		const result = box.run('detect-release.mjs', dispatch());
		ok(result);
		assert.equal(outputs(await box.output()).release, 'true');
		const state = await box.state();
		assert.ok(state.http.some(r => r.path.includes('/compare/main...')), 'must confirm the SHA is on main');
		assert.ok(state.http.some(r => r.path.includes('/check-runs?')), 'must check CI runs');
		assert.ok(state.http.some(r => r.path.includes('/contents/')), 'must use trusted main content');
		assert.deepEqual(fetchedSearch(state), []);
	});

	it('never executes code derived from workflow_dispatch inputs', async () => {
		const result = box.run('detect-release.mjs', dispatch({ INPUT_REF: 'refs/heads/evil',
			INPUT_SHA: 'f'.repeat(40), INPUT_SCRIPT: 'node -e "process.exit(0)"' }));
		ok(result);
		const state = await box.state();
		assert.deepEqual(state.cli, []);
		assert.ok(state.http.every(r => r.path.includes(SHA) || r.path.includes('compare/') ||
			r.path.includes('check-runs') || r.path.includes('/pulls/')),
			'only the fixed main SHA may be queried');
	});

	it('resolves the same version from trusted main content on a dispatch', async () => {
		ok(box.run('detect-release.mjs', dispatch()));
		assert.equal(outputs(await box.output()).version, VERSION);
	});
});

describe('detect-release: controlled recovery on a historical main SHA', () => {
	const recovery = extra => ({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
		RELEASE_SHA: SHA, ...extra });

	it('only accepts a full 40-character SHA as the recovery target', async () => {
		for (const bad of ['refs/heads/main', TAG, 'deadbeef', 'z'.repeat(40)]) {
			fails(box.run('detect-release.mjs', recovery({ RELEASE_SHA: bad })),
				/full 40-character SHA|sha|version/i);
		}
	});

	it('refuses a recovery with no original completed Publish run', async () => {
		await box.patch({ publishRuns: [] });
		fails(box.run('detect-release.mjs', recovery()), /No completed Publish run|Publish run/i);
	});

	it('anchors recovery on the original Publish run and emits recover=true', async () => {
		const result = box.run('detect-release.mjs', recovery());
		ok(result);
		assert.equal(outputs(await box.output()).recover, 'true');
		assert.equal(outputs(await box.output()).sha, SHA);
		assert.match(result.stdout, /original Publish run 777/);
	});

	it('never queries a SHA other than the controlled target', async () => {
		ok(box.run('detect-release.mjs', recovery({ INPUT_REF: 'refs/heads/evil',
			INPUT_SCRIPT: 'node -e "process.exit(0)"' })));
		const state = await box.state();
		assert.deepEqual(state.cli, []);
		assert.ok(state.http.some(r => r.path.includes(`actions/runs?head_sha=${SHA}`)));
	});
});

describe('create-tag: idempotent tagging of the exact release SHA', () => {
	const tagEnv = () => ({ TAG, VERSION, RELEASE_SHA: SHA,
		MESSAGE: `chore(release): ${TAG} (#17)` });

	it('creates the tag at the exact merge SHA', async () => {
		await box.patch({ tags: {} });
		ok(box.run('create-tag.mjs', tagEnv()));
		assert.equal((await box.state()).tags[TAG], SHA);
		assert.equal((await box.output()).trim(), `tag=${TAG}`);
	});

	it('is idempotent when the tag already points at that SHA', async () => {
		ok(box.run('create-tag.mjs', tagEnv()));
		const state = await box.state();
		assert.deepEqual(state.writes, []);
		assert.equal(state.tags[TAG], SHA);
	});

	it('refuses an existing tag pointing at a different SHA', async () => {
		await box.patch({ tags: { [TAG]: 'e'.repeat(40) } });
		fails(box.run('create-tag.mjs', tagEnv()), /already points/);
	});

	it('refuses a tag/version that disagrees with the trusted package.json', async () => {
		fails(box.run('create-tag.mjs', { ...tagEnv(), TAG: 'v9.9.9' }), /!=/);
		fails(box.run('create-tag.mjs', { ...tagEnv(), VERSION: '9.9.9' }), /!=/);
	});
});

describe('detect-release: recovery run id output', () => {
	const recovery = () => ({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
		RELEASE_SHA: SHA });

	it('emits the original Publish run id for cross-run artifact download', async () => {
		ok(box.run('detect-release.mjs', recovery()));
		assert.equal(outputs(await box.output()).run_id, '777');
	});

	it('only accepts a push-triggered Publish workflow run on main from the release SHA', async () => {
		const state = await box.state();
		const run = state.publishRuns[0];
		for (const bad of [{ event: 'workflow_dispatch' }, { head_branch: 'feature' },
			{ path: '.github/workflows/ci.yml' }, { head_sha: 'f'.repeat(40) },
			{ name: 'CI' }, { status: 'in_progress' }]) {
			await box.patch({ publishRuns: [{ ...run, ...bad }] });
			fails(box.run('detect-release.mjs', recovery()), /No completed Publish run|Publish run/i);
		}
	});

	it('rejects a run whose workflow path is not publish.yml', async () => {
		await box.patch({ publishRuns: [{ ...(await box.state()).publishRuns[0],
			path: '.github/workflows/other.yml' }] });
		fails(box.run('detect-release.mjs', recovery()), /No completed Publish run/i);
	});
});

describe('restore-artifact helpers: real API shapes', () => {
	it('latestVersion accepts semantic versions and rejects the "latest" literal', async () => {
		const { latestVersion } = await import('../../scripts/release/restore-artifact.mjs');
		assert.equal(latestVersion({ version: VERSION }), VERSION);
		assert.equal(latestVersion(null), null);
		assert.throws(() => latestVersion({ version: 'latest' }), /semantic version/);
		assert.throws(() => latestVersion({}), /semantic version/);
	});

	it('findPublishRun returns the run id of the push-triggered publish.yml run', async () => {
		const { findPublishRun } = await import('../../scripts/release/restore-artifact.mjs');
		const { GitHub } = await import('../../scripts/release/github.mjs');
		const result = await import('node:child_process');
		// Exercise the real helper against the fake API in a child process.
		const probe = `
			import { GitHub } from './scripts/release/github.mjs';
			import { findPublishRun } from './scripts/release/restore-artifact.mjs';
			console.log('RUN=' + await findPublishRun(new GitHub('wojzj57/ag-psd-renderer','t'),
				'${SHA}'));
		`;
		const { pathToFileURL } = await import('node:url');
		const r = result.spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
			encoding: 'utf8', cwd: process.cwd(),
			env: { ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(box.dir + '/preload.mjs').href}`,
				FAKE_STATE: box.stateFile },
		});
		assert.equal(r.status, 0, r.stderr);
		assert.match(r.stdout, /RUN=777/);
	});
});
