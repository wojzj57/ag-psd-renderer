#!/usr/bin/env node
// Publish the exact tarball that the read-only build job tested, once, with
// Trusted Publishing; then create/resume the matching GitHub Release using the
// release commit's own CHANGELOG section as notes. No clobber, no recomputed
// notes, no re-publication after npm success.
//
// Usage: publish.mjs <npm|github|restore>   (ARTIFACT_DIR, RELEASE_SHA, ...)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { GitHub } from './github.mjs';
import { isSemver, releaseTag } from './conventional.mjs';
import { MIN_NPM, changelogSectionFor, compareVersions, fileAt,
	sha256, sha512Integrity } from './release-state.mjs';
import { checkRegistryIntegrity, latestVersion, registryVersion, SUMS_FILE, verifyBinding } from './restore-artifact.mjs';

const PKG_NAME = 'ag-psd-renderer';
const REGISTRY = 'https://registry.npmjs.org/';
const env = process.env;
const mode = process.argv[2];
if (!['npm', 'github', 'restore'].includes(mode)) throw new Error('Usage: publish.mjs <npm|github|restore>');
for (const key of ['GITHUB_REPOSITORY', 'GITHUB_TOKEN', 'RELEASE_SHA', 'ARTIFACT_DIR', 'VERSION', 'TAG']) {
	if (!env[key]) throw new Error(`Missing ${key}`);
}
const github = new GitHub(env.GITHUB_REPOSITORY, env.GITHUB_TOKEN);
const sha = env.RELEASE_SHA;
if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('RELEASE_SHA must be a full commit SHA');
const version = env.VERSION;
if (!isSemver(version)) throw new Error(`Invalid release version ${version}`);
const tag = releaseTag(version);
if (tag !== env.TAG) throw new Error(`TAG ${env.TAG} != VERSION ${tag}`);
const tarball = `${PKG_NAME}-${version}.tgz`;
const expectedTarballUrl = `${REGISTRY}${PKG_NAME}/-/${tarball}`;
const assetDir = env.ARTIFACT_DIR;

async function getBytes(url, { accept = 'application/octet-stream', token } = {}) {
	const response = await fetch(url, { headers: {
		Accept: accept,
		'User-Agent': 'ag-psd-renderer-release',
		...token ? { Authorization: `Bearer ${token}` } : {},
	} });
	if (!response.ok) throw new Error(`GET ${url} failed (${response.status})`);
	return Buffer.from(await response.arrayBuffer());
}

/** The tag must be the one created for this exact merge commit. */
async function verifyTag() {
	const ref = await github.request('GET', `git/ref/tags/${tag}`);
	if (ref.object?.type !== 'commit' || ref.object.sha !== sha) {
		throw new Error(`Tag ${tag} does not point exactly at ${sha}`);
	}
	const commit = await github.request('GET', `commits/${sha}`);
	const title = String(commit.commit?.message ?? '').split('\n')[0];
	if (!/^chore\(release\): v[\d.]+( \(#\d+\))?$/.test(title)) {
		throw new Error(`${sha} is not a release merge commit`);
	}
	const paths = (commit.files ?? []).map(f => f.filename).sort();
	const wanted = ['CHANGELOG.md', 'package-lock.json', 'package.json'];
	if (paths.join(',') !== wanted.join(',') || paths.some(p => p.startsWith('.github/workflows/'))) {
		throw new Error('Release commit must change exactly three files and no workflows');
	}
}

/** Read and verify the one tested .tgz and its SHA256SUMS. */
async function localArtifacts() {
	const files = (await readdir(assetDir)).sort();
	assert.deepEqual(files, [SUMS_FILE, tarball], `Unexpected artifacts: ${files.join(', ')}`);
	const bytes = await readFile(join(assetDir, tarball));
	const digest = sha256(bytes);
	const sums = `${digest}  ${tarball}\n`;
	const actual = await readFile(join(assetDir, 'SHA256SUMS'), 'utf8');
	assert.equal(actual.trim(), sums.trim(), 'SHA256SUMS does not match the tarball');
	return { bytes, digest, sums };
}

async function registryState({ checkBytes = true, local } = {}) {
	const published = await registryVersion(REGISTRY, PKG_NAME, version);
	if (!published) return null;
	checkRegistryIntegrity(published, local?.bytes ?? await readFile(join(assetDir, tarball)),
		version, expectedTarballUrl);
	if (checkBytes) {
		const remote = await getBytes(expectedTarballUrl);
		if (sha512Integrity(remote) !== published.dist.integrity) {
			throw new Error('Registry tarball bytes differ from the integrity field');
		}
		if (sha256(remote) !== (local?.digest ?? sha256(await readFile(join(assetDir, tarball))))) {
			throw new Error('Registry tarball differs from the tested tarball; stop');
		}
	}
	return published;
}

/** GitHub REST uses the plural `releases/tags/{tag}` endpoint. */
async function findRelease() {
	try { return await github.request('GET', `releases/tags/${tag}`); }
	catch (error) {
		if (!String(error.message).includes('(404)')) throw error;
		return null;
	}
}

async function assetBytes(asset) { return getBytes(asset.url, { token: env.GITHUB_TOKEN }); }

/** Upload one missing release asset; never overwrite an existing name. */
async function uploadAsset(release, name, bytes) {
	const url = release.upload_url.replace(/\{[^}]*\}$/, '') + `?name=${encodeURIComponent(name)}`;
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			Accept: 'application/vnd.github+json',
			Authorization: `Bearer ${env.GITHUB_TOKEN}`,
			'X-GitHub-Api-Version': '2022-11-28',
			'Content-Type': 'application/octet-stream',
			'User-Agent': 'ag-psd-renderer-release',
		},
		body: bytes,
	});
	if (!response.ok) throw new Error(`Uploading ${name} failed (${response.status}): ${await response.text()}`);
	return response.json();
}

