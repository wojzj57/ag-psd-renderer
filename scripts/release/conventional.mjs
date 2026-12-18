// Shared Conventional Commits parser. No dependencies: every release-path
// script must run on a plain GitHub-hosted runner with `npm ci` only.

/** Conventional Commits 1.0.0 + the PR-title grammar used by this repository. */
const TITLE = /^(?<type>[a-z]+)(?:\((?<scope>[A-Za-z0-9._/-]+)\))?(?<breaking>!)?:[ ](?<description>.+)$/;

const RELEASE_TYPES = new Set(['feat', 'fix', 'perf', 'refactor', 'revert']);

export function parseTitle(raw) {
	if (typeof raw !== 'string') return null;
	const title = raw;
	const match = TITLE.exec(title);
	if (!match) return null;
	const { type, scope, breaking, description } = match.groups;
	if (!description.trim() || description !== description.trim()) return null;
	return { title, type, scope: scope ?? '', breaking: Boolean(breaking), description };
}

/** Bump level contributed by one merged PR title; null means "no release". */
export function bumpOf(parsed) {
	if (!parsed) return null;
	if (parsed.breaking) return 'breaking';
	if (parsed.type === 'feat') return 'minor';
	return RELEASE_TYPES.has(parsed.type) ? 'patch' : null;
}

export function compareSemver(a, b) {
	const parse = v => v.split('.').map(Number);
	const [ax, ay, az] = parse(a);
	const [bx, by, bz] = parse(b);
	return ax - bx || ay - by || az - bz;
}

export function formatSemver(major, minor, patch) {
	return `${major}.${minor}.${patch}`;
}

/**
 * Resolve a bump against the current version.
 * Before 1.0.0 a breaking change bumps minor; from 1.0.0 it bumps major.
 */
export function nextVersion(current, level) {
	if (!level) return null;
	const [major, minor, patch] = current.split('.').map(Number);
	if (level === 'breaking') return formatSemver(major + (major === 0 ? 0 : 1), major === 0 ? minor + 1 : 0, 0);
	if (level === 'minor') return formatSemver(major, minor + 1, 0);
	return formatSemver(major, minor, patch + 1);
}

/** Highest bump among PRs since the last release: breaking > minor > patch > null. */
export function highestBump(levels) {
	const rank = { patch: 1, minor: 2, breaking: 3 };
	return levels.reduce((best, level) => (rank[level] ?? 0) > (rank[best] ?? 0) ? level : best, null);
}

export function isSemver(value) {
	return /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value ?? '');
}

export function releaseTag(version) {
	return `v${version}`;
}

export function releaseTitle(version) {
	return `chore(release): ${releaseTag(version)}`;
}
