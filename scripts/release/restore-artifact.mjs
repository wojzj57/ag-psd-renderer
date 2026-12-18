// Recovery of the exact .tgz that the read-only build job tested.
// The authoritative binding is the SHA256SUMS produced by that build (carried
// into this job, or already uploaded as a release asset). Bytes never vouch
// for themselves: a recovered tarball must match that digest.
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256, sha512Integrity } from './release-state.mjs';

export const SUMS_FILE = 'SHA256SUMS';
export function sumsFor(digest, tarball) { return `${digest}  ${tarball}\n`; }

/** Read the hash binding; there is no recovery without one. */
export async function readBinding(dir, tarball) {
	const files = (await readdir(dir)).sort();
	const text = await readFile(join(dir, SUMS_FILE), 'utf8');
	const lines = text.trim().split('\n');
	if (lines.length !== 1) throw new Error('Tested-artifact SHA256SUMS must have exactly one entry');
	const match = /^([0-9a-f]{64})  (.+)$/.exec(lines[0]);
	if (!match || match[2] !== tarball) throw new Error('Tested-artifact SHA256SUMS names the wrong tarball');
	const extras = files.filter(name => name !== SUMS_FILE && name !== tarball);
	if (extras.length) throw new Error(`Unexpected files in the artifact directory: ${extras.join(', ')}`);
	return match[1];
}

/** Reuse or restore the exact .tgz bound by the build job's SHA256SUMS. */
export async function verifyBinding({ dir, tarball, fetchBytes }) {
	const digest = await readBinding(dir, tarball);
	const files = await readdir(dir);
	let bytes;
	if (files.includes(tarball)) {
		bytes = await readFile(join(dir, tarball));
		if (sha256(bytes) !== digest) {
			throw new Error(`Existing ${tarball} conflicts with the tested-artifact hash binding; refusing to clobber`);
		}
		console.log(`Reusing the tested ${tarball} (SHA256 ${digest})`);
	} else {
		for (const [source, get] of fetchBytes) {
			try { bytes = await get(); } catch { continue; }
			if (sha256(bytes) !== digest) {
				throw new Error(`${source} ${tarball} differs from the tested-artifact hash binding; stop`);
			}
			await writeFile(join(dir, tarball), bytes);
			console.log(`Restored the tested ${tarball} from ${source} (SHA256 ${digest})`);
			break;
		}
		if (!bytes) throw new Error(`Cannot recover ${tarball} to match the tested-artifact hash binding`);
	}
	return { bytes, digest, sums: sumsFor(digest, tarball) };
}

/** Registry metadata; null when this version was never published. */
export async function registryVersion(registry, pkgName, version, { allowDifferentVersion = false } = {}) {
	const response = await fetch(`${registry}${pkgName}/${version}`, {
		headers: { Accept: 'application/json', 'User-Agent': 'ag-psd-renderer-release' },
	});
	if (response.status === 404) return null;
	if (!response.ok) throw new Error(`Registry lookup failed: ${response.status}`);
	const data = await response.json();
	if (!allowDifferentVersion && data.version !== version) {
		throw new Error(`Registry version mismatch: ${data.version}`);
	}
	return data;
}

/** Fail loudly if npm's copy disagrees with the exact tested bytes. */
export function checkRegistryIntegrity(published, bytes, version, expectedTarballUrl) {
	const integrity = published.dist?.integrity;
	if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) {
		throw new Error('Registry integrity is missing; stop');
	}
	if (integrity !== sha512Integrity(bytes)) {
		throw new Error('Registry integrity differs from the tested tarball; stop');
	}
	if (published.dist?.tarball !== expectedTarballUrl) {
		throw new Error(`Unexpected registry tarball ${published.dist?.tarball}`);
	}
	if (published.version !== version) throw new Error('Registry version mismatch');
}

/**
 * Locate the original push-triggered Publish run for the release SHA. The run
 * must be the publish.yml workflow on main at exactly that head_sha, so a
 * cross-run artifact download can only ever fetch that run's tested .tgz.
 */
export async function findPublishRun(github, sha) {
	if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('RELEASE_SHA must be a full 40-character SHA');
	const result = await github.request('GET', `actions/runs?head_sha=${sha}&per_page=100`);
	const runs = (result.workflow_runs ?? []).filter(run =>
		run.head_sha === sha &&
		run.event === 'push' &&
		run.name === 'Publish' &&
		run.path === '.github/workflows/publish.yml' &&
		run.head_branch === 'main' &&
		run.status === 'completed' &&
		Number.isSafeInteger(run.id) && run.id > 0);
	if (!runs.length) throw new Error(`No completed Publish run for ${sha} (push, main, publish.yml)`);
	return runs.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0].id;
}

/** The registry /latest endpoint returns a semantic version, not "latest". */
export function latestVersion(data) {
	if (data === null) return null;
	const version = data?.version;
	if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
		throw new Error(`Registry /latest did not return a semantic version: ${String(version)}`);
	}
	return version;
}
