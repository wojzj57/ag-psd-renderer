#!/usr/bin/env node
// Create the vX.Y.Z tag for the exact release merge SHA (idempotent).
import { readFile } from 'node:fs/promises';
import { GitHub } from './github.mjs';
import { releaseTag, releaseTitle } from './conventional.mjs';

const env = process.env;
const github = new GitHub(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN);
const version = JSON.parse(await readFile('package.json', 'utf8')).version;
const tag = releaseTag(version);
if (tag !== env.TAG) throw new Error(`Tag ${env.TAG} != package.json ${tag}`);
try {
	const ref = await github.request('GET', `git/ref/tags/${tag}`);
	if (ref.object.sha !== env.SHA) throw new Error(`Tag ${tag} already points at ${ref.object.sha}, expected ${env.SHA}`);
	console.log(`Tag ${tag} already exists at ${env.SHA}`);
} catch (error) {
	if (!String(error.message).includes('(404)')) throw error;
	await github.request('POST', 'git/refs', { ref: `refs/tags/${tag}`, sha: env.SHA });
	console.log(`Created tag ${tag} at ${env.SHA} (${releaseTitle(version)})`);
}
