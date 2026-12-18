// Positive/negative cases for title parsing, bump rules and version math.
import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import {
	bumpOf, compareSemver, highestBump, isSemver, nextVersion, parseTitle,
	releaseTag, releaseTitle, prTitleFromSubject, releaseVersionOfTitle,
} from '../../scripts/release/conventional.mjs';

const valid = [
	['feat: add an adapter', 'feat', '', false, 'add an adapter'],
	['fix(core): reject empty crop', 'fix', 'core', false, 'reject empty crop'],
	['feat(wasm/lite)!: change engine ABI', 'feat', 'wasm/lite', true, 'change engine ABI'],
	['chore(release): v0.1.0', 'chore', 'release', false, 'v0.1.0'],
	['docs: update guide', 'docs', '', false, 'update guide'],
	['perf: skip a copy', 'perf', '', false, 'skip a copy'],
];

describe('Conventional Commits titles', () => {
	for (const [title, type, scope, breaking, description] of valid) {
		it(`accepts ${title}`, () => assert.deepEqual(parseTitle(title), { title, type, scope, breaking, description }));
	}
	for (const title of [
		'add a feature', 'Feat: capital type', 'feat:no space', 'feat:  double space',
		'feat(): empty scope', 'feat(a b): spaced scope', 'feat! missing colon',
		'feat: ', ' feat: leading space', 'feat!: trailing space ', 'feat(a)!x: bad',
	]) {
		it(`rejects ${JSON.stringify(title)}`, () => assert.equal(parseTitle(title), null));
	}
	it('rejects non-strings', () => assert.equal(parseTitle(undefined), null));
});

describe('bump rules', () => {
	it('maps types to bumps', () => {
		assert.equal(bumpOf(parseTitle('feat: x')), 'minor');
		for (const type of ['fix', 'perf', 'refactor', 'revert']) assert.equal(bumpOf(parseTitle(`${type}: x`)), 'patch');
		for (const type of ['docs', 'test', 'ci', 'chore', 'style']) assert.equal(bumpOf(parseTitle(`${type}: x`)), null);
	});
	it('breaking beats the type', () => assert.equal(bumpOf(parseTitle('fix!: x')), 'breaking'));
	it('highestBump ranks breaking > minor > patch > none', () => {
		assert.equal(highestBump([]), null);
		assert.equal(highestBump([null, 'patch', 'minor', 'patch']), 'minor');
		assert.equal(highestBump(['minor', 'breaking']), 'breaking');
		assert.equal(highestBump([null, null]), null);
	});
	it('0.x breaking bumps minor, 1.x breaking bumps major', () => {
		assert.equal(nextVersion('0.1.0', 'breaking'), '0.2.0');
		assert.equal(nextVersion('0.9.9', 'breaking'), '0.10.0');
		assert.equal(nextVersion('1.2.3', 'breaking'), '2.0.0');
		assert.equal(nextVersion('1.0.0', 'minor'), '1.1.0');
		assert.equal(nextVersion('0.1.0', 'minor'), '0.2.0');
		assert.equal(nextVersion('0.1.2', 'patch'), '0.1.3');
		assert.equal(nextVersion('0.1.0', null), null);
	});
	it('orders semver numerically', () => {
		assert.ok(compareSemver('0.10.0', '0.9.9') > 0);
		assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
	});
	it('validates semver and formats tags', () => {
		for (const v of ['0.1.0', '1.0.0', '10.20.30']) assert.ok(isSemver(v));
		for (const v of ['v0.1.0', '0.1', '01.0.0', '0.1.0-beta', '', null]) assert.ok(!isSemver(v));
		assert.equal(releaseTag('1.2.3'), 'v1.2.3');
		assert.equal(releaseTitle('1.2.3'), 'chore(release): v1.2.3');
	});
});

describe('PR-title and squash-subject parsing', () => {
	it('normalizes the squash-merge PR_TITLE suffix', () => {
		assert.equal(prTitleFromSubject('feat: add an adapter (#7)', 7), 'feat: add an adapter');
		assert.equal(prTitleFromSubject('fix(core)!: reject empty crop (#12)', 12), 'fix(core)!: reject empty crop');
		assert.equal(prTitleFromSubject('docs: guide (#3)', 3), 'docs: guide');
		assert.equal(prTitleFromSubject('chore(release): v0.2.0 (#17)', 17), 'chore(release): v0.2.0');
	});
	it('accepts an exact conventional PR title without a suffix', () => {
		assert.equal(prTitleFromSubject('feat: add an adapter', 7), 'feat: add an adapter');
		assert.equal(prTitleFromSubject('chore(release): v0.2.0', 17), 'chore(release): v0.2.0');
	});
	it('rejects ambiguous squash subjects', () => {
		assert.equal(prTitleFromSubject('feat: add an adapter (#99)', 7), null);
		assert.equal(prTitleFromSubject('feat: add an adapter (#7) extra', 7), null);
		assert.equal(prTitleFromSubject('feat: add an adapter (#07)', 7), null);
		assert.equal(prTitleFromSubject('random squash subject (#7)', 7), null);
		assert.equal(prTitleFromSubject('random squash subject', 7), null);
	});
	it('recognizes only the exact release title form', () => {
		assert.equal(releaseVersionOfTitle('chore(release): v0.1.0'), '0.1.0');
		assert.equal(releaseVersionOfTitle('chore(release): v1.10.2'), '1.10.2');
		for (const title of ['chore(release): v0.1', 'chore(release): V0.1.0', 'chore(release): v01.0.0',
			'chore(release): v0.1.0 extra', 'chore: v0.1.0', 'fix(release): v0.1.0']) {
			assert.equal(releaseVersionOfTitle(title), null, title);
		}
	});
});
