#!/usr/bin/env node
// Prepare (or update) the single release PR from trusted main state.
// Runs only on workflow_dispatch / push to main, never on pull_request.
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { GitHub } from './github.mjs';
import { parseTitle, releaseTag, releaseTitle } from './conventional.mjs';
import { changelogSection, prependChangelog, releaseNotes } from './changelog-lib.mjs';
import { loadState } from './plan.mjs';

const RELEASE_BRANCH = 'automation/release';
const RELEASE_PATHS = ['package.json', 'package-lock.json', 'CHANGELOG.md'];
const env = process.env;
for (const key of ['GITHUB_REPOSITORY', 'GITHUB_TOKEN', 'GITHUB_SHA', 'GITHUB_ACTOR']) {
	if (!env[key]) throw new Error(`Missing ${key}`);
}
const github = new GitHub(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN);
const repo = env.GITHUB_REPOSITORY;
const [owner, name] = repo.split('/');
const sha = env.GITHUB_SHA;

// Only maintainers may trigger a first stable release, and only from main.
const firstStable = env.FIRST_STABLE_RELEASE === 'true';
if (firstStable) {
	const permission = await github.request('GET', `collaborators/${encodeURIComponent(env.GITHUB_ACTOR)}/permission`);
	if (!['admin', 'maintain', 'write'].includes(permission.permission)) {
		throw new Error(`Actor ${env.GITHUB_ACTOR} is not a maintainer`);
	}
	const main = await github.request('GET', 'branches/main');
	if (main.commit.sha !== sha) throw new Error(`First stable release must be dispatched from main (${main.commit.sha})`);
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
	process.exit(0);
}
if (plan.changes.some(p => !parseTitle(p.title))) throw new Error('Unparseable merged PR title in release window');

const version = plan.next;
const title = releaseTitle(version);
const date = new Date().toISOString().slice(0, 10);
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const changelog = await readFile('CHANGELOG.md', 'utf8').catch(() => '# Changelog\n');

const newPackage = JSON.stringify({ ...pkg, version }, null, 2) + '\n';
const newLock = JSON.stringify({ ...lock, version,
	packages: { ...lock.packages, '': { ...lock.packages[''], version } } }, null, 2) + '\n';
const notes = releaseNotes({ version, date, changes: plan.changes, repo });
const newChangelog = prependChangelog(changelog,
	changelogSection({ version, date, changes: plan.changes, repo }));

// Force-push is confined to the automation-owned branch; main is never touched.
const run = (...args) => execFileSync('git', args, { stdio: ['ignore', 'pipe', 'pipe'] });
run('config', 'user.name', 'github-actions[bot]');
run('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
for (const [file, content] of [['package.json', newPackage], ['package-lock.json', newLock], ['CHANGELOG.md', newChangelog]]) {
	await writeFile(file, content);
}
run('add', '--', ...RELEASE_PATHS);
run('commit', '-m', title);
const head = run('rev-parse', 'HEAD').toString().trim();
run('push', '--force', 'origin', `${head}:refs/heads/${RELEASE_BRANCH}`);

let pr = existing[0];
if (!pr) {
	pr = await github.request('POST', 'pulls', {
		base: 'main', head: RELEASE_BRANCH, title,
		body: `## Release ${releaseTag(version)}\n\nAutomated release PR. Only this PR is eligible for auto-merge.\n\n${notes}`,
	});
	console.log(`Created release PR #${pr.number}`);
} else {
	if (pr.title !== title) await github.request('PATCH', `pulls/${pr.number}`, { title });
	await github.request('PATCH', `issues/${pr.number}`, {
		body: `## Release ${releaseTag(version)}\n\nAutomated release PR. Only this PR is eligible for auto-merge.\n\n${notes}`,
	});
	console.log(`Updated release PR #${pr.number}`);
	if (pr.base.sha !== sha) {
		console.log(`::warning::Release PR base ${pr.base.sha} is behind main ${sha}; waiting for the next main push`);
	}
}

// Auto-merge ONLY for a strictly validated release PR. CI must pass first.
if (env.AUTOMERGE_RELEASE === 'true') {
	await github.request('PUT', `pulls/${pr.number}/auto-merge`, { merge_method: 'squash' });
	console.log(`Enabled auto-merge for release PR #${pr.number}`);
}
console.log(`::notice::Prepared ${title} at ${head} from main ${sha}`);