/** Only trusted sources bound to the build job's SHA256SUMS may restore bytes. */
async function restore() {
	await verifyTag();
	const sources = [
		['registry', () => getBytes(expectedTarballUrl)],
		['GitHub Release', async () => {
			const release = await findRelease();
			const asset = release?.assets?.find(a => a.name === tarball);
			if (!asset) throw new Error(`No ${tarball} release asset`);
			return assetBytes(asset);
		}],
	];
	const local = await verifyBinding({ dir: assetDir, tarball, fetchBytes: sources });
	await writeFile(join(assetDir, SUMS_FILE), local.sums);
	const published = await registryState({ checkBytes: false, local });
	if (published) checkRegistryIntegrity(published, local.bytes, version, expectedTarballUrl);
	console.log(`Recovered the tested ${tarball} (SHA256 ${local.digest})`);
}

async function publishNpm() {
	const current = execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim();
	if (compareVersions(current, MIN_NPM) < 0) {
		throw new Error(`npm ${current} is too old; Trusted Publishing requires >= ${MIN_NPM}`);
	}
	await verifyTag();
	const local = await localArtifacts();
	const wanted = sha512Integrity(local.bytes);
	const published = await registryState({ local });
	if (published) {
		if (published.dist.integrity !== wanted) throw new Error('Registry integrity differs from the tested tarball; stop');
		console.log(`${version} is already on npm with integrity ${wanted}; not publishing again`);
		return;
	}
	// Never let a recovery of an older version move npm's `latest` tag.
	const latest = latestVersion(await registryVersion(REGISTRY, PKG_NAME, 'latest', { allowDifferentVersion: true }));
	if (latest && compareVersions(version, latest) < 0) {
		execFileSync('npm', ['publish', join(assetDir, tarball), '--provenance', '--access', 'public',
			'--tag', `release-${version}`, '--registry', REGISTRY], { stdio: 'inherit' });
	} else {
		// OIDC Trusted Publishing: no NPM_TOKEN, no npm ci in this job.
		execFileSync('npm', ['publish', join(assetDir, tarball), '--provenance', '--access', 'public',
			'--registry', REGISTRY], { stdio: 'inherit' });
	}
	const check = await registryState({ local });
	if (!check || check.dist.integrity !== wanted) {
		throw new Error('Published integrity differs from the tested tarball');
	}
	console.log(`Published ${version} with integrity ${wanted}`);
}

async function publishGithub() {
	await verifyTag();
	const local = await localArtifacts();
	const published = await registryState({ local });
	if (!published) throw new Error(`${version} is not on npm; the OIDC job must succeed first`);
	checkRegistryIntegrity(published, local.bytes, version, expectedTarballUrl);

	// Notes come from the release commit's own CHANGELOG section only.
	const changelog = await fileAt(github, sha, 'CHANGELOG.md');
	const notes = changelogSectionFor(changelog, version);
	const release = await findRelease();
	let target = release;
	if (!target) {
		target = await github.request('POST', 'releases', {
			tag_name: tag, name: tag, target_commitish: sha,
			body: notes, draft: false, prerelease: false,
		});
		console.log(`Created GitHub Release ${tag} from the ${version} changelog section`);
	} else if (String(target.body ?? '').trim().replace(/\r\n/g, '\n') !== notes) {
		throw new Error(`GitHub Release ${tag} has empty or wrong notes; refusing to clobber`);
	}

	const wanted = [[tarball, local.bytes], [SUMS_FILE, Buffer.from(local.sums)]];
	for (const [name, bytes] of wanted) {
		const existing = target.assets?.find(a => a.name === name);
		if (!existing) {
			const created = await uploadAsset(target, name, bytes);
			target.assets.push(created);
			console.log(`Uploaded ${name} to ${tag}`);
			continue;
		}
		const remote = await assetBytes(existing);
		if (!remote.equals(bytes)) {
			throw new Error(`GitHub asset ${name} already exists with different bytes; refusing to clobber`);
		}
		if (existing.digest && existing.digest !== `sha256:${sha256(remote)}`) {
			throw new Error(`GitHub asset ${name} digest differs from its bytes`);
		}
		console.log(`GitHub asset ${name} matches the tested bytes`);
	}
	console.log(`::notice::Release ${tag} complete at ${sha}, SHA256 ${local.digest}`);
}

if (mode === 'restore') await restore();
else if (mode === 'npm') await publishNpm();
else await publishGithub();
