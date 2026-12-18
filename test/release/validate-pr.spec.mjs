// Behavioral tests for validate-pr.mjs: run the real validator as a child
// process against a local mock GitHub API. No network, no npm install, no
// assertions about other workers' scripts.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { describe, it } from 'mocha';
import { changelogSection, prependChangelog } from '../../scripts/release/changelog-lib.mjs';
import { GENESIS_SHA } from '../../scripts/release/history.mjs';

const REPO = 'wojzj57/ag-psd-renderer';
const RUN_ID = '123456';
const hex = s => 'f' + Buffer.from(s).toString('hex');
const sha = v => createHash('sha1').update(v).digest('hex');
const FEAT_MERGE = sha('feat-merge');
// The release PR's base is a real post-genesis main merge, never GENESIS_SHA.
const BASE = FEAT_MERGE;
const HEAD = 'h'.repeat(40);

const packageJson = version => JSON.stringify({ name: 'ag-psd-renderer', version, private: true }, null, 2) + '\n';
const lockJson = version => JSON.stringify({ name: 'ag-psd-renderer', version, lockfileVersion: 3,
	packages: { '': { name: 'ag-psd-renderer', version } } }, null, 2) + '\n';

const mergeCommit = { oid: FEAT_MERGE, message: 'feat: add a target (#7)\n',
	associatedPullRequests: { nodes: [{ number: 7, title: 'feat: add a target',
		baseRefName: 'main', headRefName: 'feature', headRepositoryOwner: { login: 'wojzj57' },
		mergeCommit: { oid: FEAT_MERGE }, mergedAt: '2026-12-18T00:00:00Z', url: 'x' }] } };
const genesis = { oid: GENESIS_SHA, message: 'docs: initial\n', associatedPullRequests: { nodes: [] } };

let state;

function reset({
	version = '0.1.0', firstStable = false, date = '2026-12-18',
	title = 'chore(release): v0.2.0', runId = RUN_ID,
	paths = ['package.json', 'package-lock.json', 'CHANGELOG.md'],
	commitCount = 1, headRepo = REPO, headRef = 'automation/release',
	base = BASE, head = HEAD, body = null,
	basePackage = packageJson(version), baseLock = lockJson(version),
	baseChangelog = '# Changelog\n',
	headFiles = null, run = null, staleHead = null,
} = {}) {
	const nextVersion = firstStable ? '1.0.0' : '0.2.0';
	const releaseTitleText = `chore(release): v${nextVersion}`;
	title = title === 'chore(release): v0.2.0' ? releaseTitleText : title;
	const message = body ?? `${title}\n\nRelease-Date: ${date}\nFirst-Stable: ${String(firstStable)}\nRelease-Run: ${runId}\n`;
	const changes = [{ index: 0, number: 7, title: 'feat: add a target' }];
	const dateLine = `## [${nextVersion}] - ${date}`;
	const changelog = prependChangelog(baseChangelog,
		changelogSection({ version: nextVersion, date, changes, repo: REPO }));
	const generated = {
		'package.json': JSON.stringify({ ...JSON.parse(basePackage), version: nextVersion }, null, 2) + '\n',
		'package-lock.json': JSON.stringify({ ...JSON.parse(baseLock), version: nextVersion,
			packages: { ...JSON.parse(baseLock).packages, '': { ...JSON.parse(baseLock).packages[''], version: nextVersion } } }, null, 2) + '\n',
		'CHANGELOG.md': changelog,
	};
	state = {
		version, nextVersion, date, title, runId, message, dateLine, changes, generated,
		pr: {
			number: 5, state: 'open', title, commits: commitCount,
			base: { ref: 'main', sha: base },
			head: { ref: headRef, sha: staleHead ?? head, repo: { full_name: headRepo } },
		},
		run: run ?? { repository: { full_name: REPO }, path: '.github/workflows/release-pr.yml',
			head_branch: 'main', head_sha: base, event: firstStable ? 'workflow_dispatch' : 'push',
			display_title: firstStable ? 'Prepare Release 1.0.0' : 'Prepare Release' },
		files: paths.map(filename => ({ filename, status: 'modified' })),
		blobs: { [base]: { ...generated, 'package.json': basePackage, 'package-lock.json': baseLock, 'CHANGELOG.md': baseChangelog },
			[head]: headFiles ?? generated },
	};
	return state;
}

function graphql(query, variables) {
	const { oid } = variables;
	if (query.includes('history(first:') && !query.includes('file(path:')) {
		// Newest-first main history starting exactly at the fixed base SHA.
		return { data: { repository: { object: { history: {
			pageInfo: { hasNextPage: false, endCursor: null },
			nodes: [mergeCommit, genesis],
		} } } } };
	}
	if (query.includes('oid message committedDate')) {
		return { data: { repository: { object: { oid, message: state.message,
			committedDate: `${state.date}T12:00:00Z`, committer: { date: `${state.date}T12:00:00Z` } } } } };
	}
	// blobAt: field aliases are hex-encoded paths.
	const out = { oid };
	for (const [path, text] of Object.entries(state.blobs[oid] ?? {})) out[hex(path)] = { object: { text } };
	return { data: { repository: { object: out } } };
}

