#!/usr/bin/env node
// Publish an already-tested tarball and create the matching GitHub Release.
// Idempotent: npm success only ever fills in a missing GitHub Release/assets.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { GitHub } from './github.mjs';
import { isSemver, releaseTag } from './conventional.mjs';
import { releaseNotes } from './changelog-lib.mjs';
import { loadState } from './plan.mjs';

const env = process.env;
for (const key of ['GITHUB_REPOSITORY', 'GITHUB_TOKEN', 'GITHUB_SHA', 'ARTIFACT_DIR']) {
	if (!env[key]) throw new Error(`Missing ${key}`);
}
const github = new GitHub(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN);
const repo = env.GITHUB_REPOSITORY;
const sha = env.GITHUB_SHA;
const tag = releaseTag(JSON.parse(await readFile('package.json', 'utf8')).version);
const version = tag.slice(1);
assert.ok(isSemver(version), `Invalid release version ${version}`);

// The tag must be the one created for this exact merge commit.
const tagRef = await github.request('GET', `git/ref/tags/${tag}`);
if (tagRef.object.type !== 'commit' || tagRef.object.sha !== sha) {
	throw new Error(`Tag ${tag} does not point at ${sha}`);
}
const head = await github.request('GET', `commits/${sha}`);
if (!/^chore\(release\): v/.test(head.commit.message.split('\n')[0])) {
	throw new Error(`${sha} is not a release merge commit`);
}

// Exactly one tarball, with the exact expected name and SHA256SUMS entry.
const files = (await readdir(env.ARTIFACT_DIR)).sort();
const tarball = `ag-psd-renderer-${version}.tgz`;
assert.deepEqual(files, ['SHA256SUMS', tarball], `Unexpected artifacts: ${files.join(', ')}`);
const bytes = await readFile(`${env.ARTIFACT_DIR}/${tarball}`);
const digest = createHash('sha256').update(bytes).digest('hex');
const sums = (await readFile(`${env.ARTIFACT_DIR}/SHA256SUMS`, 'utf8')).trim();
assert.equal(sums, `${digest}  ${tarball}`, 'SHA256SUMS does not match the tarball');

const registry = 'https://registry.npmjs.org/';
const published = await fetch(`${registry}${encodeURIComponent('ag-psd-renderer').replace('%40', '@')}/${version}`).then(async r => {
	if (r.status === 404) return null;
	if (!r.ok) throw new Error(`Registry lookup failed: ${r.status}`);
	return r.json();
});

// Releases (and their assets) are the only step that may need resuming.
const releases = await github.paginate('releases');
const release = releases.find(r => r.tag_name === tag);
const expectedNotes = releaseNotes({ version, date: new Date().toISOString().slice(0, 10),
	changes: (await loadState({ github, version, baseSha: sha })).plan.changes, repo });

if (published) {
	if (published.dist?.integrity && published.version !== version) throw new Error('Registry version mismatch');
	console.log(`${version} is already on npm; checking the GitHub Release only`);
	const wantedIntegrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
	const registryTarball = published.dist.tarball;
	const remote = Buffer.from(await (await fetch(registryTarball)).arrayBuffer());
	const remoteSha = createHash('sha256').update(remote).digest('hex');
	if (remoteSha !== digest) throw new Error(`Registry tarball differs from ${tarball}; stop`);
	if (published.dist.integrity !== wantedIntegrity) throw new Error('Registry integrity differs; stop');
	console.log(`Registry integrity ${published.dist.integrity} and tarball SHA256 ${remoteSha} verified`);
	if (!release) {
		console.log('::warning::npm publish succeeded but the GitHub Release is missing; creating it');
	} else {
		const names = release.assets.map(a => a.name).sort();
		if (names.includes(tarball) && names.includes('SHA256SUMS')) {
			console.log(`${tag} release and assets already present; nothing to do`);
			process.exit(0);
		}
		console.log('::warning::npm publish succeeded but release assets are incomplete; uploading the missing ones');
	}
} else {
	// Publish with npm Trusted Publishing (OIDC). No NPM_TOKEN is stored.
	execFileSync('npm', ['publish', `${env.ARTIFACT_DIR}/${tarball}`, '--provenance', '--access', 'public', '--registry', registry], { stdio: 'inherit' });
	const check = await fetch(`${registry}ag-psd-renderer/${version}`);
	if (!check.ok) throw new Error(`npm publish did not produce ${version}`);
	const data = await check.json();
	const wantedIntegrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
	if (data.dist?.integrity !== wantedIntegrity) throw new Error('Published integrity differs from the tested tarball');
	console.log(`Published ${version} with integrity ${data.dist.integrity}`);
}

// GitHub Tag/Release use the separate minimal-permission token (GITHUB_TOKEN).
let target = release;
if (!target) {
	target = await github.request('POST', 'releases', {
		tag_name: tag, name: releaseTag(version), target_commitish: sha,
		body: expectedNotes, draft: false, prerelease: false,
	});
	console.log(`Created GitHub Release ${tag}`);
}
// gh release upload works with GITHUB_TOKEN; only missing assets are added.
const missing = [tarball, 'SHA256SUMS'].filter(n => !target.assets.some(a => a.name === n));
if (missing.length) {
	execFileSync('gh', ['release', 'upload', tag,
		...missing.map(n => `${env.ARTIFACT_DIR}/${n}`), '--clobber', '--repo', repo], { stdio: 'inherit' });
	console.log(`Uploaded ${missing.join(', ')} to ${tag}`);
}
console.log(`::notice::Release ${tag} complete at ${sha}, SHA256 ${digest}`);
