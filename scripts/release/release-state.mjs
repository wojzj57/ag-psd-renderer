// Shared, read-only release identity resolution for the publish path.
// Kept separate from github.mjs (a shared helper owned by another workstream).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isSemver, releaseTag, releaseTitle } from './conventional.mjs';

export const RELEASE_BRANCH = 'automation/release';
export const RELEASE_PATHS = ['package.json', 'package-lock.json', 'CHANGELOG.md'];
export const MIN_NPM = '11.5.1';
export const GITHUB_OUTPUT = 'GITHUB_OUTPUT';

export async function writeOutput(key, value, env = process.env) {
	const file = env[GITHUB_OUTPUT];
	if (!file) throw new Error(`Missing ${GITHUB_OUTPUT}`);
	const { appendFile } = await import('node:fs/promises');
	await appendFile(file, `${key}=${value}\n`, 'utf8');
}

/** Compare dotted numeric versions without a dependency. */
export function compareVersions(a, b) {
	const [x, y] = [a, b].map(v => v.split('.').map(Number));
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const diff = (x[i] ?? 0) - (y[i] ?? 0);
		if (diff) return diff < 0 ? -1 : 1;
	}
	return 0;
}

export function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
export function sha512Integrity(bytes) { return 'sha512-' + createHash('sha512').update(bytes).digest('base64'); }

/** Base64-decode a GitHub contents API response into a string. */
export function contentsText(entry, path) {
	if (entry?.encoding !== 'base64' || typeof entry?.content !== 'string') {
		throw new Error(`Cannot read trusted ${path} content`);
	}
	return Buffer.from(entry.content, 'base64').toString('utf8');
}

/** All files at an exact SHA through the API; never trust the checkout. */
export async function fileAt(github, sha, path) {
	if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Trusted content requires a full commit SHA');
	const entry = await github.request('GET', `contents/${path}?ref=${sha}`);
	return contentsText(entry, path).replace(/\r\n/g, '\n');
}

export function parseJson(text, label) {
	try { return JSON.parse(text); } catch { throw new Error(`${label} is not valid JSON`); }
}