const handler = (req, res) => {
	const url = new URL(req.url, 'http://localhost');
	const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
	if (url.pathname === '/graphql') {
		let body = '';
		req.on('data', chunk => body += chunk);
		req.on('end', () => send(200, graphql(JSON.parse(body).query, JSON.parse(body).variables)));
		return;
	}
	const path = url.pathname.replace(`/repos/${REPO}/`, '');
	if (path === 'pulls/5') return send(200, state.pr);
	if (path === 'pulls/5/files') return send(200, state.files);
	if (path === 'tags') return send(200, []);
	if (path === `actions/runs/${state.runId}` || path.startsWith('actions/runs/')) return send(200, state.run);
	return send(404, { message: `Unexpected ${req.method} ${url.pathname}` });
};

const server = createServer(handler);
let apiBase, graphqlUrl;

const execFileAsync = promisify(execFile);

/** Always asynchronous: a synchronous spawn would block this test's mock API. */
async function runValidator(overrides = {}) {
	const env = {
		...process.env,
		GITHUB_API_BASE: apiBase,
		GITHUB_GRAPHQL_URL: graphqlUrl,
		GITHUB_TOKEN: 'test-token',
		GITHUB_REPOSITORY: REPO,
		PR_NUMBER: '5',
		PR_TITLE: state.title,
		PR_HEAD_SHA: HEAD,
		PR_BASE_SHA: BASE,
		...overrides,
	};
	try {
		const { stdout, stderr } = await execFileAsync(process.execPath,
			['scripts/release/validate-pr.mjs'], { env, cwd: process.cwd(), timeout: 10000 });
		return { code: 0, out: stdout + stderr };
	} catch (error) {
		return { code: error.code === 'ETIMEDOUT' ? 'ETIMEDOUT' : 1,
			out: String(error.stdout ?? '') + String(error.stderr ?? '') + String(error.message ?? '') };
	}
}

