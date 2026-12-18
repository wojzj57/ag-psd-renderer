// Pure history tracing helpers. The release window is *always* the linear
// first-parent main history between a fixed base SHA and the last real version
// tag (or the 0.1.0 genesis boundary). Nothing here consults search results,
// update timestamps, PR timelines or development-branch commit bodies.
import { parseTitle, prTitleFromSubject, releaseVersionOfTitle } from './conventional.mjs';

/** The main commit that established the initial 0.1.0 release boundary. */
export const GENESIS_SHA = 'd3c12b4e9908edde05269ad74670b0ff78f2e055';
export const GENESIS_VERSION = '0.1.0';
export const RELEASE_BRANCH = 'automation/release';
const SQUASH_SUFFIX = / \(#(0|[1-9]\d*)\)$/;

/** Newest-first main history; the anchor is exclusive, the base inclusive. */
export function traceHistory({ commits, anchorSha, baseSha }) {
	const start = commits.findIndex(c => c.oid === anchorSha);
	if (start === -1) return { window: [], commits };
	return { window: commits.slice(0, start), commits };
}

/** Strip the squash suffix from a subject, but only when it is unambiguous. */
export function subjectTitle(subject) {
	const match = SQUASH_SUFFIX.exec(subject);
	return match ? subject.slice(0, -match[0].length) : subject;
}

/**
 * Verify one main commit's merge provenance and resolve its squash subject to
 * the PR title as it stood *at merge time*. The subject is the only trusted
 * source for the title: a PR's current title can be edited after merging, and
 * timeline APIs are neither needed nor consulted.
 */
export function resolveMerge(commit) {
	const subject = commit.message?.split('\n')[0] ?? '';
	const associated = commit.associatedPullRequests?.nodes ?? [];
	const release = releaseVersionOfTitle(subjectTitle(subject));
	if (associated.length !== 1) {
		throw new Error(`Main commit ${commit.oid} has ${associated.length} associated pull requests for ${JSON.stringify(subject)}; ` +
			'GitHub may not have associated the merged PR yet, re-run the release workflow');
	}
	const p = associated[0];
	if (p.baseRefName !== 'main') {
		throw new Error(`Associated PR #${p.number} was not merged into main`);
	}
	if (p.mergeCommit?.oid !== commit.oid) {
		throw new Error(`PR #${p.number} merge SHA ${p.mergeCommit?.oid} does not match main commit ${commit.oid}`);
	}
	const title = prTitleFromSubject(subject, p.number);
	if (title === null) {
		throw new Error(`Squash subject ${JSON.stringify(subject)} for PR #${p.number} is ambiguous`);
	}
	const suffix = SQUASH_SUFFIX.exec(subject);
	if (suffix && Number(suffix[1]) !== p.number) {
		throw new Error(`Squash subject ${JSON.stringify(subject)} refers to PR #${suffix[1]}, expected #${p.number}`);
	}
	if (release !== null) {
		if (title !== `chore(release): v${release}`) {
			throw new Error(`Release commit ${commit.oid} title does not match its squash subject`);
		}
		if (p.headRefName !== RELEASE_BRANCH) {
			throw new Error(`Release commit ${commit.oid} did not come from this repository's ${RELEASE_BRANCH} branch`);
		}
		return { commit, oid: commit.oid, number: p.number, title,
			version: release, isRelease: true, mergeCommitSha: p.mergeCommit.oid, pullRequest: p };
	}
	// A changelog entry must be a Conventional Commit title; otherwise the
	// window would silently lose a merged PR.
	if (!parseTitle(title)) {
		throw new Error(`Squash subject ${JSON.stringify(subject)} for PR #${p.number} is not a Conventional Commit`);
	}
	return { commit, oid: commit.oid, number: p.number, title,
		version: null, isRelease: false, mergeCommitSha: p.mergeCommit.oid, pullRequest: p };
}

/** The version of an exact release title (with or without the squash suffix). */
export function releaseVersionOfMerge(commit) {
	const resolved = resolveMerge(commit);
	return resolved?.isRelease ? resolved.version : null;
}

/** A valid version tag, sorted by semver, plus its commit SHA. */
export function latestTag(tags, { isSemver, compareSemver, releaseTag }) {
	const versions = tags.filter(t => t.name === releaseTag(t.name.slice(1)) && isSemver(t.name.slice(1)))
		.map(t => ({ version: t.name.slice(1), sha: t.commit?.sha ?? null }))
		.sort((a, b) => compareSemver(a.version, b.version));
	return versions.at(-1) ?? null;
}
