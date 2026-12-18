#!/usr/bin/env node
// Prepare (or update) the single release PR from trusted main state.
// Runs only on workflow_dispatch / push to main, never on pull_request.
// The trusted workflow is the only writer of the release branch and PR.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { GitHub } from './github.mjs';
import { isSemver, parseTitle, releaseTag, releaseTitle } from './conventional.mjs';
import { changelogSection, prependChangelog, releaseNotes } from './changelog-lib.mjs';
import { loadState } from './plan.mjs';

const RELEASE_BRANCH = 'automation/release';
const RELEASE_PATHS = ['package.json', 'package-lock.json', 'CHANGELOG.md'];
const RELEASE_TITLE = /^chore\(release\): (v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const TRUSTED_RUN_EVENTS = new Set(['push', 'workflow_dispatch']);
const RUN_WORKFLOW = '.github/workflows/release-pr.yml';
// Contract with release-pr.yml's run-name and validate-pr.mjs: only a
// maintainer's first-stable dispatch has this display_title.
const RUN_NAME = 'Prepare Release';
const FIRST_STABLE_RUN_NAME = 'Prepare Release 1.0.0';
const env = process.env;

/** A git command whose credentials never land in .git/config. */
function git(args, { token, cwd } = {}) {
	const envVars = { ...env, GIT_TERMINAL_PROMPT: '0' };
	if (token) {
		// GIT_CONFIG_COUNT passes the credential through the environment for
		// this one command only; `git config` / the config file is never written.
		envVars.GIT_CONFIG_COUNT = '1';
		envVars.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraheader';
		envVars.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
	}
	return execFileSync('git', args, { cwd, env: envVars, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}
const isSha = value => /^[0-9a-f]{40}$/.test(value ?? '');
const runIds = text => [...(text ?? '').matchAll(/^Release-Run:\s*(\d+)\s*$/gm)].map(m => m[1]);
const marker = (text, key) => new RegExp(`^${key}:\\s*(\\S+)\\s*$`, 'm').exec(text ?? '')?.[1] ?? null;
const generatedCommit = message =>
	/^chore\(release\): v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/m.test(message ?? '') &&
	/^\d{4}-\d{2}-\d{2}$/.test(marker(message, 'Release-Date') ?? '') &&
	/^(true|false)$/.test(marker(message, 'First-Stable') ?? '') &&
	runIds(message).length === 1;

for (const key of ['GITHUB_REPOSITORY', 'GITHUB_TOKEN', 'GITHUB_SHA', 'GITHUB_ACTOR', 'GITHUB_RUN_ID', 'GITHUB_EVENT_NAME']) {
	if (!env[key]) throw new Error(`Missing ${key}`);
}
const [owner, name] = env.GITHUB_REPOSITORY.split('/');
const github = new GitHub(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN);
const repo = env.GITHUB_REPOSITORY;
const sha = env.GITHUB_SHA;
const runId = env.GITHUB_RUN_ID;
assert.ok(isSha(sha), 'GITHUB_SHA must be a full commit SHA');
assert.ok(/^\d+$/.test(runId), 'GITHUB_RUN_ID must be numeric');
assert.ok(TRUSTED_RUN_EVENTS.has(env.GITHUB_EVENT_NAME), `Unsupported event ${env.GITHUB_EVENT_NAME}`);
assert.equal(repo, `${owner}/${name}`);

/** Verify a release-pr.yml run through GET actions/runs/{id}. */
async function trustedRun(id, { current = false } = {}) {
	const run = await github.request('GET', `actions/runs/${id}`);
	const path = run.workflow?.path ?? run.path ?? '';
	if (run.repository?.full_name !== repo) throw new Error('Release run belongs to another repository');
	if (path !== RUN_WORKFLOW) throw new Error(`Unexpected release run workflow: ${path}`);
	if (run.head_branch !== 'main') throw new Error(`Release run head_branch must be main, got ${run.head_branch}`);
	if (!TRUSTED_RUN_EVENTS.has(run.event)) throw new Error(`Release run event ${run.event} is not trusted`);
	if (run.display_title !== RUN_NAME && run.display_title !== FIRST_STABLE_RUN_NAME) {
		throw new Error(`Release run has unexpected display_title: ${run.display_title}`);
	}
	if (current) {
		if (run.event !== env.GITHUB_EVENT_NAME) throw new Error(`Release run event ${run.event} != ${env.GITHUB_EVENT_NAME}`);
		if (run.head_sha !== sha) throw new Error(`Release run head_sha ${run.head_sha} != ${sha}`);
	}
	return run;
}

/** True only when `older` is an ancestor of (or equal to) `newer` on main. */
async function isAncestor(older, newer) {
	if (older === newer) return true;
	// REST /compare/{base}...{head}: .status === 'ahead' means base is an
	// ancestor of head. GraphQL Repository.compare does not exist.
	const data = await github.request('GET', `compare/${older}...${newer}`);
	// Never accept diverged/unrelated histories.
	return data?.status === 'ahead';
}

/** Read a commit's message and parents at a trusted oid. */
async function commitInfo(oid) {
	const data = await github.graphql(`query($owner: String!, $name: String!, $oid: GitObjectID!) {
		repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit {
			oid message parents(first: 2) { nodes { oid } }
		} } }
	}`, { owner, name, oid });
	return data.repository.object;
}

async function main() {
	// Only maintainers may trigger a first stable release, and only from main.
	const firstStable = env.FIRST_STABLE_RELEASE === 'true';
	if (firstStable) {
		if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch') throw new Error('First stable release requires workflow_dispatch');
		const permission = await github.request('GET', `collaborators/${encodeURIComponent(env.GITHUB_ACTOR)}/permission`);
		if (!['admin', 'maintain', 'write'].includes(permission.permission)) {
			throw new Error(`Actor ${env.GITHUB_ACTOR} is not a maintainer`);
		}
		const main = await github.request('GET', 'branches/main');
		if (main.commit.sha !== sha) throw new Error(`First stable release must be dispatched from main (${main.commit.sha})`);
		const run = await trustedRun(runId, { current: true });
		if (run.event !== 'workflow_dispatch') throw new Error('First stable release run must be workflow_dispatch');
	}

	const pkg = JSON.parse(await readFile('package.json', 'utf8'));
	const state = await loadState({ github, version: pkg.version, baseSha: sha, firstStable });
	const plan = state.plan;
	console.log(`version=${pkg.version} tag=${state.tagVersion ?? 'none'} bump=${plan.bump ?? 'none'} next=${plan.next ?? 'none'} changes=${plan.changes.length}`);

	// A release PR may already exist (serialized queue, or a failed rerun).
	const existing = (await github.paginate('pulls?state=open&base=main')).filter(p =>
		p.head.ref === RELEASE_BRANCH && p.head.repo?.full_name === repo);

	if (!plan.next) {
		if (existing.length) console.log('No releasable changes; leaving the existing release PR alone for maintainer review');
		else console.log('No releasable changes since the last release');
		return;
	}
	if (plan.changes.some(p => !parseTitle(p.title))) throw new Error('Unparseable merged PR title in release window');
	if (!isSemver(plan.next)) throw new Error('Planned version is not semver');

	// Only a trusted workflow with a release token is allowed to write. When there
	// is something to release, a missing PAT is an actionable failure, never a
	// silent green run that looks like a release was prepared.
	const token = env.RELEASE_TOKEN;
	if (!token) throw new Error('RELEASE_PAT is required to prepare a release PR (read-only computation found releasable changes)');
	const writer = new GitHub(repo, token);
	await trustedRun(runId, { current: true });

	const version = plan.next;
	const title = releaseTitle(version);
	const releaseDate = new Date().toISOString().slice(0, 10);
	const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
	const changelog = await readFile('CHANGELOG.md', 'utf8').catch(() => '# Changelog\n');

	const newPackage = JSON.stringify({ ...pkg, version }, null, 2) + '\n';
	const newLock = JSON.stringify({ ...lock, version,
		packages: { ...lock.packages, '': { ...lock.packages[''], version } } }, null, 2) + '\n';
	const notes = releaseNotes({ version, date: releaseDate, changes: plan.changes, repo });
	const newChangelog = prependChangelog(changelog,
		changelogSection({ version, date: releaseDate, changes: plan.changes, repo }));

	// Exactly one commit on top of the exact trusted main SHA. The date in the
	// commit body is checked against the Git committer date in UTC by the validator.
	const body = [
		`Release-Date: ${releaseDate}`,
		`First-Stable: ${firstStable ? 'true' : 'false'}`,
		`Release-Run: ${runId}`,
	].join('\n');
	const message = `${title}\n\n${body}\n`;

	for (const [file, content] of [['package.json', newPackage], ['package-lock.json', newLock], ['CHANGELOG.md', newChangelog]]) {
		await writeFile(file, content);
	}
	git(['config', 'user.name', 'github-actions[bot]']);
	git(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
	git(['add', '--', ...RELEASE_PATHS]);
	git(['commit', '-m', message]);
	const head = git(['rev-parse', 'HEAD']).trim();
	assert.ok(isSha(head), 'Could not resolve the release commit');
	assert.equal(git(['rev-parse', 'HEAD^']).trim(), sha, 'Release commit must be based on trusted main');
	assert.equal(git(['log', '-1', '--format=%s']).trim(), title, 'Release commit first line must be the release title');
	assert.equal(git(['log', '-1', '--format=%B']).trim(), message.trim(), 'Release commit body must carry the release markers');
	const committerDate = new Date(Number(git(['log', '-1', '--format=%ct']).trim()) * 1000)
		.toISOString().slice(0, 10);
	assert.equal(committerDate, releaseDate, 'Release-Date must match the Git committer UTC date');

	async function branchTip() {
		const data = await github.graphql(`query($owner: String!, $name: String!, $ref: String!) {
			repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { target { oid } } }
		}`, { owner, name, ref: `refs/heads/${RELEASE_BRANCH}` });
		return data.repository.ref?.target?.oid ?? null;
	}
	async function mainTip() {
		const main = await github.request('GET', 'branches/main');
		return main.commit.sha;
	}
	const prBody = () => `## Release ${releaseTag(version)}\n\nAutomated release PR. Only this PR is eligible for auto-merge.\n\n` +
		`Release-Date: ${releaseDate}\nFirst-Stable: ${firstStable ? 'true' : 'false'}\nRelease-Run: ${runId}\n\n${notes}`;

	/**
	 * Prove that a branch tip was pushed by this workflow, without relying on
	 * any PR metadata. Only used to recover from a run that pushed successfully
	 * but died before POST/PATCH pulls completed. The tip's own commit message
	 * names the run; that run must be a real release-pr.yml run on main whose
	 * head_sha is the commit's single parent, and the commit must carry every
	 * generation marker. display_title additionally binds First-Stable to the
	 * maintainer's first-stable dispatch run-name.
	 */
	async function trustedTip(oid) {
		if (!isSha(oid)) return null;
		const commit = await commitInfo(oid);
		if (!commit || commit.oid !== oid || !generatedCommit(commit.message)) return null;
		if (commit.parents?.nodes?.length !== 1 || !isSha(commit.parents.nodes[0].oid)) return null;
		const oldRunId = runIds(commit.message)[0];
		let oldRun;
		try { oldRun = await trustedRun(oldRunId); }
		catch { return null; }
		if (oldRun.head_sha !== commit.parents.nodes[0].oid) return null;
		const oldFirstStable = marker(commit.message, 'First-Stable') === 'true';
		if (oldFirstStable !== (oldRun.display_title === FIRST_STABLE_RUN_NAME)) return null;
		if (oldFirstStable && (oldRun.event !== 'workflow_dispatch' || oldRun.display_title !== FIRST_STABLE_RUN_NAME)) {
			return null;
		}
		const releaseTitle = commit.message.split('\n')[0];
		if (!RELEASE_TITLE.test(releaseTitle)) return null;
		return { commit, oldRun, oldRunId, oldFirstStable, releaseTitle };
	}

	// Only one trusted-generated release PR may exist; never adopt a forged PR.
	// A personal PAT creates PRs authored by a human, so the author is NOT a
	// trust signal: prove provenance from the branch tip commit and its run.
	if (existing.length > 1) throw new Error('More than one open release PR from the automation branch');
	let pr = existing[0] ?? null;
	let lease = await branchTip();
	let pushedTip = lease ? await trustedTip(lease) : null;
	if (pr) {
		if (pr.base?.ref !== 'main') throw new Error('Release PR base must be main');
		if (pr.head?.ref !== RELEASE_BRANCH) throw new Error(`Release PR head must be ${RELEASE_BRANCH}`);
		if (pr.head?.repo?.full_name !== repo) throw new Error('Release PR head must be from this repository');
		if (!RELEASE_TITLE.test(pr.title ?? '')) throw new Error(`Release PR #${pr.number} title is not a release title`);
		if (!isSha(pr.head?.sha)) throw new Error('Release PR head SHA is missing');
		if (lease !== pr.head.sha) throw new Error('Release branch tip does not match the verified PR head');
		// A PR body may be stale after a POST/PATCH that failed right after a
		// successful push: two *different* valid run ids (old body, new tip).
		// Validate BOTH independently and repair the body instead of wedging.
		// Multiple markers or an unverifiable/forged run id are still refused.
		if (!pushedTip) throw new Error(`Release PR #${pr.number} is not backed by a trusted generated commit`);
		const ids = runIds(pr.body);
		if (ids.length > 1) throw new Error(`Release PR #${pr.number} has multiple Release-Run markers`);
		let bodyRun = null;
		if (ids.length === 1) {
			if (!/^Release-Date: \d{4}-\d{2}-\d{2}$/m.test(pr.body ?? '') ||
				!/^First-Stable: (true|false)$/m.test(pr.body ?? '')) {
				throw new Error(`Release PR #${pr.number} body is missing its generation markers`);
			}
			try { bodyRun = await trustedRun(ids[0]); }
			catch (error) { throw new Error(`Release PR #${pr.number} body provenance invalid: ${error.message}`); }
			// Two valid runs on *different* main SHAs are normal: main advanced
			// from A (old body's run) to B (new tip's run). Require A to be an
			// ancestor of B; unrelated/diverged SHAs are still refused.
			if (!await isAncestor(bodyRun.head_sha, pushedTip.oldRun.head_sha)) {
				throw new Error(`Release PR #${pr.number} body run is not on the tip run's main history`);
			}
			const bodyFirstStable = marker(pr.body, 'First-Stable') === 'true';
			if (bodyFirstStable !== (bodyRun.display_title === FIRST_STABLE_RUN_NAME)) {
				throw new Error(`Release PR #${pr.number} body First-Stable does not match its run display_title`);
			}
			if (ids[0] !== pushedTip.oldRunId) {
				console.log(`::notice::Release PR #${pr.number} body run ${ids[0]} is stale vs tip run ${pushedTip.oldRunId}; repairing metadata`);
			}
		}
		// A first-stable grant must not be lost to an ordinary later merge/push:
		// the old commit's marker is the durable record. A new explicit manual
		// dispatch can always refresh the PR (including re-authorizing first
		// stable); a past dispatch that was NOT first stable is just ordinary.
		if (pushedTip.oldFirstStable && !firstStable) {
			if (ids.length === 1) {
				console.log(`::notice::Release PR #${pr.number} holds a first-stable dispatch grant; ` +
					're-trigger workflow_dispatch on the new main to refresh it');
				return;
			}
			throw new Error(`Release PR #${pr.number} looks like an interrupted first-stable run; ` +
				're-trigger workflow_dispatch with first_stable_release to recover');
		}
	} else if (lease && !pushedTip) {
		throw new Error(`Release branch ${lease} exists without a trusted generated PR; refusing to overwrite`);
	}

	// Anchor on the latest main before any write; a concurrent push means our plan,
	// checkout and run head_sha are stale. Do not publish stale results.
	assert.equal(await mainTip(), sha, `main moved away from ${sha}; aborting stale release`);
	if (lease !== await branchTip()) throw new Error('Release branch moved while validating provenance');

	// Idempotent recovery: if this workflow already pushed the exact commit we
	// would generate now, repair only the PR metadata (POST/PATCH may have been
	// interrupted). Do not re-push, and never adopt an arbitrary same-name branch.
	const recover = pushedTip && pushedTip.commit.oid === head;
	if (!recover) {
		// A precise lease is ONE argument: --force-with-lease=<ref>:<sha>.
		// Splitting it into two argv entries makes git read "origin" as refspec.
		try {
			const expect = lease ?? '0000000000000000000000000000000000000000';
			git(['push', `--force-with-lease=refs/heads/${RELEASE_BRANCH}:${expect}`,
				'origin', `${head}:refs/heads/${RELEASE_BRANCH}`], { token });
		} catch (error) {
			// A lease race is fatal; do NOT retry or fall back to force.
			throw new Error(`Release branch lease rejected (concurrent update or missing token): ${error.stderr?.toString().trim() ?? error.message}`);
		}
		assert.equal(await branchTip(), head, 'Release branch tip does not match the pushed commit');
	} else {
		console.log(`Recovering release PR metadata for already-pushed commit ${head} (run ${pushedTip.oldRunId})`);
	}

	if (!pr) {
		pr = await writer.request('POST', 'pulls', {
			base: 'main', head: RELEASE_BRANCH, title, body: prBody(),
		});
		console.log(`Created release PR #${pr.number}`);
	} else {
		// One PATCH on pulls updates both title and body; no issues endpoint.
		await writer.request('PATCH', `pulls/${pr.number}`, { title, body: prBody() });
		console.log(`Updated release PR #${pr.number}`);
	}

	// Post-update re-fetch: the PR may have been edited or rebased meanwhile.
	pr = await github.request('GET', `pulls/${pr.number}`);
	if (pr.state !== 'open') throw new Error(`Release PR #${pr.number} is not open`);
	if (pr.base?.ref !== 'main') throw new Error('Release PR base must be main');
	if (pr.head?.ref !== RELEASE_BRANCH) throw new Error(`Release PR head must be ${RELEASE_BRANCH}`);
	if (pr.head?.repo?.full_name !== repo) throw new Error('Release PR head must be from this repository');
	if (pr.head?.sha !== head) throw new Error(`Release PR head ${pr.head?.sha} != ${head}`);
	if (pr.title !== title) throw new Error(`Release PR title ${pr.title} != ${title}`);
	if (pr.body !== prBody()) throw new Error('Release PR body does not carry the expected markers');
	if (pr.base?.sha !== sha) throw new Error(`Release PR base ${pr.base?.sha} is behind main ${sha}`);
	assert.equal(await mainTip(), sha, `main moved away from ${sha} before auto-merge`);

	// Auto-merge ONLY for a strictly validated release PR. CI must pass first.
	// REST PUT /pulls/{n}/auto-merge does not exist; GraphQL is the supported API.
	if (env.AUTOMERGE_RELEASE === 'true') {
		const data = await github.graphql(`query($owner: String!, $name: String!, $number: Int!) {
			repository(owner: $owner, name: $name) { pullRequest(number: $number) { id autoMergeRequest { mergeMethod enabledAt } } }
		}`, { owner, name, number: pr.number });
		const pullRequest = data.repository.pullRequest;
		if (!pullRequest) throw new Error(`Release PR #${pr.number} not found via GraphQL`);
		if (pullRequest.autoMergeRequest) {
			if (pullRequest.autoMergeRequest.mergeMethod !== 'SQUASH') {
				throw new Error('Release PR auto-merge is enabled with a non-squash method');
			}
			console.log(`Auto-merge already enabled for release PR #${pr.number}`);
		} else {
			const result = await writer.graphql(`mutation($pullRequestId: ID!, $oid: GitObjectID!) {
				enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: SQUASH, expectedHeadOid: $oid }) {
					clientMutationId
				}
			}`, { pullRequestId: pullRequest.id, oid: pr.head.sha });
			if (!result?.enablePullRequestAutoMerge) throw new Error('Failed to enable auto-merge');
			console.log(`Enabled auto-merge (SQUASH, expectedHeadOid ${pr.head.sha}) for release PR #${pr.number}`);
		}
	}
	console.log(`::notice::Prepared ${title} at ${head} from main ${sha} (run ${runId})`);
}

await main();
