#!/usr/bin/env node
// Validate a pull request without executing any PR-controlled code.
// All inputs arrive through environment variables (never shell interpolation);
// repository content is read through the API at exact, trusted SHAs.
import assert from 'node:assert/strict';
import { GitHub } from './github.mjs';
import { compareSemver, isSemver, parseTitle, releaseTitle } from './conventional.mjs';
import { changelogSection, prependChangelog } from './changelog-lib.mjs';
import { loadState } from './plan.mjs';

const RELEASE_PATHS = ['package.json', 'package-lock.json', 'CHANGELOG.md'];
const RELEASE_BRANCH = 'automation/release';
const RELEASE_WORKFLOW = '.github/workflows/release-pr.yml';
const RELEASE_TITLE = /^chore\(release\): v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const FIRST_STABLE = '1.0.0';

function fail(message) {
	console.error(`::error::${message}`);
	process.exit(1);
}

const env = process.env;
for (const key of ['GITHUB_REPOSITORY', 'GITHUB_TOKEN', 'PR_NUMBER', 'PR_TITLE', 'PR_HEAD_SHA', 'PR_BASE_SHA']) {
	if (!env[key]) fail(`Missing ${key}`);
}
const number = Number(env.PR_NUMBER);
assert.ok(Number.isSafeInteger(number) && number > 0, 'PR_NUMBER must be a positive integer');
const github = new GitHub(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN);
const [owner, name] = env.GITHUB_REPOSITORY.split('/');

const pr = await github.request('GET', `pulls/${number}`);
if (pr.base.ref !== 'main') fail(`PR base must be main, got ${pr.base.ref}`);
if (pr.state !== 'open') fail(`PR #${number} is not open`);
if (pr.base.sha !== env.PR_BASE_SHA) {
	fail(`PR base moved (${env.PR_BASE_SHA} -> ${pr.base.sha}); re-run CI on the latest base`);
}
if (pr.head.sha !== env.PR_HEAD_SHA) {
	fail(`PR head moved (${env.PR_HEAD_SHA} -> ${pr.head.sha}); re-run CI on the latest head`);
}
if (pr.title !== env.PR_TITLE) fail('PR_TITLE does not match the current PR title');
if (!parseTitle(pr.title)) fail(`PR title is not a Conventional Commit: ${pr.title}`);
if (pr.title !== pr.title.trim()) fail('PR title must not have surrounding whitespace');

const files = await github.paginate(`pulls/${number}/files`);
// Both sides of the comparison are sorted: the API's file order is not fixed.
const paths = files.map(f => f.filename).sort();
const expectedPaths = [...RELEASE_PATHS].sort();
const trusted = pr.head.repo?.full_name === env.GITHUB_REPOSITORY;
const looksLikeRelease = RELEASE_TITLE.test(pr.title);
const isRelease = looksLikeRelease && trusted;

/** Read a UTF-8 file from a specific, trusted commit SHA. */
async function blobAt(sha, path) {
	const field = 'f' + Buffer.from(path).toString('hex');
	const data = await github.graphql(`query($owner: String!, $name: String!, $oid: GitObjectID!) {
		repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit {
			${field}: file(path: "${path}") { object { ... on Blob { text } } }
			committerDate: committedDate
		} } }
	}`, { owner, name, oid: sha });
	const text = data.repository.object?.[field]?.object?.text;
	if (text === undefined || text === null) return null;
	return text.replace(/\r\n/g, '\n');
}

/** The single head commit's full message and committer UTC date. */
async function commitAt(sha) {
	const data = await github.graphql(`query($owner: String!, $name: String!, $oid: GitObjectID!) {
		repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit {
			oid message committedDate committer { date }
		} } }
	}`, { owner, name, oid: sha });
	const commit = data.repository.object;
	if (!commit?.oid) fail(`Cannot read commit ${sha}`);
	return { sha: commit.oid, message: commit.message, date: commit.committedDate };
}

function parseJson(text, label) {
	let json;
	try { json = JSON.parse(text); } catch { fail(`${label} is not valid JSON`); }
	return json;
}

function header(message, key) {
	const match = new RegExp(`^${key}:\\s*(\\S+)\\s*$`, 'm').exec(message);
	return match?.[1] ?? null;
}