/** Extract exactly one `## [x.y.z] - date` section from a changelog. */
export function changelogSectionFor(changelog, version) {
	const text = String(changelog).replace(/\r\n/g, '\n');
	const heading = /^## \[([^\]]+)\] - (\d{4}-\d{2}-\d{2})[^\S\r\n]*$/;
	const lines = text.split('\n');
	const start = lines.findIndex(line => {
		const match = heading.exec(line);
		return match && match[1] === version;
	});
	if (start < 0) throw new Error(`CHANGELOG.md has no ## [${version}] - date section`);
	let end = lines.length;
	for (let i = start + 1; i < lines.length; i++) {
		if (/^## \[/.test(lines[i])) { end = i; break; }
	}
	const section = lines.slice(start, end).join('\n').trimEnd();
	if (!section.trim()) throw new Error(`Empty ## [${version}] changelog section`);
	return section;
}

/** The exact release PR associated with a merge commit, without search. */
export async function associatedReleasePrs(github, sha) {
	let pulls;
	try {
		pulls = await github.request('GET', `commits/${sha}/pulls`);
	} catch (error) {
		if (!String(error.message).includes('(404)') && !String(error.message).includes('(422)')) throw error;
		const data = await github.graphql(`query($owner: String!, $name: String!, $oid: GitObjectID!) {
			repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit {
				associatedPullRequests(first: 10) { nodes {
					number title merged mergedAt mergeCommit { oid }
					baseRefName headRefName isCrossRepository
					repository { nameWithOwner } baseRepository { nameWithOwner }
					headRepositoryOwner { login } author { login }
					files(first: 100) { nodes { path } }
				} }
			} } }
		}`, { owner: github.repo.split('/')[0], name: github.repo.split('/')[1], oid: sha });
		const nodes = data.repository?.object?.associatedPullRequests?.nodes ?? [];
		pulls = nodes.map(p => ({
			number: p.number, title: p.title, merged: p.merged, merged_at: p.mergedAt,
			merge_commit_sha: p.mergeCommit?.oid,
			base: { ref: p.baseRefName, repo: { full_name: p.baseRepository?.nameWithOwner ?? github.repo } },
			head: { ref: p.headRefName,
				repo: { full_name: p.isCrossRepository ? 'fork/unknown' : github.repo } },
			user: { login: p.author?.login },
			files: p.files?.nodes?.map(f => f.path),
			trusted: p.repository?.nameWithOwner === github.repo && p.headRepositoryOwner?.login === github.repo.split('/')[0],
		}));
	}
	assert.ok(Array.isArray(pulls), `Expected an array from commits/${sha}/pulls`);
	return pulls;
}

/** Verify the exact merge SHA corresponds to the validated release PR. */
export async function verifyReleaseMerge(github, { sha, eventName, message, ref }) {
	const controlled = eventName === 'controlled-recovery';
	const dispatch = eventName === 'workflow_dispatch' || controlled;
	if (dispatch && ref !== 'refs/heads/main') {
		throw new Error(`Controlled recovery is only allowed from refs/heads/main, got ${ref}`);
	}
	if (controlled && !/^[0-9a-f]{40}$/.test(sha)) {
		throw new Error('RELEASE_SHA must be a full 40-character SHA');
	}
	const title = String(message ?? '').split('\n')[0];
	// A push event is filtered by the workflow before this script runs; a
	// workflow_dispatch event has no head_commit message by definition.
	if (!dispatch && !/^chore\(release\): v/.test(title)) return { release: false };
	const pkg = parseJson(await fileAt(github, sha, 'package.json'), 'package.json');
	const version = pkg.version;
	if (!isSemver(version)) throw new Error('package.json version is not semver');
	const tag = releaseTag(version);
	const expected = releaseTitle(version);
	if (!dispatch && title !== expected && !/^chore\(release\): v[\d.]+ \(#\d+\)$/.test(title)) {
		throw new Error(`Expected release commit title ${expected}, got ${title}`);
	}

	// The exact SHA from the event, never a search result or a dispatch input.
	const pulls = await associatedReleasePrs(github, sha);
	const candidates = pulls.filter(p => p.title === expected || p.title === `${expected} (#${p.number})`);
	if (candidates.length !== 1) throw new Error(`Cannot uniquely locate a merged release PR associated with ${sha} (${candidates.length} candidates)`);
	const pr = candidates[0];
	const detail = await github.request('GET', `pulls/${pr.number}`);
	if (detail.state !== 'closed' || !detail.merged) throw new Error(`PR #${pr.number} is not merged`);
	if (detail.merge_commit_sha !== sha) throw new Error(`PR #${pr.number} merge SHA != ${sha}`);
	if (detail.base.ref !== 'main' || detail.base.repo?.full_name !== github.repo) {
		throw new Error('Release PR must target main in this repository');
	}
	if (detail.head.ref !== RELEASE_BRANCH || detail.head.repo?.full_name !== github.repo) {
		throw new Error(`Release merge did not come from this repository's ${RELEASE_BRANCH} branch`);
	}
	if (detail.title !== expected && detail.title !== `${expected} (#${detail.number})`) {
		throw new Error(`Release PR title ${detail.title} != ${expected}`);
	}
	if (pr.trusted === false) throw new Error('Release PR is not from this repository');
	const files = await github.paginate(`pulls/${pr.number}/files`);
	const paths = files.map(f => f.filename).sort();
	if (paths.join(',') !== [...RELEASE_PATHS].sort().join(',')) {
		throw new Error(`Release PR must change exactly the three version files; got ${paths.join(', ')}`);
	}
	if (files.some(f => f.status === 'removed' || f.filename.startsWith('.github/workflows/'))) {
		throw new Error('Release PR must not remove files or modify workflows');
	}
	const commit = await github.request('GET', `commits/${sha}`);
	const commitTitle = String(commit.commit?.message ?? '').split('\n')[0];
	if (commitTitle !== expected && !new RegExp(`^${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(#\\d+\\)$`).test(commitTitle)) {
		throw new Error(`${sha} is not the release merge commit`);
	}
	const commitPaths = (commit.files ?? []).map(f => f.filename).sort();
	if (commitPaths.join(',') !== [...RELEASE_PATHS].sort().join(',') ||
		commitPaths.some(p => p.startsWith('.github/workflows/'))) {
		throw new Error('Release commit must change exactly three files and no workflows');
	}
	const lock = parseJson(await fileAt(github, sha, 'package-lock.json'), 'package-lock.json');
	if (lock.version !== version || lock.packages?.['']?.version !== version) {
		throw new Error('package-lock.json version does not match package.json');
	}
	const changelog = await fileAt(github, sha, 'CHANGELOG.md');
	const notes = changelogSectionFor(changelog, version);

	if (dispatch) {
		// A manual recovery must be a SHA already contained in main whose
		// release PR passed CI. `ahead` means the SHA is *not* on main yet.
		const comparison = await github.request('GET', `compare/main...${sha}`);
		if (!['identical', 'behind'].includes(comparison.status)) {
			throw new Error(`Recovery SHA ${sha} is not contained in main (${comparison.status})`);
		}
		// GET commits/{sha}/check-runs returns { total_count, check_runs }, not
		// an array, so paginate() cannot be used here.
		const required = [];
		for (let page = 1; page <= 10; page++) {
			const result = await github.request('GET',
				`commits/${detail.head.sha}/check-runs?per_page=100&page=${page}`);
			assert.ok(Array.isArray(result?.check_runs), 'Unexpected check-runs response');
			required.push(...result.check_runs.filter(r =>
				r.name === 'CI / Required' && r.app?.id === 15368 &&
				r.status === 'completed' && r.conclusion === 'success'));
			if (result.check_runs.length < 100) break;
		}
		if (!required.length) {
			throw new Error(`Release PR head ${detail.head.sha} has no successful CI / Required check`);
		}
	}
	return { release: true, tag, version, sha, pr: detail.number, notes };
}
