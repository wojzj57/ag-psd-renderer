// Compute the release plan from trusted repository state.
import assert from 'node:assert/strict';
import {
	bumpOf, compareSemver, highestBump, isSemver, nextVersion, parseTitle, releaseTag,
} from './conventional.mjs';
import {
	GENESIS_SHA, GENESIS_VERSION, latestTag, releaseVersionOfMerge, resolveMerge, traceHistory,
} from './history.mjs';

const FIRST_STABLE = '1.0.0';
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
// On a fresh push event GitHub can lag in associating the just-merged PR.
const ASSOCIATION_ATTEMPTS = 3;

const HISTORY_QUERY = `query($owner: String!, $name: String!, $oid: GitObjectID!, $after: String) {
	repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit {
		oid
		history(first: ${PAGE_SIZE}, after: $after) {
			pageInfo { hasNextPage endCursor }
			nodes {
				oid message
				associatedPullRequests(first: 10) { nodes {
					number title mergedAt mergeCommit { oid }
					baseRefName headRefName headRepositoryOwner { login }
					url
				} }
			}
		}
	} } }
}`;

/**
 * Resolve the last actual release point, then walk merged PRs after it.
 * `prs` is newest-first, as returned by main history.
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
	// A maintainer-triggered first stable release always reaches 1.0.0, even
	// with no outstanding changes. It must never be re-triggered by automation.
	const wantsFirstStable = Boolean(firstStable) && compareSemver(version, FIRST_STABLE) < 0;
	const nextUnstable = nextVersion(version, highestBump(levels));
	let bump;
	let next;
	if (wantsFirstStable) {
		bump = 'breaking';
		next = FIRST_STABLE;
		assert.ok(compareSemver(next, version) > 0, 'First stable release must advance the version');
	} else {
		bump = highestBump(levels);
		next = nextUnstable;
	}
	return {
		version, currentTag, bump, next,
		anchorSha: anchor.mergeCommitSha,
		changes,
		firstStable: Boolean(firstStable),
	};
}

/**
 * Page the linear main history from the fixed base SHA, newest first, and stop
 * as soon as the anchor SHA is reached. Never scan the whole 10k-commit cap.
 */
async function mainHistory(github, baseSha, anchorSha) {
	const [owner, name] = github.repo.split('/');
	const commits = [];
	let after = null;
	for (let page = 0; page < MAX_PAGES; page++) {
		const data = await github.graphql(HISTORY_QUERY, { owner, name, oid: baseSha, after });
		const history = data.repository?.object?.history;
		assert.ok(history && Array.isArray(history.nodes), `Cannot read main commit history at ${baseSha}`);
		if (history.nodes[0] && commits.length === 0 && history.nodes[0].oid !== baseSha) {
			throw new Error(`Main history does not start at fixed base SHA ${baseSha}`);
		}
		const at = history.nodes.findIndex(c => c.oid === anchorSha);
		commits.push(...(at === -1 ? history.nodes : history.nodes.slice(0, at + 1)));
		if (at !== -1) return { commits, anchorReached: true };
		if (!history.pageInfo?.hasNextPage) return { commits, anchorReached: false };
		after = history.pageInfo.endCursor;
		assert.ok(typeof after === 'string' && after, 'Missing history page cursor');
	}
	throw new Error(`Main history exceeded ${MAX_PAGES} pages at ${baseSha}`);
}