// A release PR is only trusted when its provenance checks out. Never infer
// trust from a title, author or branch name alone.
if (isRelease) {
	if (pr.head.ref !== RELEASE_BRANCH) fail(`Release PR must come from ${RELEASE_BRANCH}`);
	if (pr.head.repo?.full_name !== env.GITHUB_REPOSITORY) fail('Release PR must come from this repository');
	if (pr.commits !== 1) fail(`Release PR must be exactly one commit, got ${pr.commits}`);
	if (JSON.stringify(paths) !== JSON.stringify(expectedPaths)) {
		fail(`Release PR must change exactly ${expectedPaths.join(', ')}; got ${paths.join(', ')}`);
	}
	for (const f of files) if (f.status === 'removed') fail(`Release PR cannot remove ${f.filename}`);

	// Contract with prepare-release.mjs: the single head commit carries the
	// generation inputs. These are verified against the trusted workflow run,
	// not taken at face value.
	const head = await commitAt(pr.head.sha);
	const firstLine = head.message.split('\n')[0];
	if (firstLine !== pr.title) fail(`Release commit title ${firstLine} != PR title ${pr.title}`);
	const date = header(head.message, 'Release-Date');
	const runId = header(head.message, 'Release-Run');
	const firstStableRaw = header(head.message, 'First-Stable');
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) fail('Release commit must declare Release-Date: YYYY-MM-DD');
	if (!/^[1-9]\d*$/.test(runId ?? '')) fail('Release commit must declare Release-Run: <run_id>');
	if (firstStableRaw !== 'true' && firstStableRaw !== 'false') fail('Release commit must declare First-Stable: true/false');
	const firstStable = firstStableRaw === 'true';
	// Cross-day retries must not fail just because the release PR was prepared
	// on a previous UTC day: compare against the commit's own committer date.
	const utcDate = new Date(head.date).toISOString().slice(0, 10);
	if (date !== utcDate) fail(`Release-Date ${date} != commit committer UTC date ${utcDate}`);

	const run = await github.request('GET', `actions/runs/${runId}`);
	if (run.repository?.full_name !== env.GITHUB_REPOSITORY) fail(`Release-Run ${runId} belongs to another repository`);
	if (run.path !== RELEASE_WORKFLOW) fail(`Release-Run ${runId} is not ${RELEASE_WORKFLOW}`);
	if (run.head_branch !== 'main') fail(`Release-Run ${runId} did not run on main`);
	if (run.head_sha !== pr.base.sha) fail(`Release-Run ${runId} head_sha != PR base ${pr.base.sha}`);
	if (run.event !== 'push' && run.event !== 'workflow_dispatch') fail(`Release-Run ${runId} has event ${run.event}`);
	// A plain workflow_dispatch run id must not be able to authorize 1.0.0:
	// the trusted run must also carry the distinctive first-stable run-name.
	if (firstStable) {
		if (run.event !== 'workflow_dispatch') fail('First-Stable requires a workflow_dispatch Prepare Release run');
		if (run.display_title !== 'Prepare Release 1.0.0') fail('First-Stable requires the "Prepare Release 1.0.0" run');
	}

	const basePackageText = await blobAt(pr.base.sha, 'package.json');
	const baseLockText = await blobAt(pr.base.sha, 'package-lock.json');
	if (!basePackageText || !baseLockText) fail('Cannot read base package.json / package-lock.json');
	const basePackage = parseJson(basePackageText, 'base package.json');
	const baseLock = parseJson(baseLockText, 'base package-lock.json');
	const baseChangelog = (await blobAt(pr.base.sha, 'CHANGELOG.md')) ?? '# Changelog\n';
	if (!isSemver(basePackage.version)) fail('base package.json version is not semver');

	const state = await loadState({ github, version: basePackage.version, baseSha: pr.base.sha, firstStable });
	const plan = state.plan;
	if (!plan.next) fail('No releasable changes since the last release');
	if (pr.title !== releaseTitle(plan.next)) fail(`Expected ${releaseTitle(plan.next)}, got ${pr.title}`);
	if (firstStable) {
		if (compareSemver(basePackage.version, FIRST_STABLE) < 0 && plan.next !== FIRST_STABLE) {
			fail('First stable release must resolve to 1.0.0');
		}
	} else if (plan.next === FIRST_STABLE && compareSemver(basePackage.version, FIRST_STABLE) < 0) {
		fail('1.0.0 requires First-Stable: true from a workflow_dispatch run');
	}

	// Require that the PR's own content is exactly what trusted inputs produce.
	const version = plan.next;
	const expectedPackage = JSON.stringify({ ...basePackage, version }, null, 2) + '\n';
	const expectedLock = { ...baseLock, version,
		packages: { ...baseLock.packages, '': { ...baseLock.packages?.[''], version } } };
	const expectedLockText = JSON.stringify(expectedLock, null, 2) + '\n';
	const expectedChangelog = prependChangelog(baseChangelog,
		changelogSection({ version, date, changes: plan.changes, repo: env.GITHUB_REPOSITORY }));
	const expected = {
		'package.json': expectedPackage,
		'package-lock.json': expectedLockText,
		'CHANGELOG.md': expectedChangelog,
	};

	for (const file of RELEASE_PATHS) {
		const actual = await blobAt(pr.head.sha, file);
		if (actual === null) fail(`Release PR is missing ${file}`);
		if (actual.trimEnd() !== expected[file].trimEnd()) {
			fail(`${file} does not match the content generated from trusted state for ${version}`);
		}
	}
	console.log(`Release PR #${number} verified: ${releaseTitle(version)}, base ${pr.base.sha}, ${plan.changes.length} change(s), run ${runId}, date ${date}`);
	process.exit(0);
}

// Ordinary PRs: compare the three version fields directly at the exact base
// and head SHAs. Never gate this on the pulls/files listing, which GitHub can
// truncate for large PRs and which reports renames unpredictably.
for (const file of ['package.json', 'package-lock.json']) {
	const [baseText, headText] = await Promise.all([blobAt(pr.base.sha, file), blobAt(pr.head.sha, file)]);
	if (!baseText || !headText) fail(`Cannot read ${file} at the trusted SHAs`);
	const a = parseJson(baseText, `base ${file}`);
	const b = parseJson(headText, `head ${file}`);
	if (a.version !== b.version) fail(`Ordinary PRs must not change ${file} version`);
	if (file === 'package-lock.json' && a.packages?.['']?.version !== b.packages?.['']?.version) {
		fail(`Ordinary PRs must not change package-lock.json packages[""].version`);
	}
}

// A PR that merely *looks* like a release PR must never be auto-merged.
if (looksLikeRelease) fail('PR title reserves the release form but the PR is not a verified release PR');
console.log(`PR #${number} validated: ${pr.title}; ${paths.length} file(s), version fields unchanged`);
