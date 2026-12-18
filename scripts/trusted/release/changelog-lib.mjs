// Render the changelog and release notes from exactly one source structure.
import { parseTitle } from './conventional.mjs';

const HEADINGS = [
	['breaking', 'Breaking changes'],
	['feat', 'Features'],
	['fix', 'Bug fixes'],
	['perf', 'Performance'],
	['refactor', 'Refactors'],
	['revert', 'Reverts'],
	['docs', 'Documentation'],
	['test', 'Tests'],
	['ci', 'CI'],
	['chore', 'Chores'],
	['style', 'Style'],
];

export function sectionOf(parsed) {
	return parsed.breaking ? 'breaking' : (HEADINGS.some(([key]) => key === parsed.type) ? parsed.type : 'chore');
}

/** Group changes; `link` maps a PR number to a Markdown link. */
export function groupChanges(changes, link = n => `#${n}`) {
	const groups = new Map();
	for (const pr of changes) {
		const parsed = parseTitle(pr.title);
		if (!parsed) continue;
		const key = sectionOf(parsed);
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(`- ${parsed.description}${parsed.scope ? ` (${parsed.scope})` : ''} (${link(pr.number)})`);
	}
	return groups;
}

export function releaseNotes({ version, date, changes, repo }) {
	const link = n => `[#${n}](https://github.com/${repo}/pull/${n})`;
	const lines = [`## ${version} (${date})`, ''];
	const groups = groupChanges(changes, link);
	for (const [key, heading] of HEADINGS) {
		if (!groups.has(key)) continue;
		lines.push(`### ${heading}`, '', ...groups.get(key), '');
	}
	if (lines.length === 2) lines.push('_No categorized changes._', '');
	return lines.join('\n').trimEnd() + '\n';
}

export function changelogSection({ version, date, changes, repo }) {
	const link = n => `[#${n}](https://github.com/${repo}/pull/${n})`;
	const lines = [`## [${version}] - ${date}`, ''];
	const groups = groupChanges(changes, link);
	for (const [key, heading] of HEADINGS) {
		if (!groups.has(key)) continue;
		lines.push(`### ${heading}`, '', ...groups.get(key), '');
	}
	return lines.join('\n').trimEnd() + '\n';
}

export function prependChangelog(existing, section) {
	const body = existing.trimEnd();
	if (!body) return `# Changelog\n\n${section}`;
	const marker = '# Changelog';
	if (!body.startsWith(marker)) throw new Error('CHANGELOG.md must start with "# Changelog"');
	const rest = body.slice(marker.length).trimStart();
	return `${marker}\n\n${section}\n${rest ? rest + '\n' : ''}`;
}
