// Deterministic simulation of the GitHub REST API, the npm registry and the
// npm CLI used by the publish path. Tests run the REAL release scripts in a
// child process: a --import preload replaces global fetch AND replaces
// child_process.execFileSync through the node:child_process default object,
// so NO real npm/gh/git command can be executed by these tests. Any command
// outside the declared allowlist throws. No network, no real publishing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const SCRIPTS = join(ROOT, 'scripts', 'release');
export const FIXTURE_URL = pathToFileURL(fileURLToPath(import.meta.url)).href;
export const REPO = 'wojzj57/ag-psd-renderer';
export const SHA = 'a'.repeat(40);
export const MAIN_SHA = 'b'.repeat(40);
export const HEAD_SHA = 'c'.repeat(40);
export const VERSION = '0.1.0';
export const TAG = `v${VERSION}`;
export const TARBALL = `ag-psd-renderer-${VERSION}.tgz`;
export const REGISTRY = 'https://registry.npmjs.org/';
export const PKG_NAME = 'ag-psd-renderer';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const sha512 = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64');
const b64 = bytes => Buffer.from(bytes).toString('base64');
const unb64 = text => Buffer.from(text, 'base64');
const copy = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const isFullSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);

/** Real gzip bytes so tarball integrity is exercised, not simulated. */
export async function tarball(text = `payload of ${TAG}\n`) {
	const { gzipSync } = await import('node:zlib');
	return gzipSync(Buffer.from(text));
}

