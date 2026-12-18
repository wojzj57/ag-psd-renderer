#!/usr/bin/env node
// Verify that the push to main is the merge of a validated release PR and
// matches the version in package.json. Runs with read-only GITHUB_TOKEN.
import { appendFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { GitHub } from './github.mjs';
import { isSemver, releaseTag, releaseTitle } from './conventional.mjs';

const env = process.env;
const github = new GitHub(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN);
const out = (key, value) => appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`, 'utf8');

const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const version = pkg.version;
if (!isSemver(version)) throw new Error('package.json version is not semver');
const tag = releaseTag(version);
const expected = releaseTitle(version);
const message = env.MESSAGE?.split('\n')[0] ?? '';
if (message !== expected) throw new Error(`Expected release commit title ${expected}, got ${message}`);

// Trusted provenance: the merge must be a squash of PR #N into main.
const search = await github.graphql(`query($q: String!) {
	search(query: $q, type: ISSUE, first: 10) { nodes { ... on PullRequest {
		number title merged baseRefName headRefName headRepositoryOwner { login }
		mergeCommit { oid }
	} } }
}`, { q: `repo:${env.GITHUB_REPOSITORY} is:pr is:merged base:main ${tag}` });
const matches = search.search.nodes.filter(p => p.mergeCommit?.oid === env.GITHUB_SHA);
if (matches.length !== 1) throw new Error(`Cannot uniquely locate the release PR merged at ${env.GITHUB_SHA}`);
const pr = matches[0];
if (pr.headRefName !== 'automation/release' || pr.headRepositoryOwner?.login !== env.GITHUB_REPOSITORY.split('/')[0]) {
	throw new Error('Release merge did not come from this repository\'s automation/release branch');
}
if (pr.title !== expected) throw new Error(`Merged PR title ${pr.title} != ${expected}`);
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
if (lock.version !== version || lock.packages?.['']?.version !== version) {
	throw new Error('package-lock.json version does not match package.json');
}
console.log(`Release merge ${env.GITHUB_SHA} verified as ${tag} (PR #${pr.number})`);
out('release', 'true');
out('tag', tag);
out('version', version);