describe('validate-pr behavior', () => {
	before(done => server.listen(0, '127.0.0.1', () => {
		apiBase = `http://127.0.0.1:${server.address().port}`;
		graphqlUrl = `${apiBase}/graphql`;
		done();
	}));
	after(done => server.close(done));

	it('passes a correctly generated release PR', async () => {
		reset();
		const r = await runValidator();
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /Release PR #5 verified/);
	});

	it('rejects a release title from a fork (no trusted provenance)', async () => {
		reset({ headRepo: 'someone-else/ag-psd-renderer', paths: [], headFiles: {
			'package.json': packageJson('0.1.0'), 'package-lock.json': lockJson('0.1.0') } });
		const r = await runValidator();
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /reserves the release form/);
	});

	it('rejects a release PR from the wrong branch', async () => {
		reset({ headRef: 'feature' });
		const r = await runValidator();
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /must come from automation\/release/);
	});

	it('rejects a release PR with extra or missing files (sorted comparison)', async () => {
		reset({ paths: ['CHANGELOG.md', 'package.json', 'evil.mjs'] });
		const r = await runValidator();
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /must change exactly/);
		reset({ paths: ['package.json', 'package-lock.json', 'CHANGELOG.md'] });
		assert.equal((await runValidator()).code, 0);
	});

	it('rejects a tampered generated file', async () => {
		reset();
		state.blobs[HEAD]['package.json'] = packageJson('9.9.9');
		const r = await runValidator();
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /does not match the content generated/);
	});

	it('rejects a stale PR head SHA', async () => {
		reset({ staleHead: 'a'.repeat(40) });
		const r = await runValidator();
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /PR head moved/);
	});

	it('rejects a stale PR base SHA', async () => {
		reset({ base: 'b'.repeat(40) });
		const r = await runValidator();
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /PR base moved/);
	});

	it('rejects a mismatched PR title', async () => {
		reset();
		const r = await runValidator({ PR_TITLE: 'chore(release): v9.9.9' });
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /PR_TITLE does not match/);
	});

	it('rejects an unexpected workflow run source, event or SHA', async () => {
		reset({ run: { repository: { full_name: REPO }, path: '.github/workflows/ci.yml',
			head_branch: 'main', head_sha: BASE, event: 'push' } });
		assert.match((await runValidator()).out, /is not \.github\/workflows\/release-pr\.yml/);
		reset({ run: { repository: { full_name: REPO }, path: '.github/workflows/release-pr.yml',
			head_branch: 'main', head_sha: 'c'.repeat(40), event: 'push' } });
		assert.match((await runValidator()).out, /head_sha != PR base/);
		reset({ run: { repository: { full_name: REPO }, path: '.github/workflows/release-pr.yml',
			head_branch: 'main', head_sha: BASE, event: 'schedule' } });
		assert.match((await runValidator()).out, /has event schedule/);
	});

	it('rejects a Release-Date that differs from the commit committer UTC date', async () => {
		reset({ date: '2026-12-17' });
		state.message = `${state.title}\n\nRelease-Date: 2026-12-18\nFirst-Stable: false\nRelease-Run: ${RUN_ID}\n`;
		const r = await runValidator();
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /committer UTC date/);
	});

	it('accepts a cross-day retry whose date matches its own commit', async () => {
		reset({ date: '2026-12-17' });
		const r = await runValidator();
		assert.equal(r.code, 0, r.out);
	});

	it('requires workflow_dispatch for First-Stable', async () => {
		reset({ firstStable: true, run: { repository: { full_name: REPO },
			path: '.github/workflows/release-pr.yml', head_branch: 'main', head_sha: BASE, event: 'push' } });
		const r = await runValidator();
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /First-Stable requires a workflow_dispatch/);
		reset({ firstStable: true });
		assert.equal((await runValidator()).code, 0);
		assert.match((await runValidator()).out, /v1\.0\.0/);
	});

	it('rejects First-Stable with an ordinary workflow_dispatch run', async () => {
		reset({ firstStable: true, run: { repository: { full_name: REPO },
			path: '.github/workflows/release-pr.yml', head_branch: 'main', head_sha: BASE,
			event: 'workflow_dispatch', display_title: 'Prepare Release' } });
		const r = await runValidator();
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /"Prepare Release 1\.0\.0" run/);
	});

	it('rejects 1.0.0 without First-Stable', async () => {
		reset({ version: '0.9.0', firstStable: false });
		const r = await runValidator();
		assert.equal(r.code, 1, r.out);
	});

	it('rejects a multi-commit release PR', async () => {
		reset({ commitCount: 2 });
		const r = await runValidator();
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /exactly one commit/);
	});

	it('protects ordinary PR version fields even when the files list omits them', async () => {
		reset();
		state.pr.title = 'docs: update guide';
		state.pr.head.ref = 'docs-branch';
		state.pr.commits = 2;
		// A truncated / renamed listing must not skip the version comparison.
		state.files = [{ filename: 'docs/guide.md', status: 'modified' }];
		state.blobs[HEAD] = { 'package.json': packageJson('0.2.0'), 'package-lock.json': lockJson('0.1.0') };
		const r = await runValidator({ PR_TITLE: 'docs: update guide' });
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /must not change package\.json version/);
		state.blobs[HEAD]['package.json'] = packageJson('0.1.0');
		assert.equal((await runValidator({ PR_TITLE: 'docs: update guide' })).code, 0);
	});

	it('protects package-lock packages[""].version in ordinary PRs', async () => {
		reset();
		state.pr.title = 'chore: deps';
		state.pr.head.ref = 'deps';
		state.pr.commits = 2;
		state.files = [{ filename: 'package-lock.json', status: 'renamed', previous_filename: 'npm-shrinkwrap.json' }];
		state.blobs[HEAD] = { 'package.json': packageJson('0.1.0'), 'package-lock.json': JSON.stringify({ ...JSON.parse(lockJson('0.1.0')),
			packages: { ...JSON.parse(lockJson('0.1.0')).packages,
				'': { ...JSON.parse(lockJson('0.1.0')).packages[''], version: '0.2.0' } } }, null, 2) + '\n' };
		const r = await runValidator({ PR_TITLE: 'chore: deps' });
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /packages\[""\]\.version/);
	});

	it('allows ordinary dependency changes without touching versions', async () => {
		reset();
		state.pr.title = 'chore: deps';
		state.pr.head.ref = 'deps';
		state.pr.commits = 2;
		state.files = [{ filename: 'package-lock.json', status: 'modified' }];
		const lock = JSON.parse(lockJson('0.1.0'));
		lock.packages['node_modules/example'] = { version: '1.0.0' };
		state.blobs[HEAD] = { 'package.json': packageJson('0.1.0'), 'package-lock.json': JSON.stringify(lock, null, 2) + '\n' };
		const r = await runValidator({ PR_TITLE: 'chore: deps' });
		assert.equal(r.code, 0, r.out);
		assert.match(r.out, /version fields unchanged/);
	});

	it('rejects a non-conventional PR title', async () => {
		reset();
		state.pr.title = 'random title';
		state.pr.head.ref = 'feature';
		state.pr.commits = 1;
		state.files = [];
		const r = await runValidator({ PR_TITLE: 'random title' });
		assert.equal(r.code, 1, r.out);
		assert.match(r.out, /not a Conventional Commit/);
	});
});