export function packageJson(version = VERSION) {
	return JSON.stringify({ name: PKG_NAME, version, private: true }, null, 2) + '\n';
}
export function packageLock(version = VERSION) {
	return JSON.stringify({ name: PKG_NAME, version, lockfileVersion: 3,
		packages: { '': { name: PKG_NAME, version } } }, null, 2) + '\n';
}
export const NOTES = `## [${VERSION}] - 2026-12-18\n\n### Features\n\n- packed release notes ([#17](https://github.com/${REPO}/pull/17))\n`;
export function changelog(section = NOTES) {
	return `# Changelog\n\n${section}\n## [0.0.1] - 2026-12-01\n\n- initial\n`;
}
export const notesOf = text => text.match(/## \[0\.1\.0\] - [\s\S]*?(?=\n## \[)/)[0].trim();
export function releasePr(overrides = {}) {
	return {
		number: 17, title: `chore(release): ${TAG}`, state: 'closed', merged: true,
		merged_at: '2026-12-17T00:00:00Z', merge_commit_sha: SHA,
		base: { ref: 'main', sha: MAIN_SHA, repo: { full_name: REPO } },
		head: { ref: 'automation/release', sha: HEAD_SHA, repo: { full_name: REPO } },
		user: { login: 'wojzj57' },
		...copy(overrides),
	};
}
export function releaseCommit(overrides = {}) {
	return {
		sha: SHA,
		commit: { message: `chore(release): ${TAG} (#17)` },
		parents: [{ sha: MAIN_SHA }],
		files: [{ filename: 'package.json', status: 'modified' },
			{ filename: 'package-lock.json', status: 'modified' },
			{ filename: 'CHANGELOG.md', status: 'modified' }],
		...copy(overrides),
	};
}
export const GITHUB_ACTIONS_APP_ID = 15368;
export function checkRuns(overrides = []) {
	return copy(overrides.length ? overrides : [
		{ name: 'CI / Required', conclusion: 'success', status: 'completed',
			app: { id: GITHUB_ACTIONS_APP_ID, slug: 'github-actions' }, started_at: '2026-12-17T01:00:00Z' },
		{ name: 'Validate PR', conclusion: 'success', status: 'completed',
			app: { id: GITHUB_ACTIONS_APP_ID, slug: 'github-actions' }, started_at: '2026-12-17T00:00:00Z' },
	]);
}
export function releaseWith(assets = [], overrides = {}) {
	return { id: 100, tag_name: TAG, name: TAG, body: '', target_commitish: SHA,
		draft: false, assets,
		upload_url: `https://uploads.github.com/repos/${REPO}/releases/100/assets{?name,label}`,
		...copy(overrides) };
}
export function asset(name, digest, size = 100) {
	const id = name === TARBALL ? 500 : 501;
	return { id, name, size, digest: `sha256:${digest}`,
		url: `https://api.github.com/repos/${REPO}/releases/assets/${id}`,
		browser_download_url: `https://github.com/${REPO}/releases/download/${TAG}/${name}` };
}

export function defaultState(options = {}) {
	return {
		sha: SHA, tag: TAG, version: VERSION, tarball: TARBALL,
		tags: { [TAG]: SHA }, releases: [], registry: null, registryBytes: null, assetsBytes: {},
		commits: { [SHA]: releaseCommit() },
		pullsForCommit: [releasePr()], pull: releasePr(),
		pullFiles: ['package.json', 'package-lock.json', 'CHANGELOG.md']
			.map(filename => ({ filename, status: 'modified' })),
		contents: { 'package.json': packageJson(), 'package-lock.json': packageLock(), 'CHANGELOG.md': changelog() },
		checks: checkRuns(), compare: 'behind',
		noCommitPulls: false, cliVersion: '11.5.1', publishFails: false,
		publishRuns: [{ id: 777, name: 'Publish', status: 'completed', conclusion: 'success',
			head_sha: SHA, head_branch: 'main', event: 'push',
			path: '.github/workflows/publish.yml', created_at: '2026-12-17T02:00:00Z' }],
		http: [], cli: [], writes: [], uploads: [],
		...copy(options),
	};
}

const json = data => ({ status: 200, body: Buffer.from(JSON.stringify(data)), headers: { 'content-type': 'application/json' } });
const missing = () => ({ status: 404, body: Buffer.from(JSON.stringify({ message: 'Not Found' })), headers: { 'content-type': 'application/json' } });
const bytesResponse = bytes => ({ status: 200, body: Buffer.from(bytes), headers: { 'content-type': 'application/octet-stream' } });

/** One HTTP request against the shared fake state. Mutates and saves state. */
export function http(stateFile, { method = 'GET', url, headers = {}, body } = {}) {
	const state = JSON.parse(readFileSync(stateFile, 'utf8'));
	const target = new URL(url);
	const path = target.pathname;
	const repoRoot = `/repos/${REPO}`;
	const prefix = path.startsWith(repoRoot) ? repoRoot : '';
	const rel = prefix ? path.slice(repoRoot.length).replace(/^\//, '') : path;
	const record = { method, host: target.host, path: path + (target.search ?? ''),
		accept: headers.Accept ?? headers.accept ?? '' };
	state.http.push(record);
	if (method !== 'GET') state.writes.push({ ...record, body: body ? b64(Buffer.from(body)) : null });
	const finish = response => { writeFileSync(stateFile, JSON.stringify(state)); return response; };
	const parts = rel.split('/').filter(Boolean);
	const query = target.searchParams;

	if (target.host === 'api.github.com') {
		if (path === '/graphql') {
			const payload = body ? JSON.parse(Buffer.from(body).toString('utf8')) : {};
			if (String(payload.query).includes('associatedPullRequests')) {
				const oid = payload.variables?.oid ?? state.sha;
				const nodes = oid === state.sha ? state.pullsForCommit.map(p => ({
					number: p.number, title: p.title, merged: p.merged, mergedAt: p.merged_at,
					baseRefName: p.base.ref, headRefName: p.head.ref,
					mergeCommit: { oid: p.merge_commit_sha ?? state.sha },
					repository: { nameWithOwner: REPO },
					baseRepository: { nameWithOwner: p.base.repo?.full_name ?? REPO },
					headRepositoryOwner: { login: String(p.head.repo?.full_name ?? REPO).split('/')[0] },
					isCrossRepository: (p.head.repo?.full_name ?? REPO) !== REPO,
					author: { login: p.user?.login ?? 'wojzj57' },
					files: { nodes: (p.files ?? ['package.json', 'package-lock.json', 'CHANGELOG.md']).map(path => ({ path })) },
				})) : [];
				return finish(json({ data: { repository: { object: { associatedPullRequests: { nodes } } } } }));
			}
			return finish(json({ errors: [{ message: 'unsupported graphql query' }] }));
		}
		if (rel === `commits/${state.sha}/pulls`) {
			return finish(state.noCommitPulls ? missing() : json(state.pullsForCommit));
		}
		if (rel.startsWith('commits/') && rel.endsWith('/pulls') && state.noCommitPulls) {
			return finish(missing());
		}
		if (rel === `pulls/${state.pull.number}`) return finish(json(state.pull));
		if (rel === `pulls/${state.pull.number}/files`) return finish(json(state.pullFiles));
		if (rel.startsWith('compare/')) {
			return finish(json({ status: state.compare,
				ahead_by: state.compare === 'ahead' ? 3 : 0,
				behind_by: state.compare === 'behind' ? 3 : 0 }));
		}
		if (rel.startsWith('commits/') && rel.endsWith('/check-runs')) {
			const page = Number(query.get('page') ?? 1);
			const perPage = Number(query.get('per_page') ?? 100);
			const batch = state.checks.slice((page - 1) * perPage, page * perPage);
			return finish(json({ total_count: state.checks.length, check_runs: batch }));
		}
		if (rel.startsWith('commits/') && rel.endsWith('/status')) {
			return finish(json({ state: 'success', statuses: [] }));
		}
		if (rel.startsWith('commits/')) {
			const commit = state.commits[rel.slice('commits/'.length)] ?? state.commits[state.sha];
			return finish(commit ? json(commit) : missing());
		}
		if (rel.startsWith('contents/')) {
			const key = decodeURIComponent(rel.slice('contents/'.length));
			const text = state.contents[key];
			if (text === undefined) return finish(missing());
			const onSha = query.get('ref');
			if (onSha && onSha !== state.sha && onSha !== SHA) return finish(missing());
			return finish(json({ name: key, path: key, sha: 'f'.repeat(40), encoding: 'base64', content: b64(text) }));
		}
		if (rel.startsWith('git/ref/tags/')) {
			const tag = rel.slice('git/ref/tags/'.length);
			return finish(state.tags[tag] ? json({ ref: `refs/tags/${tag}`, object: { type: 'commit', sha: state.tags[tag] } }) : missing());
		}
		if (rel.startsWith('actions/runs')) {
			return finish(json({ total_count: (state.publishRuns ?? []).length,
				workflow_runs: state.publishRuns ?? [] }));
		}
		if (rel === 'git/refs' && method === 'POST') {
			const payload = JSON.parse(Buffer.from(body).toString('utf8'));
			const tag = payload.ref.replace('refs/tags/', '');
			if (state.tags[tag]) return finish({ status: 422, body: Buffer.from(JSON.stringify({ message: 'Reference already exists' })), headers: {} });
			assert.ok(isFullSha(payload.sha), 'tag target must be a full SHA');
			state.tags[tag] = payload.sha;
			return finish({ status: 201, ...json({ ref: payload.ref, object: { type: 'commit', sha: payload.sha } }) });
		}
		if (rel === 'releases' && method === 'POST') {
			const payload = JSON.parse(Buffer.from(body).toString('utf8'));
			const id = 100 + state.releases.length;
			const release = { id, tag_name: payload.tag_name, name: payload.name,
				body: payload.body, target_commitish: payload.target_commitish, draft: false,
				assets: [], upload_url: `https://uploads.github.com/repos/${REPO}/releases/${id}/assets{?name,label}` };
			state.releases.push(release);
			return finish({ status: 201, ...json(release) });
		}
		if (rel === 'releases') {
			const page = Number(query.get('page') ?? 1);
			return finish(json(page > 1 ? [] : state.releases));
		}
		if (rel.startsWith('releases/tags/')) {
			const release = state.releases.find(r => r.tag_name === rel.slice('releases/tags/'.length));
			return finish(release ? json(release) : missing());
		}
		if (/^releases\/\d+\/assets$/.test(rel)) {
			const release = state.releases.find(r => r.id === Number(parts[1]));
			return finish(json(release?.assets ?? []));
		}
		if (rel.startsWith('releases/assets/')) {
			const id = Number(parts[2]);
			const found = state.releases.flatMap(r => r.assets).find(a => a.id === id);
			if (!found || state.assetsBytes[found.name] === undefined) return finish(missing());
			return finish(bytesResponse(unb64(state.assetsBytes[found.name])));
		}
		return finish(missing());
	}

	if (target.host === 'uploads.github.com' && method === 'POST') {
		const id = Number(parts.at(-2));
		const release = state.releases.find(r => r.id === id);
		if (!release) return finish(missing());
		const name = query.get('name');
		if (!name) return finish({ status: 422, body: Buffer.from('missing name'), headers: {} });
		if (release.assets.some(a => a.name === name)) {
			return finish({ status: 422, body: Buffer.from(JSON.stringify({ message: 'already_exists' })), headers: {} });
		}
		const bytes = Buffer.from(body);
		const assetId = 500 + state.uploads.length;
		const created = { id: assetId, name, size: bytes.length, digest: `sha256:${sha256(bytes)}`,
			url: `https://api.github.com${repoRoot}/releases/assets/${assetId}`,
			browser_download_url: `https://github.com/${REPO}/releases/download/${state.tag}/${name}` };
		release.assets.push(created);
		state.assetsBytes[name] = b64(bytes);
		state.uploads.push({ name, size: bytes.length, digest: sha256(bytes) });
		return finish({ status: 201, ...json(created) });
	}

	if (target.host === 'github.com' && rel.startsWith('releases/download/')) {
		const name = parts.at(-1);
		return finish(state.assetsBytes[name] === undefined ? missing() : bytesResponse(unb64(state.assetsBytes[name])));
	}

	if (target.host === 'registry.npmjs.org') {
		if (path === `/${PKG_NAME}/${state.version}`) {
			return finish(state.registry ? json(state.registry) : missing());
		}
		if (path === `/${PKG_NAME}/latest`) {
			return finish(state.latest ? json(state.latest) : missing());
		}
		if (path === `/${PKG_NAME}/-/${state.tarball}`) {
			return finish(state.registryBytes === null ? missing() : bytesResponse(unb64(state.registryBytes)));
		}
		return finish(missing());
	}
	return finish(missing());
}

/** One simulated CLI invocation against the shared fake state. */
export function cli(stateFile, { name, args }) {
	const state = JSON.parse(readFileSync(stateFile, 'utf8'));
	state.cli.push({ name, args });
	const finish = result => { writeFileSync(stateFile, JSON.stringify(state)); return result; };
	if (name === 'npm' && args[0] === '--version') return finish({ code: 0, stdout: `${state.cliVersion}\n` });
	if (name === 'npm' && args[0] === 'publish') {
		if (state.publishFails) return finish({ code: 1, stdout: '', stderr: 'EPUBLISH simulated failure' });
		const file = args[1];
		assert.ok(file, 'npm publish needs a tarball path');
		const bytes = readFileSync(file);
		state.registry = { version: state.version,
			dist: { integrity: sha512(bytes), tarball: `${REGISTRY}${PKG_NAME}/-/${state.tarball}` } };
		state.registryBytes = b64(bytes);
		return finish({ code: 0, stdout: `+ ${PKG_NAME}@${state.version}\n` });
	}
	return finish({ code: 1, stdout: '', stderr: `undeclared command refused: ${name} ${args.join(' ')}` });
}

// The preload is a self-contained ESM module. __FIXTURE__ is replaced with a
// JSON string literal (a file:// URL), so no quoting ambiguity is possible.
const PRELOAD = `
import { readFileSync } from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { http, cli } from __FIXTURE__;
const stateFile = process.env.FAKE_STATE;
const asBytes = body => body === undefined || body === null ? undefined
	: Buffer.isBuffer(body) ? body : typeof body === 'string' ? Buffer.from(body)
	: Buffer.from(body instanceof ArrayBuffer ? new Uint8Array(body) : body);

globalThis.fetch = async (url, init = {}) => {
	const response = http(stateFile, {
		method: init.method ?? 'GET', url: String(url),
		headers: Object.fromEntries(new Headers(init.headers ?? {}).entries()),
		body: asBytes(init.body),
	});
	return new Response(response.body, { status: response.status, headers: response.headers });
};

// Replace the CJS default object so ESM named imports of execFileSync see it.
// Only declared commands are simulated; everything else is a hard failure.
childProcess.execFileSync = (file, args = [], options = {}) => {
	const name = typeof file === 'string' ? file.split(/[\\\\/]/).pop().replace(/\\.cmd$/, '') : '';
	if ((name !== 'npm' && name !== 'gh') || !Array.isArray(args)) {
		throw new Error('fake environment refuses to execute ' + String(file));
	}
	const result = cli(stateFile, { name, args });
	if (options.stdio === 'inherit' && result.stdout) process.stdout.write(result.stdout);
	if (result.code !== 0) {
		const error = new Error('Command failed: ' + name + ' ' + args.join(' '));
		error.status = result.code;
		if (options.stdio === 'inherit' && result.stderr) process.stderr.write(result.stderr);
		throw error;
	}
	return result.stdout ?? '';
};
syncBuiltinESMExports();
`;

/** Sandbox exposing real script execution, state inspection and temp dirs. */
export async function sandbox(options = {}) {
	const dir = await mkdtemp(join(tmpdir(), 'ag-psd-publish-'));
	const stateFile = join(dir, 'state.json');
	await mkdir(dir, { recursive: true });
	await writeFile(stateFile, JSON.stringify(defaultState(options.state)));
	await writeFile(join(dir, 'preload.mjs'), PRELOAD.replace('__FIXTURE__', JSON.stringify(FIXTURE_URL)));
	const outputFile = join(dir, 'output.txt');
	const common = {
		FAKE_STATE: stateFile,
		NODE_OPTIONS: `--import ${pathToFileURL(join(dir, 'preload.mjs')).href}`,
		GITHUB_OUTPUT: outputFile,
		GITHUB_REPOSITORY: REPO,
		GITHUB_TOKEN: 'fake-token',
		GITHUB_SHA: SHA,
		GITHUB_REF: 'refs/heads/main',
		GITHUB_EVENT_NAME: 'push',
		VERSION, TAG, RELEASE_SHA: SHA,
	};
	return {
		dir, stateFile, outputFile,
		async state() { return JSON.parse(await readFile(stateFile, 'utf8')); },
		async patch(values) {
			const current = JSON.parse(await readFile(stateFile, 'utf8'));
			await writeFile(stateFile, JSON.stringify({ ...current, ...copy(values) }));
		},
		async output() { return readFile(outputFile, 'utf8').catch(() => ''); },
		/** Run a real release-path script with the fake service. */
		run(script, env = {}, args = []) {
			const file = script.includes('/') || script.includes('\\') ? resolve(ROOT, script) : join(SCRIPTS, script);
			return spawnSync(process.execPath, [file, ...args], {
				cwd: ROOT, encoding: 'utf8', timeout: 30000,
				env: { ...process.env, ...common, ...env },
			});
		},
		/** Simulate the workflow's artifact directory for one release. */
		async artifacts({ tgz, sums = true, digest, extra = [], subdir = 'artifacts' } = {}) {
			const artifactDir = join(dir, subdir);
			await mkdir(artifactDir, { recursive: true });
			if (tgz) await writeFile(join(artifactDir, TARBALL), tgz);
			if (sums && tgz) await writeFile(join(artifactDir, 'SHA256SUMS'), `${sha256(tgz)}  ${TARBALL}\n`);
			if (sums && !tgz) await writeFile(join(artifactDir, 'SHA256SUMS'), `${digest ?? '0'.repeat(64)}  ${TARBALL}\n`);
			for (const [name, content] of extra) await writeFile(join(artifactDir, name), content);
			return artifactDir;
		},
		async files(subdir = 'artifacts') { return (await readdir(join(dir, subdir))).sort(); },
		async read(subdir = 'artifacts', name) { return readFile(join(dir, subdir, name)); },
		async cleanup() { await rm(dir, { recursive: true, force: true }); },
	};
}

/** Assert a script succeeded; include stdout/stderr in the failure message. */
export function ok(result) {
	assert.equal(result.status, 0, `expected success, got ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
	return result;
}
/** Assert a script failed with a matching reason. */
export function fails(result, pattern) {
	assert.notEqual(result.status, 0, `expected failure but succeeded\nstdout: ${result.stdout}`);
	const text = `${result.stdout}\n${result.stderr}`;
	assert.match(text, pattern);
	return result;
}
export const outputs = text => Object.fromEntries(text.trim().split('\n').filter(Boolean)
	.map(line => { const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)]; }));
export const writesTo = (state, method, pathPart) => state.writes.filter(w =>
	w.method === method && w.path.includes(pathPart));
export const fetchedSearch = state => state.http.filter(r => r.path.includes('search'));
