// Compute the release plan from trusted repository state.
import assert from 'node:assert/strict';
import { bumpOf, compareSemver, highestBump, isSemver, nextVersion, parseTitle, releaseTag } from './conventional.mjs';

const FIRST_STABLE = '1.0.0';

/**
 * Resolve the last actual release point, then walk merged PRs after it.
 * `prs` is newest-first, as returned by the search API.
 */
export function computePlan({ version, tagVersion, baseSha, prs, firstStable }) {
	assert.ok(isSemver(version), 'package.json version must be a plain semver');
	const currentTag = releaseTag(version);
	if (tagVersion && tagVersion !== version) {
		throw new Error(`Latest release tag ${releaseTag(tagVersion)} does not match package.json ${currentTag}`);
	}
	// Changes are recomputed from the last actual release point, never from a
	// stored counter. Release PRs themselves are excluded from the changelog.
	// Exactly one release PR may be open in the planning window; an older tag
	// that is no longer in the window is anchored by SHA instead.
	const inWindow = prs.filter(p => p.isRelease && p.version !== tagVersion);
	if (inWindow.length > 1 || inWindow.some(p => p.version && compareSemver(p.version, version) >= 0)) {
		throw new Error(`Ambiguous release history in the planning window: ${inWindow.map(p => p.version).join(', ')}`);
	}
	let anchor;
	if (tagVersion) {
		const tagged = prs.find(p => p.isRelease && p.version === tagVersion);
		if (tagged) anchor = tagged;
		else anchor = { mergeCommitSha: baseSha, version: tagVersion, index: prs.length };
	} else {
		anchor = { mergeCommitSha: baseSha, version: version, index: prs.length };
	}
	const changes = prs.filter(p => p.index < anchor.index && !p.isRelease && parseTitle(p.title));
	const levels = changes.map(p => bumpOf(parseTitle(p.title))).filter(Boolean);
	const bump = firstStable && compareSemver(version, FIRST_STABLE) < 0 && levels.length
		? 'breaking'
		: highestBump(levels);
	let next = nextVersion(version, bump);
	if (firstStable && compareSemver(version, FIRST_STABLE) < 0) {
		if (next && (bump === 'breaking' || bump === 'minor')) next = FIRST_STABLE;
		if (next) assert.ok(compareSemver(next, version) > 0, 'First stable release must advance the version');
	}
	return {
		version, currentTag, bump, next,
		anchorSha: anchor.mergeCommitSha,
		changes,
		firstStable: Boolean(firstStable),
	};
}

/** Fetch trusted state: tags, PRs merged into main, and the tag's merge commit. */
export async function loadState({ github, version, baseSha, firstStable = false }) {
	const [tags, search] = await Promise.all([
		github.paginate('tags'),
		github.graphql(`query($q: String!) {
			search(query: $q, type: ISSUE, first: 100) {
				nodes { ... on PullRequest {
					number title mergedAt mergeCommit { oid }
					baseRefName headRefName headRepositoryOwner { login }
					author { login }
					files(first: 100) { nodes { path } }
					commits(last: 100) { nodes { commit { oid message } } }
				} }
			}
		}`, { q: `repo:${github.repo} is:pr is:merged base:main sort:updated-desc` }),
	]);
	const tagVersions = tags.map(t => t.name.replace(/^v/, '')).filter(isSemver).sort(compareSemver);
	const tagVersion = tagVersions.at(-1) ?? null;
	if (tagVersion && compareSemver(tagVersion, version) > 0) {
		throw new Error(`Latest tag ${releaseTag(tagVersion)} is ahead of package.json ${version}`);
	}
	const tagCommitSha = tagVersion ? tags.find(t => t.name === releaseTag(tagVersion)).commit.sha : null;

	const prs = search.search.nodes.map((p, index) => {
		const paths = p.files.nodes.map(f => f.path);
		const message = p.commits.nodes.map(c => c.commit.message).join('\n');
		const match = /^chore\(release\): (v[0-9]+\.[0-9]+\.[0-9]+)$/m.exec(message);
		const releaseVersion = match?.[1].slice(1) ?? null;
		return {
			index,
			number: p.number,
			title: p.title,
			mergeCommitSha: p.mergeCommit?.oid ?? null,
			baseRefName: p.baseRefName,
			headRefName: p.headRefName,
			headOwner: p.headRepositoryOwner?.login ?? null,
			author: p.author?.login ?? null,
			mergedAt: p.mergedAt,
			paths,
			isRelease: releaseVersion !== null,
			version: releaseVersion,
		};
	});
	// A release tag can point at a commit that pre-dates the search window.
	// Anchor by SHA when the matching release PR is not in the window.
	const plan = computePlan({ version, tagVersion, baseSha, prs, firstStable });
	if (tagVersion && tagCommitSha && plan.anchorSha !== tagCommitSha) {
		plan.anchorSha = tagCommitSha;
	}
	return { tagVersion, tagCommitSha, prs, plan };
}

export { FIRST_STABLE };
