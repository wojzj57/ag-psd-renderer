// Runs scripts/release/prepare-release.mjs against a REAL local bare git remote
// and a mocked native fetch. No network, no npm install, no token leaves the
// process. Exported so prepare*.spec.mjs can assert prepare's behaviour.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SOURCE = join(ROOT, 'scripts', 'release');
const PREPARE = join(SOURCE, 'prepare-release.mjs');
const DEPENDENCIES = ['github.mjs', 'plan.mjs', 'conventional.mjs', 'changelog-lib.mjs', 'history.mjs'];
const REPO = 'wojzj57/ag-psd-renderer';
const WORKFLOW = '.github/workflows/release-pr.yml';
const isSha = value => /^[0-9a-f]{40}$/.test(value ?? '');
const RESPONSE = data => ({
	ok: true, status: 200,
	text: async () => JSON.stringify(data),
	json: async () => data,
});
const git = (args, cwd, env) => execFileSync('git', args,
	{ cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Create an isolated git fixture backed by a real bare remote. */
export async function createFixture(event = 'push') {
	const dir = await mkdtemp(join(tmpdir(), 'prepare-release-'));
	const bare = join(dir, 'origin.git');
	const work = join(dir, 'work');
	execFileSync('git', ['init', '-q', '--bare', bare]);
	await mkdir(join(work, 'scripts', 'release'), { recursive: true });
	await mkdir(join(work, '.github', 'workflows'), { recursive: true });
	execFileSync('git', ['init', '-q'], { cwd: work });
	const local = (args, env) => git(args, work, env);
	local(['config', 'user.email', 'base@example.com']);
	local(['config', 'user.name', 'base']);
	await copyPrepare(work);
	for (const file of ['package.json', 'package-lock.json', 'CHANGELOG.md']) {
		await copyFile(join(ROOT, file), join(work, file));
	}
	// The initial main commit is the 0.1.0 genesis boundary in the fixture.
	local(['add', '-A']);
	local(['commit', '-qm', 'chore: fixture genesis']);
	local(['remote', 'add', 'origin', bare]);
	local(['push', '-q', 'origin', 'HEAD:refs/heads/main']);
	const genesis = local(['rev-parse', 'HEAD']);
	// A releasable feature merge above the genesis boundary.
	await writeFile(join(work, 'src.txt'), 'fixture feature\n');
	local(['add', '-A']);
	local(['commit', '-qm', 'feat: add a feature (#42)']);
	local(['push', '-q', 'origin', 'HEAD:refs/heads/main']);
	const base = local(['rev-parse', 'HEAD']);

	const api = createApi({ bare, work, base, genesis, event });
	return {
		dir, work, bare, base, genesis, api, event,
		local,
		tip: ref => git(['rev-parse', '--verify', ref], bare).trim(),
		cleanup: async () => {
			// Windows may briefly hold a file handle after a spawned git process.
			for (let attempt = 0; attempt < 5; attempt++) {
				try { await rm(dir, { recursive: true, force: true }); return; }
				catch (error) {
					if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code) || attempt === 4) throw error;
					await new Promise(resolve => setTimeout(resolve, 50));
				}
			}
		},
		read: file => readFile(join(work, file), 'utf8'),
		env: (overrides = {}) => ({
			GITHUB_REPOSITORY: REPO,
			GITHUB_TOKEN: 'workflow-read-token',
			RELEASE_TOKEN: 'personal-pat',
			GITHUB_SHA: base,
			GITHUB_RUN_ID: '4242',
			GITHUB_ACTOR: 'wojzj57',
			GITHUB_EVENT_NAME: event,
			FIRST_STABLE_RELEASE: 'false',
			AUTOMERGE_RELEASE: 'true',
			...overrides,
		}),
	};
}

async function copyPrepare(work) {
	await copyFile(PREPARE, join(work, 'scripts', 'release', 'prepare-release.mjs'));
	for (const dep of DEPENDENCIES) await copyFile(join(SOURCE, dep), join(work, 'scripts', 'release', dep));
}

