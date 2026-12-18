// Version planning: recompute from the last actual release point, serialize,
// batch by highest bump, never regress or loop.
import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { computePlan } from '../../scripts/release/plan.mjs';

const pr = (index, title, extra = {}) => ({ index, title, number: 100 - index,
	mergeCommitSha: `sha${index}`, isRelease: false, version: null, ...extra });
const release = (index, version) => ({ index, title: `chore(release): v${version}`,
	number: 100 - index, mergeCommitSha: `tag${version}`, isRelease: true, version });

describe('computePlan', () => {
	it('batches mixed changes since the initial baseline', () => {
		const plan = computePlan({ version: '0.1.0', baseSha: 'base', prs: [
			pr(0, 'chore: no-op'), pr(1, 'fix: repair a mask'), pr(2, 'feat: add a target'),
			pr(3, 'docs: guide'), pr(4, 'perf: allocate less'),
		] });
		assert.equal(plan.bump, 'minor');
		assert.equal(plan.next, '0.2.0');
		assert.deepEqual(plan.changes.map(p => p.title), ['chore: no-op', 'fix: repair a mask', 'feat: add a target', 'docs: guide', 'perf: allocate less']);
		assert.equal(plan.anchorSha, 'base');
	});
	it('does not publish docs/test/ci/chore/style changes', () => {
		const plan = computePlan({ version: '0.2.0', baseSha: 'base', prs: [
			pr(0, 'docs: x'), pr(1, 'test: x'), pr(2, 'ci: x'), pr(3, 'chore: x'), pr(4, 'style: x'),
		] });
		assert.equal(plan.bump, null);
		assert.equal(plan.next, null);
		assert.equal(plan.changes.length, 5);
	});
	it('recomputes from the last release PR, excluding release PRs', () => {
		const plan = computePlan({ version: '0.2.0', tagVersion: '0.2.0', baseSha: 'base', prs: [
			pr(0, 'fix: after release'), release(1, '0.2.0'), pr(2, 'feat: before release'), release(3, '0.1.0'),
		] });
		assert.equal(plan.next, '0.2.1');
		assert.equal(plan.anchorSha, 'tag0.2.0');
		assert.deepEqual(plan.changes.map(p => p.title), ['fix: after release']);
	});
	it('takes the highest bump of an unmerged release window', () => {
		const plan = computePlan({ version: '0.2.0', tagVersion: '0.2.0', baseSha: 'base', prs: [
			pr(0, 'fix: a'), pr(1, 'feat: b'), pr(2, 'fix!: c'), release(3, '0.2.0'),
		] });
		assert.equal(plan.bump, 'breaking');
		assert.equal(plan.next, '0.3.0');
	});
	it('first stable release reaches exactly 1.0.0 only when requested', () => {
		const prs = [pr(0, 'fix: a'), release(1, '0.9.0')];
		assert.equal(computePlan({ version: '0.9.0', tagVersion: '0.9.0', baseSha: 'base', prs }).next, '0.9.1');
		const stable = computePlan({ version: '0.9.0', tagVersion: '0.9.0', baseSha: 'base', prs, firstStable: true });
		assert.equal(stable.next, '1.0.0');
		assert.equal(stable.firstStable, true);
		assert.equal(computePlan({ version: '1.0.0', tagVersion: '1.0.0', baseSha: 'base', prs: [pr(0, 'fix: a'), release(1, '1.0.0')], firstStable: true }).next, '1.0.1');
	});
	it('first stable release still reaches 1.0.0 with no releasable changes', () => {
		const prs = [pr(0, 'docs: a'), release(1, '0.9.0')];
		assert.equal(computePlan({ version: '0.9.0', tagVersion: '0.9.0', baseSha: 'base', prs }).next, null);
		assert.equal(computePlan({ version: '0.9.0', tagVersion: '0.9.0', baseSha: 'base', prs, firstStable: true }).next, '1.0.0');
	});
	it('rejects a tag that disagrees with package.json', () => {
		assert.throws(() => computePlan({ version: '0.1.0', tagVersion: '0.2.0', baseSha: 'base', prs: [] }), /does not match/);
	});
	it('anchors by SHA when the tagged release is older than the planning window', () => {
		const plan = computePlan({ version: '0.2.0', tagVersion: '0.2.0', baseSha: 'tag0.2.0',
			prs: [pr(0, 'fix: a')] });
		assert.equal(plan.anchorSha, 'tag0.2.0');
		assert.equal(plan.next, '0.2.1');
	});
	it('rejects two different release versions in one window', () => {
		assert.throws(() => computePlan({ version: '0.3.0', tagVersion: '0.3.0', baseSha: 'base',
			prs: [release(0, '0.3.0'), release(1, '0.2.0'), release(2, '0.1.0')] }), /Ambiguous release history/);
	});
	it('ignores unparseable PR titles', () => {
		const plan = computePlan({ version: '0.1.0', baseSha: 'base', prs: [pr(0, 'random title'), pr(1, 'fix: a')] });
		assert.equal(plan.next, '0.1.1');
		assert.deepEqual(plan.changes.map(p => p.title), ['fix: a']);
	});
});
