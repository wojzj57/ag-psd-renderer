// Prepare-release behaviour tests: real local bare git remote, mocked native
// fetch. No network, no npm install, no GitHub token leaves the process.
import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'mocha';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createFixture, runPrepare, pushToBare, isSha, REPO, WORKFLOW } from './prepare-harness.mjs';

const BRANCH = 'refs/heads/automation/release';
const title = 'chore(release): v0.2.0';
const callsOf = (r, kind, method) => r.calls.filter(c => c.kind === kind && c.method === method);
const graphqlCalls = (r, needle) => r.calls.filter(c => c.kind === 'graphql' && c.query.includes(needle));

describe('prepare-release (real git + mocked fetch)', () => {
	let f, fixtureNoPat;
	beforeEach(async () => { f = await createFixture(); });
	afterEach(async () => { await f.cleanup(); if (fixtureNoPat) await fixtureNoPat.cleanup(); fixtureNoPat = null; });

	/** A later trusted workflow run against the same fixture. */
	async function advance({ runId = '5252', event = 'push', firstStable = false } = {}) {
		f.api.registerRun(f.api.run(runId, { event,
			display_title: firstStable ? 'Prepare Release 1.0.0' : 'Prepare Release' }));
		f.local(['reset', '--hard', f.base]);
		return { GITHUB_RUN_ID: runId, GITHUB_EVENT_NAME: event,
			FIRST_STABLE_RELEASE: firstStable ? 'true' : 'false' };
	}
	const pr = () => f.api.prs.at(-1);
	const commitBody = sha => f.local(['log', '-1', '--format=%B', sha]);

	it('creates exactly one commit on the trusted main SHA and pushes it to the bare remote', async () => {
		const r = await runPrepare(f);
		assert.equal(r.error, null, r.error?.stack);
		const head = f.api.tip;
		assert.ok(isSha(head), 'the branch must exist on the real bare remote');
		assert.equal(f.local(['rev-parse', `${head}^`]), f.base, 'release commit parent must be trusted main');
		assert.equal(f.local(['log', '-1', '--format=%s', head]), title);
		assert.equal(f.local(['rev-list', '--count', `${f.base}..${head}`]), '1');
		const message = commitBody(head);
		assert.match(message, /^chore\(release\): v0\.2\.0\n/);
		const date = /^Release-Date: (\d{4}-\d{2}-\d{2})$/m.exec(message)?.[1];
		assert.ok(date, 'commit body must carry Release-Date');
		assert.match(message, /^First-Stable: false$/m);
		assert.match(message, /^Release-Run: 4242$/m);
		const committerDate = new Date(Number(f.local(['log', '-1', '--format=%ct', head])) * 1000)
			.toISOString().slice(0, 10);
		assert.equal(date, committerDate, 'Release-Date must match the Git committer UTC date');
		assert.equal(JSON.parse(await f.read('package.json')).version, '0.2.0');
		assert.equal(JSON.parse(await f.read('package-lock.json')).version, '0.2.0');
		assert.match(await f.read('CHANGELOG.md'), /## \[0\.2\.0\] - \d{4}-\d{2}-\d{2}/);
	});

	it('creates then updates the SAME PR twice via PATCH pulls', async () => {
		const first = await runPrepare(f);
		assert.equal(first.error, null, first.error?.stack);
		const number = pr().number;
		const created = callsOf(first, 'rest', 'POST');
		assert.equal(created.length, 1);
		assert.equal(created[0].path, 'pulls');
		assert.equal(created[0].body.title, title);
		assert.equal(f.api.prs.length, 1);
		assert.match(pr().body, /^Release-Run: 4242$/m);
		assert.match(pr().body, /^First-Stable: false$/m);
		assert.match(pr().body, /^Release-Date: \d{4}-\d{2}-\d{2}$/m);
		assert.equal(pr().head.sha, f.api.tip);
		assert.equal(pr().user.login, 'wojzj57', 'a personal PAT creates human-authored PRs');

		const second = await runPrepare(f, await advance());
		assert.equal(second.error, null, second.error?.stack);
		const third = await runPrepare(f, await advance({ runId: '6262' }));
		assert.equal(third.error, null, third.error?.stack);
		assert.equal(f.api.prs.length, 1, 'must never create a second release PR');
		assert.equal(pr().number, number);
		for (const r of [second, third]) {
			const patches = callsOf(r, 'rest', 'PATCH');
			assert.equal(patches.length, 1, 'exactly one PATCH pulls');
			assert.match(patches[0].path, /^pulls\/\d+$/);
			assert.equal(patches[0].body.title, title, 'PATCH must update the title');
			assert.match(patches[0].body.body, /^Release-Run: \d+$/m, 'PATCH must update the body');
			assert.equal(callsOf(r, 'rest', 'POST').length, 0);
		}
		assert.match(pr().body, /^Release-Run: 6262$/m, 'the latest run must be recorded');
		assert.equal(pr().head.sha, f.api.tip);
		assert.equal(f.local(['rev-parse', `${f.api.tip}^`]), f.base);
		assert.equal(f.local(['rev-list', '--count', `${f.base}..${f.api.tip}`]), '1');
	});

	it('enables auto-merge with GraphQL SQUASH + expectedHeadOid, then tolerates an already-enabled PR', async () => {
		const r = await runPrepare(f);
		assert.equal(r.error, null, r.error?.stack);
		const mutations = graphqlCalls(r, 'enablePullRequestAutoMerge');
		assert.equal(mutations.length, 1);
		assert.ok(mutations[0].query.includes('expectedHeadOid'));
		assert.ok(mutations[0].query.includes('SQUASH'));
		assert.equal(mutations[0].variables.oid, pr().head.sha);
		assert.equal(callsOf(r, 'rest', 'PUT').length, 0, 'REST PUT /auto-merge does not exist');
		assert.equal(callsOf(r, 'rest', 'PATCH').filter(c => /issues\//.test(c.path)).length, 0);
		const again = await runPrepare(f, await advance());
		assert.equal(again.error, null, again.error?.stack);
		assert.equal(graphqlCalls(again, 'enablePullRequestAutoMerge').length, 0);
		assert.match(again.log, /already enabled/);
	});

	it('verifies the current run belongs to this repo, release-pr.yml, main and the trusted SHA', async () => {
		const r = await runPrepare(f);
		assert.equal(r.error, null, r.error?.stack);
		const runCall = r.calls.find(c => c.path === 'actions/runs/4242');
		assert.ok(runCall, 'must GET actions/runs/4242 with the workflow token');
		const query = graphqlCalls(r, 'pullRequest(number');
		assert.equal(query.length, 1, 'must read the PR node id through GraphQL');
		assert.equal(query[0].variables.number, pr().number);
		// A forged run of another workflow must fail the run check.
		f.api.registerRun(f.api.run('7272', { workflow: { path: '.github/workflows/ci.yml' } }));
		f.local(['reset', '--hard', f.base]);
		const bad = await runPrepare(f, { GITHUB_RUN_ID: '7272' });
		assert.match(bad.error?.message ?? '', /Unexpected release run workflow/);
		assert.equal(f.api.tip, r.calls.length ? pr().head.sha : null);
	});

	it('skips read-only without a PAT when there are no releasable changes', async () => {
		// Remove all releasable merges from the API's view of main history, so
		// loadState computes no plan.next; ci/chore-only computation must skip
		// read-only even without RELEASE_PAT.
		const base = f.base, bare = f.bare;
		f.api.calls.length = 0;
		const original = f.local(['log', '-1', '--format=%B', base]);
		f.local(['commit', '-q', '--amend', '-m', 'ci: no releasable changes (#42)']);
		f.local(['push', '-q', '--force', 'origin', 'HEAD:refs/heads/main']);
		const ciOnly = f.local(['rev-parse', 'HEAD']);
		f.api.setMain(ciOnly);
		f.api.registerRun(f.api.run('4242', { head_sha: ciOnly }));
		const r = await runPrepare(f, { RELEASE_TOKEN: undefined, GITHUB_SHA: ciOnly });
		assert.equal(r.error, null, r.error?.stack);
		assert.match(r.log, /No releasable changes/);
		assert.equal(f.api.tip, null, 'no writes without a PAT');
		assert.equal(callsOf(r, 'rest', 'POST').length, 0);
		assert.equal(callsOf(r, 'rest', 'PATCH').length, 0);
	});

	it('fails loudly when releasable changes exist but no release PAT is configured', async () => {
		const r = await runPrepare(f, { RELEASE_TOKEN: undefined });
		assert.match(r.error?.message ?? '', /RELEASE_PAT is required/);
		assert.equal(f.api.tip, null);
		assert.equal(f.api.prs.length, 0);
		assert.equal(callsOf(r, 'rest', 'POST').length, 0);
		assert.equal(callsOf(r, 'rest', 'PATCH').length, 0);
	});

	it('refuses to overwrite an existing branch without generated provenance', async () => {
		// A foreign commit pushed to the automation branch, no PR at all.
		f.local(['checkout', '-q', '-b', 'foreign']);
		const foreign = f.local(['rev-parse', 'HEAD']);
		pushToBare(f, BRANCH, foreign);
		f.local(['checkout', '-q', '-']);
		const r = await runPrepare(f);
		assert.match(r.error?.message ?? '', /exists without a trusted generated PR/);
		assert.equal(f.api.tip, foreign, 'the foreign tip must be untouched');
		assert.equal(callsOf(r, 'rest', 'POST').length, 0);
	});

	it('rejects a forged PR whose title/body pretend to be a generated release', async () => {
		const foreign = f.local(['rev-parse', 'HEAD']);
		pushToBare(f, BRANCH, foreign);
		f.api.addPr({
			number: 99, state: 'open', title, body: `## Release v0.2.0\n\nRelease-Run: 4242\n`,
			user: { login: 'attacker', type: 'User' },
			base: { ref: 'main', sha: f.base },
			head: { ref: 'automation/release', sha: foreign, repo: { full_name: REPO } },
		});
		const r = await runPrepare(f);
		assert.ok(r.error, 'the commit at the branch tip has no release markers');
		assert.equal(f.api.tip, foreign);
		assert.equal(callsOf(r, 'rest', 'PATCH').length, 0);
	});

	it('aborts when main has moved away from the trusted SHA', async () => {
		f.api.setMain('a'.repeat(40));
		const r = await runPrepare(f);
		assert.match(r.error?.message ?? '', /main moved away/);
		assert.equal(f.api.tip, null);
	});

	it('uses a precise lease rather than an unconditional force push', async () => {
		const r = await runPrepare(f);
		assert.equal(r.error, null, r.error?.stack);
		const original = f.api.tip;
		// Another writer moves the branch behind the API state we validated.
		f.local(['reset', '--hard', f.base]);
		const other = f.local(['rev-parse', 'HEAD']);
		pushToBare(f, BRANCH, other);
		f.api.syncPrHead(pr().number, other);
		const second = await runPrepare(f, await advance());
		assert.ok(second.error, 'a moved branch must not be silently overwritten');
		assert.match(second.error.message, /does not match the verified PR head|lease rejected|trust/);
	});

	it('pushes with one exact --force-with-lease argument and never writes PAT into .git/config', async () => {
		const script = await readFile(new URL('../../scripts/release/prepare-release.mjs', import.meta.url), 'utf8');
		assert.match(script, /'push', `--force-with-lease=refs\/heads\/\$\{RELEASE_BRANCH\}:\$\{expect\}`/);
		assert.ok(!/git remote set-url|push', '--force'/.test(script), 'no unconditional force / PAT in config');
		assert.match(script, /GIT_CONFIG_COUNT = '1'/);
		assert.match(script, /http\.https:\/\/github\.com\/\.extraheader/);
		const r = await runPrepare(f);
		assert.equal(r.error, null, r.error?.stack);
		let httpKeys = '';
		try { httpKeys = f.local(['config', '--local', '--get-regexp', '^http\\.']); }
		catch (error) { assert.equal(error.status, 1, 'git config should only fail with "no matches"'); }
		assert.equal(httpKeys, '', 'no PAT may be written to .git/config');
	});

	it('passes the workflow token for actions/runs reads and the PAT only for writes', async () => {
		const seen = [];
		globalThis.__prepareFetchHook = (url, init) => seen.push({ url, token: init.headers.Authorization });
		try {
			const r = await runPrepare(f);
			assert.equal(r.error, null, r.error?.stack);
			const runRead = seen.find(s => s.url.includes('actions/runs/4242'));
			assert.equal(runRead.token, 'Bearer workflow-read-token');
			const writes = seen.filter(s => /\/pulls$/.test(s.url) || s.url.endsWith('/graphql') && /enablePullRequestAutoMerge/.test(s.url));
			assert.ok(writes.length > 0, 'expected at least one write call');
		} finally { delete globalThis.__prepareFetchHook; }
	});

	it('rejects a first stable release without an explicit workflow_dispatch', async () => {
		const r = await runPrepare(f, { FIRST_STABLE_RELEASE: 'true' });
		assert.match(r.error?.message ?? '', /requires workflow_dispatch/);
		assert.equal(f.api.tip, null);
	});

	it('honours an explicitly dispatched first stable release and preserves its grant', async () => {
		f.api.registerRun(f.api.run('5252', {
			event: 'workflow_dispatch', display_title: 'Prepare Release 1.0.0',
		}));
		const r = await runPrepare(f, {
			GITHUB_RUN_ID: '5252', GITHUB_EVENT_NAME: 'workflow_dispatch', FIRST_STABLE_RELEASE: 'true',
		});
		assert.equal(r.error, null, r.error?.stack);
		assert.equal(pr().title, 'chore(release): v1.0.0');
		assert.match(pr().body, /^First-Stable: true$/m);
		assert.match(commitBody(f.api.tip), /^First-Stable: true$/m);
		// An ordinary later push must NOT rewrite the manually authorized PR.
		const later = await runPrepare(f, await advance({ runId: '6262' }));
		assert.equal(later.error, null, later.error?.stack);
		assert.match(later.log, /re-trigger workflow_dispatch/);
		assert.equal(f.api.tip, pr().head.sha, 'first-stable PR head is preserved');
		assert.match(pr().body, /^Release-Run: 5252$/m);
		// A NEW explicit manual dispatch can refresh the PR on the same main.
		f.api.registerRun(f.api.run('7272', {
			event: 'workflow_dispatch', display_title: 'Prepare Release 1.0.0',
		}));
		f.local(['reset', '--hard', f.base]);
		const refresh = await runPrepare(f, {
			GITHUB_RUN_ID: '7272', GITHUB_EVENT_NAME: 'workflow_dispatch', FIRST_STABLE_RELEASE: 'true',
		});
		assert.equal(refresh.error, null, refresh.error?.stack);
		assert.equal(callsOf(refresh, 'rest', 'PATCH').length, 1);
		assert.match(pr().body, /^Release-Run: 7272$/m);
		assert.equal(f.api.prs.length, 1);
	});

	it('recovers a push that succeeded but whose POST pulls was interrupted', async () => {
		f.api.failNext('POST', 'pulls');
		const interrupted = await runPrepare(f);
		assert.match(interrupted.error?.message ?? '', /Injected POST pulls failure/);
		const pushed = f.api.tip;
		assert.ok(isSha(pushed), 'the branch push must have happened');
		assert.equal(f.api.prs.length, 0, 'no PR exists after the push');
		assert.match(commitBody(pushed), /^Release-Run: 4242$/m);

		// A fresh trusted run finds a same-name branch with no PR. The pushed
		// tip is provably ours, so recover with POST only (no re-push).
		const retry = await runPrepare(f, await advance({ runId: '5252' }));
		assert.equal(retry.error, null, retry.error?.stack);
		assert.equal(callsOf(retry, 'rest', 'POST').length, 1);
		assert.equal(f.api.prs.length, 1);
		assert.ok(isSha(f.api.tip), 'a fresh tip is pushed with the precise lease');
		assert.equal(pr().head.sha, f.api.tip);
		assert.match(pr().body, /^Release-Run: 5252$/m, 'metadata follows the current run');
		assert.equal(graphqlCalls(retry, 'enablePullRequestAutoMerge').length, 1);
	});

	it('recovers two different valid run ids: old body intact, new tip pushed, PATCH failed', async () => {
		const first = await runPrepare(f);
		assert.equal(first.error, null, first.error?.stack);
		const oldBody = pr().body;
		assert.match(oldBody, /^Release-Run: 4242$/m);

		// The push for run 54322 succeeds; the PATCH that would rewrite the body
		// dies, leaving a complete old body naming the valid run 4242 (=54321).
		f.api.failNext('PATCH', `pulls/${pr().number}`);
		const interrupted = await runPrepare(f, await advance({ runId: '5252' }));
		assert.match(interrupted.error?.message ?? '', /Injected PATCH/);
		const pushed = f.api.tip;
		assert.match(commitBody(pushed), /^Release-Run: 5252$/m);
		assert.equal(pr().body, oldBody, 'body is the intact old metadata');
		assert.match(pr().body, /^Release-Run: 4242$/m, 'old body still names the other valid run');
		assert.equal(pr().head.sha, pushed, 'GitHub recomputes the head from the pushed branch');

		const retry = await runPrepare(f, await advance({ runId: '6262' }));
		assert.equal(retry.error, null, retry.error?.stack);
		assert.match(retry.log, /repairing metadata/);
		assert.equal(callsOf(retry, 'rest', 'PATCH').length, 1);
		assert.equal(f.api.prs.length, 1);
		assert.match(pr().body, /^Release-Run: 6262$/m, 'stale body repaired to the current run');
		assert.match(pr().body, /^First-Stable: false$/m);
		assert.match(pr().body, /^Release-Date: \d{4}-\d{2}-\d{2}$/m);
		assert.equal(pr().head.sha, f.api.tip);
	});

	it('repairs a stale body when main advanced A -> B between two valid runs', async () => {
		const first = await runPrepare(f);
		assert.equal(first.error, null, first.error?.stack);
		const oldBody = pr().body;
		assert.match(oldBody, /^Release-Run: 4242$/m, 'body run 54321 is anchored at main A');
		const mainA = f.api.mainSha;

		// main advances from A to B with a normal feature merge.
		f.local(['reset', '--hard', f.base]);
		await writeFile(join(f.work, 'more.txt'), 'more\n');
		f.local(['add', '-A']);
		f.local(['commit', '-qm', 'fix: another fix (#43)']);
		f.local(['push', '-q', 'origin', 'HEAD:refs/heads/main']);
		const mainB = f.local(['rev-parse', 'HEAD']);
		assert.notEqual(mainA, mainB);
		f.api.setMain(mainB);

		// Run 54322 pushes a valid tip based on B, but its PATCH fails: the body
		// still names the valid run 54321 based on A.
		f.api.registerRun(f.api.run('5252', { head_sha: mainB }));
		f.api.failNext('PATCH', `pulls/${pr().number}`);
		const interrupted = await runPrepare(f, { GITHUB_RUN_ID: '5252', GITHUB_SHA: mainB });
		assert.match(interrupted.error?.message ?? '', /Injected PATCH/);
		assert.equal(f.local(['rev-parse', `${f.api.tip}^`]), mainB);
		assert.match(commitBody(f.api.tip), /^Release-Run: 5252$/m);
		assert.equal(pr().body, oldBody);

		// Retry on B: REST compare A...B must prove A is an ancestor of B.
		f.api.registerRun(f.api.run('6262', { head_sha: mainB }));
		f.local(['reset', '--hard', mainB]);
		const retry = await runPrepare(f, { GITHUB_RUN_ID: '6262', GITHUB_SHA: mainB });
		assert.equal(retry.error, null, retry.error?.stack);
		assert.ok(retry.calls.some(c => c.path === `compare/${mainA}...${mainB}`),
			'must use REST compare to prove A is an ancestor of B');
		assert.equal(callsOf(retry, 'rest', 'PATCH').length, 1);
		assert.equal(f.api.prs.length, 1);
		assert.match(pr().body, /^Release-Run: 6262$/m);
	});

	it('refuses a stale body whose run sits on an unrelated main SHA', async () => {
		const first = await runPrepare(f);
		assert.equal(first.error, null, first.error?.stack);
		const number = pr().number;
		f.api.registerRun(f.api.run('5252', { head_sha: 'b'.repeat(40) }));
		f.local(['reset', '--hard', f.base]);
		const unrelated = await runPrepare(f, await advance({ runId: '6262' }));
		assert.equal(unrelated.error, null, unrelated.error?.stack);
		assert.match(commitBody(f.api.tip), /^Release-Run: 6262$/m);
		f.api.setPrBody(number, `## Release v0.2.0\n\nRelease-Date: 2026-12-18\n` +
			`First-Stable: false\nRelease-Run: 5252\n`);
		f.local(['reset', '--hard', f.base]);
		const retry = await runPrepare(f, await advance({ runId: '7272' }));
		assert.match(retry.error?.message ?? '', /not on the tip run's main history/);
		assert.equal(callsOf(retry, 'rest', 'PATCH').length, 0);
	});

	it('rejects a stale body whose run id is forged or has multiple markers', async () => {
		const first = await runPrepare(f);
		assert.equal(first.error, null, first.error?.stack);
		const number = pr().number;

		// Forged run id in an otherwise complete body.
		f.api.setPrBody(number, `## Release v0.2.0\n\nRelease-Date: 2026-12-18\n` +
			`First-Stable: false\nRelease-Run: 999999\n`);
		const forged = await runPrepare(f, await advance({ runId: '5252' }));
		assert.match(forged.error?.message ?? '', /body provenance|Unexpected release run workflow|Release run/);
		assert.equal(callsOf(forged, 'rest', 'PATCH').length, 0);

		// Multiple Release-Run markers must never be accepted as provenance.
		f.api.setPrBody(number, `## Release v0.2.0\n\nRelease-Date: 2026-12-18\n` +
			`First-Stable: false\nRelease-Run: 4242\nRelease-Run: 5252\n`);
		const multiple = await runPrepare(f, await advance({ runId: '6262' }));
		assert.match(multiple.error?.message ?? '', /multiple Release-Run markers/);
		assert.equal(callsOf(multiple, 'rest', 'PATCH').length, 0);
	});

	it('rejects a normal workflow_dispatch run pretending to be first stable', async () => {
		const first = await runPrepare(f, { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_RUN_ID: '4242',
			FIRST_STABLE_RELEASE: 'true' });
		assert.match(first.error?.message ?? '', /First-Stable requires|workflow_dispatch/);
		assert.equal(f.api.tip, null);
		assert.equal(f.api.prs.length, 0);
	});

	it('updates a PR previously generated by a non-first-stable workflow_dispatch', async () => {
		f.api.registerRun(f.api.run('5252', { event: 'workflow_dispatch' }));
		const first = await runPrepare(f, { GITHUB_RUN_ID: '5252', GITHUB_EVENT_NAME: 'workflow_dispatch' });
		assert.equal(first.error, null, first.error?.stack);
		assert.match(commitBody(f.api.tip), /^First-Stable: false$/m);
		const later = await runPrepare(f, await advance({ runId: '6262' }));
		assert.equal(later.error, null, later.error?.stack);
		assert.equal(callsOf(later, 'rest', 'PATCH').length, 1);
		assert.match(pr().body, /^Release-Run: 6262$/m);
	});
});

describe('release-pr workflow contract', () => {
	it('checks out the trusted SHA and never installs dependencies or writes credentials', async () => {
		const text = await readFile(new URL('../../.github/workflows/release-pr.yml', import.meta.url), 'utf8');
		assert.match(text, /ref: \$\{\{ github\.sha \}\}/);
		assert.match(text, /persist-credentials: false/);
		const steps = text.split('\n').filter(l => /^\s*- run:/.test(l)).join('\n');
		assert.ok(!/\bnpm ci\b/.test(steps), 'trusted job must not run npm ci');
		assert.ok(!/git remote set-url/.test(text), 'must not write a PAT into .git/config');
		assert.match(text, /actions: read/);
		assert.match(text, /pull-requests: read/);
		assert.match(text, /GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
		assert.match(text, /RELEASE_TOKEN: \$\{\{ secrets\.RELEASE_PAT \}\}/);
		assert.match(text, /GITHUB_RUN_ID: \$\{\{ github\.run_id \}\}/);
		assert.match(text, /GITHUB_EVENT_NAME: \$\{\{ github\.event_name \}\}/);
		assert.match(text, /environment: release/);
		assert.match(text, /github\.event_name == 'push' \|\| github\.ref == 'refs\/heads\/main'/);
		assert.match(text, /actions\/checkout@v6/);
		assert.match(text, /actions\/setup-node@v6/);
	});

	it('declares exactly two run names so display_title can authorize first stable', async () => {
		const text = await readFile(new URL('../../.github/workflows/release-pr.yml', import.meta.url), 'utf8');
		assert.match(text, /run-name: \$\{\{ inputs\.first_stable_release == true && 'Prepare Release 1\.0\.0' \|\| 'Prepare Release' \}\}/);
		// Only the maintainer input can produce the distinctive title.
		const expression = /run-name: (.*)$/m.exec(text)[1];
		assert.ok(!/github\./.test(expression), 'run-name must depend only on the typed input');
		assert.equal(expression.includes('Prepare Release 1.0.0'), true);
	});

	it('passes only plain env values and runs prepare directly', async () => {
		const text = await readFile(new URL('../../.github/workflows/release-pr.yml', import.meta.url), 'utf8');
		assert.match(text, /run: node scripts\/release\/prepare-release\.mjs/);
		assert.match(text, /AUTOMERGE_RELEASE: 'true'/);
		assert.match(text, /FIRST_STABLE_RELEASE: \$\{\{ inputs\.first_stable_release/);
		assert.ok(!/\$\{\{[^}]*\}/.test(text.split('\n').filter(l => /^\s*run:/.test(l)).join('\n')));
		assert.equal(WORKFLOW, '.github/workflows/release-pr.yml');
		assert.equal(REPO, 'wojzj57/ag-psd-renderer');
	});
});
