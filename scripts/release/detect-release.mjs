#!/usr/bin/env node
// Verify that the push to main (or a controlled recovery dispatch) is the
// exact merge SHA of a validated release PR. Runs with a read-only token.
// All version files are read through the API at the exact event SHA.
import { GitHub } from './github.mjs';
import { verifyReleaseMerge, writeOutput } from './release-state.mjs';
import { findPublishRun } from './restore-artifact.mjs';

const env = process.env;
const github = new GitHub(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN);
// A controlled dispatch targets a historical SHA on main. GITHUB_SHA (the
// current main tip) is never overridden; downstream jobs use RELEASE_SHA.
const recovery = env.GITHUB_EVENT_NAME === 'workflow_dispatch' && Boolean(env.RELEASE_SHA);
const sha = recovery ? env.RELEASE_SHA : env.GITHUB_SHA;
const result = await verifyReleaseMerge(github, {
	sha,
	eventName: recovery ? 'controlled-recovery' : env.GITHUB_EVENT_NAME,
	message: env.MESSAGE,
	ref: env.GITHUB_REF,
});
let runId = '';
if (result.release && recovery) {
	// Recovery is only ever a continuation of the original verified Publish run.
	runId = await findPublishRun(github, sha);
	console.log(`Controlled recovery of original Publish run ${runId} at ${sha}`);
}
if (!result.release) {
	console.log('Not a release push; skipping publish');
} else {
	console.log(`Release merge ${result.sha} verified as ${result.tag} (PR #${result.pr})`);
	await writeOutput('release', 'true');
	await writeOutput('tag', result.tag);
	await writeOutput('version', result.version);
	await writeOutput('sha', result.sha);
	await writeOutput('recover', recovery ? 'true' : 'false');
	await writeOutput('run_id', String(runId));
}
