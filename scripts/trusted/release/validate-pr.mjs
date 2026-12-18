#!/usr/bin/env node
// Validate a pull request without executing any PR-controlled code.
// All inputs arrive through environment variables (never shell interpolation);
// repository content is read through the API at trusted SHAs.
import assert from 'node:assert/strict';
import { GitHub } from './github.mjs';
import { isSemver, parseTitle, releaseTitle } from './conventional.mjs';
import { changelogSection, prependChangelog } from './changelog-lib.mjs';
import { loadState } from './plan.mjs';

const RELEASE_PATHS = ['package.json', 'package-lock.json', 'CHANGELOG.md'];
const RELEASE_BRANCH = 'automation/release';
const RELEASE_TITLE = /^chore\(release\): v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function fail(message) {
	console.error(`::error::${message}`);
	process.exit(1);
}

const env = process.env;
for (const key of ['GITHUB_REPOSITORY', 'GITHUB_TOKEN', 'PR_NUMBER', 'PR_TITLE', 'PR_BASE_SHA']) {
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
if (!parseTitle(pr.title)) fail(`PR title is not a Conventional Commit: ${pr.title}`);
if (pr.title !== pr.title.trim()) fail('PR title must not have surrounding whitespace');
// On pull_request events the event title must match the API's current title.
// workflow_dispatch has no event payload, so it authorizes by PR number only.
if (env.PR_TITLE && pr.title !== env.PR_TITLE) fail('PR_TITLE does not match the current PR title');

const files = await github.paginate(`pulls/${number}/files`);
const paths = files.map(f => f.filename).sort();
const trusted = pr.head.repo?.full_name === env.GITHUB_REPOSITORY;
const looksLikeRelease = RELEASE_TITLE.test(pr.title);
const isRelease = looksLikeRelease && trusted;

/** Read a UTF-8 file from a specific, trusted commit SHA. */
async function blobAt(sha, path) {
	const field = 'f' + Buffer.from(path).toString('hex');
	const data = await github.graphql(`query($owner: String!, $name: String!, $oid: GitObjectID!) {
		repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit {
			${field}: file(path: "${path}") { object { ... on Blob { text } } }
		} } }
	}`, { owner, name, oid: sha });
	const text = data.repository.object?.[field]?.object?.text;
	if (text === undefined || text === null) fail(`Cannot read ${path} at ${sha}`);
	return text.replace(/\r\n/g, '\n');
}

function parseJson(text, label) {
	let json;
	try { json = JSON.parse(text); } catch { fail(`${label} is not valid JSON`); }
	return json;
}

// A release PR is only trusted when its provenance checks out. Never infer
// trust from a title, author or branch name alone.
if (isRelease) {
	if (pr.head.ref !== RELEASE_BRANCH) fail(`Release PR must come from ${RELEASE_BRANCH}`);
	if (pr.head.repo?.full_name !== env.GITHUB_REPOSITORY) fail('Release PR must come from this repository');
	if (paths.join(',') !== RELEASE_PATHS.join(',')) fail(`Release PR must change exactly ${RELEASE_PATHS.join(', ')}; got ${paths.join(', ')}`);
	for (const f of files) if (f.status === 'removed') fail(`Release PR cannot remove ${f.filename}`);

	const basePackage = parseJson(await blobAt(pr.base.sha, 'package.json'), 'base package.json');
	const baseLock = parseJson(await blobAt(pr.base.sha, 'package-lock.json'), 'base package-lock.json');
	let baseChangelog = '';
	try { baseChangelog = await blobAt(pr.base.sha, 'CHANGELOG.md'); } catch { /* first release */ }
	if (!isSemver(basePackage.version)) fail('base package.json version is not semver');

	const state = await loadState({ github, version: basePackage.version, baseSha: pr.base.sha });
	const plan = state.plan;
	if (!plan.next) fail('No releasable changes since the last release');
	if (pr.title !== releaseTitle(plan.next)) fail(`Expected ${releaseTitle(plan.next)}, got ${pr.title}`);

	// Require that the PR's own content is exactly what trusted inputs produce.
	const version = plan.next;
	const date = env.RELEASE_DATE;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) fail('RELEASE_DATE must be YYYY-MM-DD');
	const expectedPackage = JSON.stringify({ ...basePackage, version }, null, 2) + '\n';
	const expectedLock = { ...baseLock, version,
		packages: { ...baseLock.packages, '': { ...baseLock.packages?.[''], version } } };
	const expectedLockText = JSON.stringify(expectedLock, null, 2) + '\n';
	const expectedChangelog = prependChangelog(baseChangelog,
		changelogSection({ version, date, changes: plan.changes, repo: env.GITHUB_REPOSITORY }));

	for (const file of RELEASE_PATHS) {
		const actual = (await blobAt(pr.head.sha, file)).trimEnd();
		const expected = { 'package.json': expectedPackage, 'package-lock.json': expectedLockText, 'CHANGELOG.md': expectedChangelog }[file].trimEnd();
		if (actual !== expected) fail(`${file} does not match the content generated from trusted state for ${version}`);
	}
	console.log(`Release PR #${number} verified: ${releaseTitle(version)}, base ${pr.base.sha}, ${plan.changes.length} change(s)`);
	process.exit(0);
}

// Ordinary PRs: version fields must be identical to the base.
for (const file of paths.filter(p => p === 'package.json' || p === 'package-lock.json')) {
	const a = parseJson(await blobAt(pr.base.sha, file), `base ${file}`);
	const b = parseJson(await blobAt(pr.head.sha, file), `head ${file}`);
	if (a.version !== b.version) fail(`Ordinary PRs must not change ${file} version`);
	if (file === 'package-lock.json' && a.packages?.['']?.version !== b.packages?.['']?.version) {
		fail(`Ordinary PRs must not change package-lock.json packages[""].version`);
	}
}

// A PR that merely *looks* like a release PR must never be auto-merged.
if (looksLikeRelease) fail('PR title reserves the release form but the PR is not a verified release PR');
console.log(`PR #${number} validated: ${pr.title}; ${paths.length} file(s), version fields unchanged`);
