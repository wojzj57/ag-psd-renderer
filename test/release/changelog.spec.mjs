// Changelog and release notes must come from the same change structure.
import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { changelogSection, prependChangelog, releaseNotes, sectionOf } from '../../scripts/release/changelog-lib.mjs';
import { parseTitle } from '../../scripts/release/conventional.mjs';

const changes = [
	{ number: 12, title: 'feat(cli): add a renderer' },
	{ number: 13, title: 'fix: repair a mask' },
	{ number: 14, title: 'docs: explain install' },
	{ number: 15, title: 'feat!: change the ABI' },
];
const data = { version: '0.2.0', date: '2026-12-18', changes, repo: 'wojzj57/ag-psd-renderer' };

describe('changelog generation', () => {
	it('groups breaking changes separately', () => {
		assert.equal(sectionOf(parseTitle('feat!: x')), 'breaking');
		assert.equal(sectionOf(parseTitle('refactor: x')), 'refactor');
		assert.equal(sectionOf(parseTitle('unknown: x')), 'chore');
	});
	it('writes a reverse-chronological, categorized section with PR links', () => {
		const text = changelogSection(data);
		assert.ok(text.startsWith('## [0.2.0] - 2026-12-18'));
		assert.ok(text.indexOf('### Breaking changes') < text.indexOf('### Features'));
		assert.ok(text.includes('- change the ABI ([#15](https://github.com/wojzj57/ag-psd-renderer/pull/15))'));
		assert.ok(text.includes('- add a renderer (cli) ([#12]'));
		assert.ok(text.includes('### Documentation'));
	});
	it('uses the same categories and PR links in release notes', () => {
		const notes = releaseNotes(data);
		assert.ok(notes.startsWith('## 0.2.0 (2026-12-18)'));
		for (const n of [12, 13, 14, 15]) assert.ok(notes.includes(`/pull/${n})`));
		assert.ok(notes.includes('### Bug fixes'));
	});
	it('prepends to an existing changelog and preserves prior versions', () => {
		const existing = '# Changelog\n\n## [0.1.0] - 2026-12-01\n\n### Features\n\n- first ([#1](https://github.com/wojzj57/ag-psd-renderer/pull/1))\n';
		const result = prependChangelog(existing, changelogSection(data));
		assert.ok(result.startsWith('# Changelog\n\n## [0.2.0] - 2026-12-18'));
		assert.ok(result.indexOf('## [0.2.0]') < result.indexOf('## [0.1.0]'));
		assert.ok(result.includes('first ([#1]'));
	});
	it('creates a changelog when none exists and rejects a foreign header', () => {
		assert.ok(prependChangelog('', changelogSection(data)).startsWith('# Changelog\n\n## [0.2.0]'));
		assert.throws(() => prependChangelog('# Notes\n', changelogSection(data)), /must start/);
	});
	it('handles an empty change set deterministically', () => {
		const empty = { ...data, changes: [] };
		assert.equal(changelogSection(empty).trim(), '## [0.2.0] - 2026-12-18');
		assert.ok(releaseNotes(empty).includes('_No categorized changes._'));
	});
});