/** Fetch trusted state: tags, main history and the PRs merged at each SHA. */
export async function loadState({ github, version, baseSha, firstStable = false }) {
	assert.ok(isSemver(version), 'package.json version must be a plain semver');
	assert.ok(baseSha, 'A fixed main base SHA is required');
	const tags = await github.paginate('tags');
	const latest = latestTag(tags, { isSemver, compareSemver, releaseTag });
	const tagVersion = latest?.version ?? null;
	const tagCommitSha = latest?.sha ?? null;
	if (tagVersion && compareSemver(tagVersion, version) > 0) {
		throw new Error(`Latest tag ${releaseTag(tagVersion)} is ahead of package.json ${version}`);
	}

	// With no tags, the initial main commit is the 0.1.0 boundary: everything
	// before it (the initial history scaffold) is excluded, and ci/chore-only
	// merges after it do not trigger a release. v0.1.0 may later be added as a
	// lightweight tag on any historical main commit, and a 0.1.1 release PR
	// can be merged before its tag exists (transient pause, never a throw).
	let anchorSha;
	let requireReleaseAnchor = false;
	if (tagCommitSha) {
		anchorSha = tagCommitSha;
		requireReleaseAnchor = compareSemver(tagVersion, GENESIS_VERSION) > 0;
	} else if (compareSemver(version, GENESIS_VERSION) === 0) {
		anchorSha = GENESIS_SHA;
	} else {
		// No tag for a version above 0.1.0: the window must still start at the
		// genesis boundary, so a merged-but-untagged release PR can be paused.
		anchorSha = GENESIS_SHA;
	}
	const { commits, anchorReached } = await mainHistory(github, baseSha, anchorSha);
	if (!anchorReached) {
		throw new Error(`Release anchor ${anchorSha} was not reached in main history from ${baseSha}`);
	}
	if (tagCommitSha && requireReleaseAnchor) {
		const anchor = commits.find(c => c.oid === anchorSha);
		const anchorRelease = anchor && releaseVersionOfMerge(anchor);
		if (!anchorRelease || anchorRelease !== tagVersion) {
			throw new Error(`Tag ${releaseTag(tagVersion)} at ${anchorSha} is not a release merge commit for ${tagVersion}`);
		}
	}
	let { window } = traceHistory({ commits, anchorSha, baseSha });
	if (!window.length && anchorSha !== baseSha && commits.at(-1)?.oid !== anchorSha) {
		throw new Error(`Release boundary ${anchorSha} is not reachable from ${baseSha}`);
	}

	// A push event can reach us before GitHub has associated the just-merged PR
	// with its squash commit. Re-read the bounded window from the same fixed
	// base SHA a few times; never silently skip an unassociated merge.
	const refresh = async () => {
		const retry = await mainHistory(github, baseSha, anchorSha);
		if (!retry.anchorReached) {
			throw new Error(`Release anchor ${anchorSha} was not reached in main history from ${baseSha}`);
		}
		return traceHistory({ commits: retry.commits, anchorSha, baseSha }).window;
	};
	const unassociated = w => w.find(c => (c.associatedPullRequests?.nodes?.length ?? 0) === 0);
	for (let attempt = 1; attempt < ASSOCIATION_ATTEMPTS && unassociated(window); attempt++) {
		window = await refresh();
	}
	if (unassociated(window)) {
		const c = unassociated(window);
		throw new Error(`Main commit ${c.oid} has no associated pull request; ` +
			'GitHub may not have associated the merged PR yet, re-run the release workflow');
	}

	const merged = [];
	for (const commit of window) {
		// Unassociated or ambiguous commits must never be silently dropped.
		const resolved = resolveMerge(commit);
		if (resolved) merged.push(resolved);
	}
	const prs = merged.map((p, index) => ({ ...p, index,
		headOwner: p.pullRequest?.headRepositoryOwner?.login ?? null,
		mergedAt: p.pullRequest?.mergedAt ?? null,
		paths: [],
	}));

	// A release PR merged but not yet tagged is a transient state between the
	// merge and tag creation. Pause instead of computing another release PR:
	// the publish workflow creates the tag and the next run resumes safely.
	const pending = prs.filter(p => p.isRelease);
	if (pending.length > 1) {
		throw new Error(`Ambiguous release history in the planning window: ${pending.map(p => p.version).join(', ')}`);
	}
	if (pending.length === 1) {
		const p = pending[0];
		if (p.version !== version) {
			throw new Error(`Untagged release merge ${releaseTag(p.version)} does not match package.json ${version}`);
		}
		const emptyPlan = computePlan({ version, tagVersion: null, baseSha, prs: [], firstStable: false });
		return { tagVersion, tagCommitSha, prs, plan: { ...emptyPlan,
			anchorSha: p.mergeCommitSha, changes: [], bump: null, next: null,
			paused: true, pendingTag: releaseTag(p.version), firstStable: Boolean(firstStable),
		} };
	}

	const plan = computePlan({ version, tagVersion, baseSha, prs: prs.filter(p => !p.isRelease), firstStable });
	plan.anchorSha = anchorSha;
	plan.paused = false;
	plan.pendingTag = null;
	return { tagVersion, tagCommitSha, prs, plan };
}

export { FIRST_STABLE };
