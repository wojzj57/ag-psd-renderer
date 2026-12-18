#!/usr/bin/env node
// Create the vX.Y.Z tag for the exact release merge SHA (idempotent).
// contents:write only, no OIDC, no registry access.
import { GitHub } from './github.mjs';
import { fileAt, parseJson, verifyReleaseMerge, writeOutput } from './release-state.mjs';
import { isSemver, releaseTag, releaseTitle } from './conventional.mjs';

const env = process.env;
for (const key of ['GITHUB_REPOSITORY', 'GITHUB_TOKEN', 'RELEASE_SHA', 'TAG', 'VERSION']) {
	if (!env[key]) throw new Error(`Missing ${key}`);
}
const sha = env.RELEASE_SHA;
if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('RELEASE_SHA must be a full commit SHA');
const github = new GitHub(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN);

// Re-verify provenance at the trusted main SHA before any write.
const state = await verifyReleaseMerge(github, { sha, eventName: 'tag', message: env.MESSAGE, ref: env.GITHUB_REF });
const version = parseJson(await fileAt(github, sha, 'package.json'), 'package.json').version;
if (!isSemver(version)) throw new Error('package.json version is not semver');
const tag = releaseTag(version);
if (tag !== env.TAG || version !== env.VERSION || version !== state.version) {
	throw new Error(`Tag ${env.TAG} / version ${env.VERSION} != package.json ${tag}`);
}

try {
	const ref = await github.request('GET', `git/ref/tags/${tag}`);
	if (ref.object.type !== 'commit' || ref.object.sha !== sha) {
		throw new Error(`Tag ${tag} already points at ${ref.object.sha}, expected ${sha}`);
	}
	console.log(`Tag ${tag} already exists at ${sha}`);
} catch (error) {
	if (!String(error.message).includes('(404)')) throw error;
	await github.request('POST', 'git/refs', { ref: `refs/tags/${tag}`, sha });
	console.log(`Created tag ${tag} at ${sha} (${releaseTitle(version)})`);
}
await writeOutput('tag', tag);