/** Deterministic stub of the GitHub REST + GraphQL API over a real git remote. */
function createApi({ bare, work, base, genesis, event }) {
	const GENESIS = 'd3c12b4e9908edde05269ad74670b0ff78f2e055';
	const prs = [];
	const runs = new Map();
	const calls = [];
	const failures = [];
	let nextPr = 17;
	let mainSha = base;
	const branch = 'refs/heads/automation/release';
	const refTip = () => {
		try { return git(['rev-parse', '--verify', branch], bare).trim(); }
		catch { return null; }
	};
	const tip = () => refTip();
	const changeNodes = () => [{
		number: 42, title: 'feat: add a feature', mergedAt: '2026-12-01T00:00:00Z',
		mergeCommit: { oid: base },
		baseRefName: 'main', headRefName: 'feature-42',
		headRepositoryOwner: { login: 'wojzj57' }, url: `https://github.com/${REPO}/pull/42`,
	}];
	const run = (id, overrides = {}) => ({
		id: Number(id), repository: { full_name: REPO }, workflow: { path: WORKFLOW },
		head_branch: 'main', head_sha: mainSha, event,
		display_title: overrides.display_title ?? 'Prepare Release', ...overrides,
	});
	const registerRun = r => { runs.set(String(r.id), r); return r; };
	registerRun(run('4242'));

	const rest = (method, path, body) => {
		calls.push({ kind: 'rest', method, path, body });
		// Simulate a run that died after the branch push but before the PR write.
		for (const failure of failures) {
			if (failure.method === method && failure.path === path) {
				failures.splice(failures.indexOf(failure), 1);
				if (method === 'PATCH') {
					// GitHub recomputes the PR head from the branch after a push,
					// even when the metadata PATCH itself fails.
					const pr = prs.find(p => `pulls/${p.number}` === path);
					if (pr) pr.head = { ...pr.head, sha: tip() };
				}
				throw failure.error ?? new Error(`Injected ${method} ${path} failure`);
			}
		}
		let m;
		if ((m = /^actions\/runs\/(\d+)$/.exec(path))) {
			if (!runs.has(m[1])) throw new Error(`No such workflow run ${m[1]}`);
			return runs.get(m[1]);
		}
		if ((m = /^collaborators\/(.+)\/permission$/.exec(path))) return { permission: 'admin' };
		if (/^branches\/main$/.test(path)) return { commit: { sha: mainSha } };
		if ((m = /^compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(path))) {
			let status = 'diverged';
			try {
				git(['merge-base', '--is-ancestor', m[1], m[2]], bare);
				status = m[1] === m[2] ? 'identical' : 'ahead';
			} catch { status = 'diverged'; }
			return { status };
		}
		if ((m = /^pulls\/(\d+)$/.exec(path))) {
			const pr = prs.find(p => p.number === Number(m[1]));
			if (!pr) throw new Error(`Unknown PR ${m[1]}`);
			if (method === 'PATCH') {
				Object.assign(pr, body);
				// A PATCH never moves the head; GitHub recomputes it from the branch.
				pr.head = { ...pr.head, sha: tip() };
				return { ...pr };
			}
			return { ...pr };
		}
		if (path === 'tags') return [];
		if (path === 'pulls' && method === 'GET') {
			return prs.filter(p => p.state === 'open').map(p => ({ ...p }));
		}
		if (path === 'pulls' && method === 'POST') {
			assert.equal(body.base, 'main');
			assert.equal(body.head, 'automation/release');
			const pr = {
				number: nextPr++, state: 'open', title: body.title, body: body.body,
				// A personal PAT creates PRs authored by a human, not a bot.
				user: { login: 'wojzj57', type: 'User' },
				base: { ref: 'main', sha: mainSha },
				head: { ref: 'automation/release', sha: tip(), repo: { full_name: REPO } },
			};
			prs.push(pr);
			return { number: pr.number };
		}
		throw new Error(`Unexpected REST ${method} ${path}`);
	};
	const graphql = (query, variables) => {
		calls.push({ kind: 'graphql', query, variables });
		if (query.includes('history(first:')) {
			const oid = variables.oid;
			const all = git(['log', '--first-parent', '--format=%H', oid === GENESIS ? genesis : oid], bare).split('\n');
			// plan.mjs uses a hardcoded genesis SHA for the real repository;
			// present our fixture's real genesis commit under that oid.
			const oids = all.filter(s => isSha(s)).map((s, i, a) => i === a.length - 1 ? GENESIS : s);
			const real = (c) => c === GENESIS ? genesis : c;
			const from = variables.after ? oids.indexOf(variables.after) : 0;
			const nodes = oids.slice(from, from + 100).map(c => {
				const subject = git(['log', '-1', '--format=%s', real(c)], bare);
				const pr = /\(#(\d+)\)$/.exec(subject);
				return {
					oid: c, message: git(['log', '-1', '--format=%B', real(c)], bare),
					associatedPullRequests: { nodes: pr ? changeNodes()
						.map(p => ({ ...p, number: Number(pr[1]), mergeCommit: { oid: c } })) : [] },
				};
			});
			return { repository: { object: { oid: oids[0], history: {
				pageInfo: { hasNextPage: false, endCursor: null }, nodes,
			} } } };
		}
		if (query.includes('ref(qualifiedName')) {
			const oid = tip();
			return { repository: { ref: oid ? { target: { oid } } : null } };
		}
		if (query.includes('... on Commit') && query.includes('parents(')) {
			const oid = variables.oid;
			const at = args => git(args.map(a => a.replace('$oid', oid)), bare);
			return { repository: { object: oid === tip() ? {
				oid, message: at(['log', '-1', '--format=%B', '$oid']),
				parents: { nodes: at(['log', '-1', '--format=%P', '$oid'])
					.split(/\s+/).filter(Boolean).map(p => ({ oid: p })) },
			} : null } };
		}
		if (query.includes('pullRequest(number')) {
			const pr = prs.find(p => p.number === variables.number);
			return { repository: { pullRequest: pr
				? { id: `PR_${pr.number}`, autoMergeRequest: pr.autoMerge ?? null } : null } };
		}
		if (query.includes('enablePullRequestAutoMerge')) {
			const pr = prs.find(p => `PR_${p.number}` === variables.pullRequestId);
			if (!pr) throw new Error('enablePullRequestAutoMerge: unknown PR');
			assert.ok(query.includes('expectedHeadOid'), 'must pin expectedHeadOid');
			assert.ok(query.includes('SQUASH'), 'merge method must be SQUASH');
			assert.equal(variables.oid, pr.head.sha, 'expectedHeadOid must be the verified PR head');
			pr.autoMerge = { mergeMethod: 'SQUASH', enabledAt: '2026-12-18T00:00:00Z' };
			return { enablePullRequestAutoMerge: { clientMutationId: null } };
		}
		throw new Error(`Unexpected GraphQL query: ${query.slice(0, 80)}`);
	};
	const fetch = async (url, init = {}) => {
		const endpoint = String(url);
		if (globalThis.__prepareFetchHook) globalThis.__prepareFetchHook(String(url), init);
		const body = init.body ? JSON.parse(init.body) : undefined;
		const isGraphql = endpoint === 'https://api.github.com/graphql';
		assert.ok(isGraphql || endpoint.startsWith(`https://api.github.com/repos/${REPO}/`), `Unexpected URL ${endpoint}`);
		assert.ok(init.headers.Authorization?.startsWith('Bearer '), 'Missing bearer token');
		const path = endpoint.replace(`https://api.github.com/repos/${REPO}/`, '').replace(/\?(.*)$/, '');
		// github.mjs returns response.json().data for GraphQL, but the whole
		// parsed body for REST.
		return RESPONSE(isGraphql
			? { data: graphql(body.query, body.variables) }
			: rest(init.method, path, body));
	};

	return {
		fetch, calls, prs, runs, registerRun, run,
		get mainSha() { return mainSha; },
		setMain: sha => {
			mainSha = sha;
			// GitHub refreshes every open PR's base.sha when main advances.
			for (const pr of prs) pr.base = { ...pr.base, sha };
		},
		get tip() { return tip(); },
		autoMerge(number, method = 'SQUASH') {
			const pr = prs.find(p => p.number === number);
			pr.autoMerge = { mergeMethod: method, enabledAt: '2026-12-17T00:00:00Z' };
		},
		addPr(pr) { prs.push(pr); },
		failNext(method, path, error) { failures.push({ method, path, error }); },
		setPrBody(number, body) {
			const pr = prs.find(p => p.number === number);
			pr.body = body;
		},
		syncPrHead(number, sha) {
			const pr = prs.find(p => p.number === number);
			pr.head = { ...pr.head, sha };
		},
	};
}

/** Import prepare with mocked native fetch in the fixture's working directory. */
export async function runPrepare(fixture, overrides = {}) {
	const { api, env, work } = fixture;
	const cwd = process.cwd();
	const fetch = globalThis.fetch;
	const envBefore = { ...process.env };
	const log = [];
	const realLog = console.log, realWarn = console.warn, realError = console.error;
	const capture = (...args) => { log.push(args.join(' ')); };
	globalThis.fetch = api.fetch;
	process.chdir(work);
	const callsBefore = api.calls.length;
	const target = env(overrides);
	Object.assign(process.env, target);
	for (const key of Object.keys(target)) if (target[key] === undefined) delete process.env[key];
	console.log = capture; console.warn = capture; console.error = capture;
	let error = null;
	try {
		await import(`${pathToFileURL(PREPARE).href}?t=${Date.now()}-${Math.random()}`);
	} catch (e) { error = e; }
	finally {
		console.log = realLog; console.warn = realWarn; console.error = realError;
		globalThis.fetch = fetch;
		process.chdir(cwd);
		for (const key of Object.keys(process.env)) {
			if (!(key in envBefore)) delete process.env[key];
			else if (process.env[key] !== envBefore[key]) process.env[key] = envBefore[key];
		}
	}
	return { error, log: log.join('\n'), calls: api.calls.slice(callsBefore) };
}

/** Real git push to the local bare remote (lease semantics under test). */
export function pushToBare(fixture, ref, sha, { lease } = {}) {
	const args = lease
		? ['push', `--force-with-lease=${ref}:${lease}`, 'origin', `${sha}:${ref}`]
		: ['push', '--force', 'origin', `${sha}:${ref}`];
	return git(args, fixture.work);
}

export { isSha, REPO, WORKFLOW };
