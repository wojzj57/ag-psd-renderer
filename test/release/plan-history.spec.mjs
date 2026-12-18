// History-driven release planning: the window is the linear first-parent main
// history between the fixed base SHA and the last real version tag (or the
// 0.1.0 genesis boundary). Search results, update times and development-branch
// commit bodies are never trusted.
import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { traceHistory } from '../../scripts/release/history.mjs';
import { loadState } from '../../scripts/release/plan.mjs';
import { fakeGitHub } from './plan-github.fixture.mjs';

const GENESIS_SHA = 'd3c12b4e9908edde05269ad74670b0ff78f2e055';

/** Commit + associated PR, in newest-first (history) order. */
const commit = (oid, message, pr = null) => ({ oid, message, associatedPullRequests: pr ? { nodes: [pr] } : { nodes: [] } });
const pr = (number, title, extra = {}) => ({ number, title, mergeCommit: { oid: `merge${number}` },
	baseRefName: 'main', headRefName: 'topic', headRepositoryOwner: { login: 'wojzj57' },
	url: `https://github.com/wojzj57/ag-psd-renderer/pull/${number}`, ...extra });

/** Build a GitHub-shaped fake from a declarative main history. */
function scenario({ commits, tags = [], pages = 2, first = 2, extraRest = {}, extraGraphql = {} }) {
	const tagObjects = tags.map(([version, sha, extra = {}]) => ({ name: `v${version}`, commit: { sha }, ...extra }));
	const byNumber = new Map();
	for (const c of commits) {
		for (const p of c.associatedPullRequests.nodes) byNumber.set(p.number, p);
	}
	const github = fakeGitHub({ tags: tagObjects, commits, first, pages, byNumber, extraRest, extraGraphql });
	return { github, calls: github.calls };
}

describe('traceHistory', () => {
	it('walks main first-parent history newest-first and stops after the anchor', () => {
		const nodes = [
			commit('c3', 'fix: c', pr(3, 'fix: c')),
			commit('c2', 'feat: b (#2)', pr(2, 'feat: b')),
			commit('tagsha', 'chore(release): v0.2.0 (#10)', pr(10, 'chore(release): v0.2.0', { mergeCommit: { oid: 'tagsha' }, headRefName: 'automation/release' })),
			commit('before', 'fix: old', pr(1, 'fix: old')),
		];
		const result = traceHistory({ commits: nodes, anchorSha: 'tagsha', baseSha: 'c3' });
		assert.deepEqual(result.commits.map(c => c.oid), ['c3', 'c2', 'tagsha', 'before']);
		assert.deepEqual(result.window.map(c => c.oid), ['c3', 'c2']);
		assert.equal(scenario({ commits: nodes, first: 2 }).github.repo, 'wojzj57/ag-psd-renderer');
	});
});

describe('loadState history tracing', () => {
	it('uses the fixed base SHA and the real tag SHA, not a search query', async () => {
		const nodes = [
			commit('base', 'fix: after tag (#9)', pr(9, 'fix: after tag', { mergeCommit: { oid: 'base' } })),
			commit('tagsha', 'chore(release): v0.1.0 (#1)', pr(1, 'chore(release): v0.1.0', { mergeCommit: { oid: 'tagsha' }, headRefName: 'automation/release' })),
		];
		const { github, calls } = scenario({ commits: nodes, tags: [['0.1.0', 'tagsha']] });
		const state = await loadState({ github, version: '0.1.0', baseSha: 'base' });
		assert.equal(state.tagVersion, '0.1.0');
		assert.equal(state.tagCommitSha, 'tagsha');
		assert.equal(state.plan.anchorSha, 'tagsha');
		assert.deepEqual(state.plan.changes.map(p => p.title), ['fix: after tag']);
		assert.equal(state.plan.next, '0.1.1');
		assert.ok(!calls.graphql.some(c => c.query.includes('search(')), 'must not use the search API');
		assert.ok(calls.graphql.every(c => c.query.includes('history(')), 'must use commit history paging');
		assert.ok(calls.graphql.every(c => c.variables.oid === 'base'), 'history is anchored to the fixed base SHA');
	});

	it('pages through the whole window with cursors', async () => {
		const nodes = [];
		for (let i = 0; i < 6; i++) {
			nodes.push(commit(`c${i}`, `${i === 0 ? 'feat: first' : `docs: ${i}`} (#${i})`,
				pr(i, i === 0 ? 'feat: first' : `docs: ${i}`, { mergeCommit: { oid: `c${i}` } })));
		}
		nodes.push(commit(GENESIS_SHA, 'docs: initial', null));
		const { github, calls } = scenario({ commits: nodes, first: 2 });
		const state = await loadState({ github, version: '0.1.0', baseSha: 'c0' });
		assert.ok(calls.graphql.length >= 3, `expected cursor paging, got ${calls.graphql.length} calls`);
		assert.ok(calls.graphql.slice(1).every(c => typeof c.variables.after === 'string'));
		assert.deepEqual(state.plan.changes.map(p => p.number), [0, 1, 2, 3, 4, 5]);
		assert.equal(state.plan.next, '0.2.0');
	});

	it('stops paging as soon as the anchor SHA is reached', async () => {
		const nodes = [];
		for (let i = 0; i < 10; i++) {
			nodes.push(commit(`c${i}`, `docs: ${i} (#${i})`, pr(i, `docs: ${i}`, { mergeCommit: { oid: `c${i}` } })));
		}
		nodes.push(commit('tagsha', 'chore(release): v0.1.0 (#10)',
			pr(10, 'chore(release): v0.1.0', { mergeCommit: { oid: 'tagsha' }, headRefName: 'automation/release' })));
		for (let i = 11; i < 30; i++) {
			nodes.push(commit(`c${i}`, `docs: ${i} (#${i})`, pr(i, `docs: ${i}`, { mergeCommit: { oid: `c${i}` } })));
		}
		const { github, calls } = scenario({ commits: nodes, tags: [['0.1.0', 'tagsha']], first: 2 });
		const state = await loadState({ github, version: '0.1.0', baseSha: 'c0' });
		assert.equal(state.plan.anchorSha, 'tagsha');
		assert.deepEqual(state.plan.changes.map(p => p.number), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
		// 10 window commits + the anchor in 6 pages; older history is never fetched.
		assert.equal(calls.graphql.length, 6);
		assert.ok(calls.graphql.every(c => c.variables.after !== 'c22'));
	});

	it('treats the initial main commit as the 0.1.0 boundary when no tag exists', async () => {
		const nodes = [
			commit('base', 'fix: after genesis (#5)', pr(5, 'fix: after genesis', { mergeCommit: { oid: 'base' } })),
			commit(GENESIS_SHA, 'docs: initial', null),
			commit('older', 'feat: before genesis', null),
		];
		const { github } = scenario({ commits: nodes, tags: [], first: 2 });
		const state = await loadState({ github, version: '0.1.0', baseSha: 'base' });
		assert.equal(state.tagVersion, null);
		assert.equal(state.plan.anchorSha, GENESIS_SHA);
		assert.deepEqual(state.plan.changes.map(p => p.number), [5]);
		assert.equal(state.plan.next, '0.1.1');
	});

	it('excludes ci/chore-only merges from triggering a release', async () => {
		const nodes = [
			commit('base', 'ci: tune workflow (#9)', pr(9, 'ci: tune workflow', { mergeCommit: { oid: 'base' } })),
			commit('other', 'chore: tidy (#8)', pr(8, 'chore: tidy', { mergeCommit: { oid: 'other' } })),
			commit(GENESIS_SHA, 'docs: initial', null),
		];
		const { github } = scenario({ commits: nodes, tags: [] });
		const state = await loadState({ github, version: '0.1.0', baseSha: 'base' });
		assert.equal(state.plan.bump, null);
		assert.equal(state.plan.next, null);
		assert.equal(state.plan.changes.length, 2);
	});

	it('ignores old-PR updates, comment edits and out-of-window commits', async () => {
		const nodes = [
			commit('base', 'fix: new (#10)', pr(10, 'fix: new', { mergeCommit: { oid: 'base' } })),
			commit('tagsha', 'chore(release): v0.2.0 (#2)', pr(2, 'chore(release): v0.2.0', { mergeCommit: { oid: 'tagsha' }, headRefName: 'automation/release' })),
		];
		const { github, calls } = scenario({ commits: nodes, tags: [['0.2.0', 'tagsha']] });
		const state = await loadState({ github, version: '0.2.0', baseSha: 'base' });
		assert.deepEqual(state.plan.changes.map(p => p.number), [10]);
		assert.equal(state.plan.next, '0.2.1');
		assert.ok(calls.graphql.every(c => !c.query.includes('sort:updated')));
		assert.deepEqual(state.prs.filter(p => p.number === 3), []);
	});

	it('anchors consecutive versions at each real tag SHA', async () => {
		const nodes = [
			commit('base', 'fix: third (#30)', pr(30, 'fix: third', { mergeCommit: { oid: 'base' } })),
			commit('tag020', 'chore(release): v0.2.0 (#20)', pr(20, 'chore(release): v0.2.0', { mergeCommit: { oid: 'tag020' }, headRefName: 'automation/release' })),
			commit('feat2', 'feat: second (#19)', pr(19, 'feat: second', { mergeCommit: { oid: 'feat2' } })),
			commit('tag010', 'chore(release): v0.1.0 (#10)', pr(10, 'chore(release): v0.1.0', { mergeCommit: { oid: 'tag010' }, headRefName: 'automation/release' })),
			commit('feat1', 'feat: first (#9)', pr(9, 'feat: first', { mergeCommit: { oid: 'feat1' } })),
		];
		const tags = [['0.1.0', 'tag010'], ['0.2.0', 'tag020']];

		const first = scenario({ commits: nodes, tags: [['0.1.0', 'tag010']] });
		const s1 = await loadState({ github: first.github, version: '0.1.0', baseSha: 'feat2' });
		assert.equal(s1.plan.next, '0.2.0');
		assert.equal(s1.plan.anchorSha, 'tag010');
		assert.deepEqual(s1.plan.changes.map(p => p.number), [19]);

		const second = scenario({ commits: nodes, tags });
		const s2 = await loadState({ github: second.github, version: '0.2.0', baseSha: 'base' });
		assert.equal(s2.tagCommitSha, 'tag020');
		assert.equal(s2.plan.anchorSha, 'tag020');
		assert.equal(s2.plan.next, '0.2.1');
		assert.deepEqual(s2.plan.changes.map(p => p.number), [30]);
	});

	it('rejects a forged release commit that only mimics the release message', async () => {
		const nodes = [
			commit('base', 'chore(release): v0.9.0 (#99)\n\nchore(release): v0.9.0',
				pr(99, 'fix: ordinary', { mergeCommit: { oid: 'base' } })),
			commit(GENESIS_SHA, 'docs: initial', null),
		];
		const { github } = scenario({ commits: nodes, tags: [] });
		await assert.rejects(() => loadState({ github, version: '0.1.0', baseSha: 'base' }),
			/release commit|did not come from|ambiguous|not a Conventional Commit/);
	});

	it('does not mistake a development-branch commit body for a release', async () => {
		const nodes = [
			commit('base', 'feat: real (#8)', pr(8, 'feat: real', { mergeCommit: { oid: 'base' } })),
			commit(GENESIS_SHA, 'docs: initial', null),
		];
		const { github, calls } = scenario({ commits: nodes, tags: [],
			extraRest: { 'pulls/8/commits': [{ commit: { message: 'chore(release): v0.5.0' } }] } });
		const state = await loadState({ github, version: '0.1.0', baseSha: 'base' });
		assert.equal(state.plan.next, '0.2.0');
		assert.deepEqual(state.plan.changes.map(p => p.number), [8]);
		assert.ok(!calls.rest.some(c => /commits/.test(c.path)), 'must not inspect PR commit bodies');
	});

	it('requires the associated PR merge SHA to equal the main commit SHA', async () => {
		const nodes = [
			commit('base', 'fix: real (#8)', pr(8, 'fix: real', { mergeCommit: { oid: 'some-other-sha' } })),
			commit(GENESIS_SHA, 'docs: initial', null),
		];
		const { github } = scenario({ commits: nodes, tags: [] });
		await assert.rejects(() => loadState({ github, version: '0.1.0', baseSha: 'base' }),
			/merge SHA .* does not match main commit base/);
	});

	it('resolves squash-PR_TITLE by stripping the trailing (#N)', async () => {
		const nodes = [
			commit('base', 'feat: add an adapter (#7)', pr(7, 'feat: add an adapter', { mergeCommit: { oid: 'base' } })),
			commit(GENESIS_SHA, 'docs: initial', null),
		];
		const { github } = scenario({ commits: nodes, tags: [] });
		const state = await loadState({ github, version: '0.1.0', baseSha: 'base' });
		assert.equal(state.plan.next, '0.2.0');
		assert.deepEqual(state.plan.changes.map(p => p.title), ['feat: add an adapter']);
	});

	it('uses the merge-time PR title when the commit subject differs', async () => {
		const nodes = [
			commit('base', 'fix: merge-time title (#7)', pr(7, 'fix: later edited title', { mergeCommit: { oid: 'base' } })),
			commit(GENESIS_SHA, 'docs: initial', null),
		];
		const { github } = scenario({ commits: nodes, tags: [] });
		const state = await loadState({ github, version: '0.1.0', baseSha: 'base' });
		assert.equal(state.plan.next, '0.1.1');
		assert.deepEqual(state.plan.changes.map(p => p.title), ['fix: merge-time title']);
	});

	it('refuses an ambiguous squash subject with an unexpected PR number', async () => {
		const nodes = [
			commit('base', 'feat: add an adapter (#99)', pr(7, 'feat: add an adapter', { mergeCommit: { oid: 'base' } })),
			commit(GENESIS_SHA, 'docs: initial', null),
		];
		const { github } = scenario({ commits: nodes, tags: [] });
		await assert.rejects(() => loadState({ github, version: '0.1.0', baseSha: 'base' }),
			/PR #7 is ambiguous/);
	});

	it('safely pauses when a release PR is merged but its tag is not created yet', async () => {
		const nodes = [
			commit('base', 'chore(release): v0.2.0 (#20)', pr(20, 'chore(release): v0.2.0', { mergeCommit: { oid: 'base' }, headRefName: 'automation/release' })),
			commit('tag010', 'chore(release): v0.1.0 (#10)', pr(10, 'chore(release): v0.1.0', { mergeCommit: { oid: 'tag010' }, headRefName: 'automation/release' })),
		];
		const { github } = scenario({ commits: nodes, tags: [['0.1.0', 'tag010']] });
		const state = await loadState({ github, version: '0.2.0', baseSha: 'base' });
		assert.equal(state.plan.next, null);
		assert.equal(state.plan.bump, null);
		assert.equal(state.plan.pendingTag, 'v0.2.0');
		assert.equal(state.plan.paused, true);
		assert.deepEqual(state.plan.changes, []);
	});

	it('resumes normally once the tag exists at the release merge SHA', async () => {
		const nodes = [
			commit('base', 'chore(release): v0.2.0 (#20)', pr(20, 'chore(release): v0.2.0', { mergeCommit: { oid: 'base' }, headRefName: 'automation/release' })),
			commit('tag010', 'chore(release): v0.1.0 (#10)', pr(10, 'chore(release): v0.1.0', { mergeCommit: { oid: 'tag010' }, headRefName: 'automation/release' })),
		];
		const { github } = scenario({ commits: nodes, tags: [['0.1.0', 'tag010'], ['0.2.0', 'base']] });
		const state = await loadState({ github, version: '0.2.0', baseSha: 'base' });
		assert.equal(state.plan.paused, false);
		assert.equal(state.plan.anchorSha, 'base');
		assert.equal(state.plan.next, null);
	});

	it('rejects a tag that is not a release merge commit on main', async () => {
		const nodes = [
			commit('base', 'fix: real (#8)', pr(8, 'fix: real', { mergeCommit: { oid: 'base' } })),
			commit('tagsha', 'feat: ordinary (#7)', pr(7, 'feat: ordinary', { mergeCommit: { oid: 'tagsha' } })),
		];
		const { github } = scenario({ commits: nodes, tags: [['0.2.0', 'tagsha']] });
		await assert.rejects(() => loadState({ github, version: '0.2.0', baseSha: 'base' }),
			/is not a release merge|tag v0\.2\.0/);
	});

	it('rejects a tag SHA that is not on main history', async () => {
		const nodes = [
			commit('base', 'fix: real (#8)', pr(8, 'fix: real', { mergeCommit: { oid: 'base' } })),
			commit(GENESIS_SHA, 'docs: initial', null),
		];
		const { github } = scenario({ commits: nodes, tags: [['0.1.0', 'off-main-sha']] });
		await assert.rejects(() => loadState({ github, version: '0.1.0', baseSha: 'base' }),
			/anchor off-main-sha was not reached/);
	});

	it('firstStable=true produces 1.0.0 even with no unreleased changes', async () => {
		const nodes = [
			commit('base', 'chore(release): v0.9.0 (#30)', pr(30, 'chore(release): v0.9.0', { mergeCommit: { oid: 'base' }, headRefName: 'automation/release' })),
			commit('older', 'feat: old (#29)', pr(29, 'feat: old', { mergeCommit: { oid: 'older' } })),
		];
		const { github } = scenario({ commits: nodes, tags: [['0.9.0', 'base']] });
		const idle = await loadState({ github, version: '0.9.0', baseSha: 'base' });
		assert.equal(idle.plan.next, null);
		const stable = await loadState({ github, version: '0.9.0', baseSha: 'base', firstStable: true });
		assert.equal(stable.plan.bump, 'breaking');
		assert.equal(stable.plan.next, '1.0.0');
		assert.equal(stable.plan.firstStable, true);
		assert.deepEqual(stable.plan.changes, []);
	});

	it('does not generate 1.0.0 without firstStable', async () => {
		const nodes = [
			commit('base', 'feat!: change ABI (#8)', pr(8, 'feat!: change ABI', { mergeCommit: { oid: 'base' } })),
			commit(GENESIS_SHA, 'docs: initial', null),
		];
		const { github } = scenario({ commits: nodes, tags: [] });
		const state = await loadState({ github, version: '0.9.0', baseSha: 'base' });
		assert.equal(state.plan.next, '0.10.0');
	});

	it('never self-triggers: a tagged release window with subsequent release merge is paused', async () => {
		const nodes = [
			commit('base', 'chore(release): v0.3.0 (#30)', pr(30, 'chore(release): v0.3.0', { mergeCommit: { oid: 'base' }, headRefName: 'automation/release' })),
			commit('tag020', 'chore(release): v0.2.0 (#20)', pr(20, 'chore(release): v0.2.0', { mergeCommit: { oid: 'tag020' }, headRefName: 'automation/release' })),
		];
		const { github } = scenario({ commits: nodes, tags: [['0.2.0', 'tag020']] });
		const state = await loadState({ github, version: '0.3.0', baseSha: 'base' });
		assert.equal(state.plan.paused, true);
		assert.equal(state.plan.next, null);
		assert.equal(state.plan.pendingTag, 'v0.3.0');
	});
});

describe('0.1.0 bootstrap boundary and tag transition', () => {
	// PR #1's squash merge is the initialization point of the 0.1.0 line. It is
	// a `chore:` merge, not a `chore(release)` merge, and v0.1.0 may be added
	// later as a lightweight tag on any historical main commit.
	const bootstrap = [
		commit('base', 'fix: after bootstrap (#7)', pr(7, 'fix: after bootstrap', { mergeCommit: { oid: 'base' } })),
		commit(GENESIS_SHA, 'chore: prepare npm package metadata and install docs (#1)',
			pr(1, 'chore: prepare npm package metadata and install docs', { mergeCommit: { oid: GENESIS_SHA } })),
		commit('older', 'feat: before bootstrap', null),
	];

	it('uses the PR #1 bootstrap merge as the 0.1.0 boundary without a tag', async () => {
		const { github } = scenario({ commits: bootstrap });
		const state = await loadState({ github, version: '0.1.0', baseSha: 'base' });
		assert.equal(state.tagVersion, null);
		assert.equal(state.plan.anchorSha, GENESIS_SHA);
		assert.deepEqual(state.plan.changes.map(p => p.number), [7]);
		assert.equal(state.plan.next, '0.1.1');
	});

	it('accepts a later v0.1.0 tag on the chore: bootstrap merge', async () => {
		const { github } = scenario({ commits: bootstrap, tags: [['0.1.0', GENESIS_SHA]] });
		const state = await loadState({ github, version: '0.1.0', baseSha: 'base' });
		assert.equal(state.tagVersion, '0.1.0');
		assert.equal(state.plan.anchorSha, GENESIS_SHA);
		assert.equal(state.plan.next, '0.1.1');
	});

	it('accepts a later v0.1.0 tag on any historical main commit', async () => {
		const { github } = scenario({ commits: bootstrap, tags: [['0.1.0', 'older']] });
		const state = await loadState({ github, version: '0.1.0', baseSha: 'base' });
		assert.equal(state.plan.anchorSha, 'older');
		assert.deepEqual(state.plan.changes.map(p => p.number), [7, 1]);
	});

	it('pauses on a merged 0.1.1 release PR before its tag exists, without throwing', async () => {
		const nodes = [
			commit('base', 'chore(release): v0.1.1 (#8)',
				pr(8, 'chore(release): v0.1.1', { mergeCommit: { oid: 'base' }, headRefName: 'automation/release' })),
			...bootstrap.slice(1),
		];
		const { github } = scenario({ commits: nodes, tags: [] });
		const state = await loadState({ github, version: '0.1.1', baseSha: 'base' });
		assert.equal(state.plan.paused, true);
		assert.equal(state.plan.pendingTag, 'v0.1.1');
		assert.equal(state.plan.next, null);
		assert.deepEqual(state.plan.changes, []);

		const tagged = scenario({ commits: nodes, tags: [['0.1.1', 'base']] });
		const resumed = await loadState({ github: tagged.github, version: '0.1.1', baseSha: 'base' });
		assert.equal(resumed.plan.paused, false);
		assert.equal(resumed.plan.anchorSha, 'base');
	});

	it('rejects an anchor SHA that cannot be reached by paging', async () => {
		const { github, calls } = scenario({ commits: bootstrap, first: 1 });
		// Force a bounded history so the anchor is never reached.
		const original = github.graphql;
		github.graphql = async (query, variables) => {
			calls.graphql.push({ query, variables });
			if (calls.graphql.length > 1) {
				return { repository: { object: { history: {
					pageInfo: { hasNextPage: false, endCursor: null }, nodes: [],
				} } } };
			}
			return original(query, variables);
		};
		await assert.rejects(() => loadState({ github, version: '0.1.0', baseSha: 'base' }),
			/anchor .* was not reached/);
	});

	it('rejects an unknown associated PR instead of silently dropping it', async () => {
		const nodes = [
			commit('base', 'fix: real (#7)', pr(7, 'fix: real', { mergeCommit: { oid: 'base' }, baseRefName: 'dev' })),
			commit(GENESIS_SHA, 'docs: initial', null),
		];
		const { github } = scenario({ commits: nodes, tags: [] });
		await assert.rejects(() => loadState({ github, version: '0.1.0', baseSha: 'base' }),
			/was not merged into main/);
	});
});

describe('unassociated window commits', () => {
	it('fails loudly with a rerun instruction when GitHub has not associated the merged PR yet', async () => {
		const nodes = [
			commit('base', 'feat: just merged (#9)', null),
			commit(GENESIS_SHA, 'chore: prepare npm package metadata and install docs (#1)',
				pr(1, 'chore: prepare npm package metadata and install docs', { mergeCommit: { oid: GENESIS_SHA } })),
		];
		const { github } = scenario({ commits: nodes, tags: [] });
		await assert.rejects(() => loadState({ github, version: '0.1.0', baseSha: 'base' }),
			/no associated pull request.*re-run the release workflow/i);
	});

	it('excludes the baseline commit itself from the window', async () => {
		const nodes = [
			commit('base', 'fix: real (#9)', pr(9, 'fix: real', { mergeCommit: { oid: 'base' } })),
			commit(GENESIS_SHA, 'chore: prepare npm package metadata and install docs (#1)', null),
		];
		const { github } = scenario({ commits: nodes, tags: [] });
		const state = await loadState({ github, version: '0.1.0', baseSha: 'base' });
		assert.deepEqual(state.plan.changes.map(p => p.number), [9]);
		assert.equal(state.plan.anchorSha, GENESIS_SHA);
	});

	it('retries the association lookup before failing', async () => {
		const nodes = [
			commit('base', 'fix: real (#9)', pr(9, 'fix: real', { mergeCommit: { oid: 'base' } })),
			commit(GENESIS_SHA, 'docs: initial', null),
		];
		const { github, calls } = scenario({ commits: nodes, tags: [] });
		const original = github.graphql;
		github.graphql = async (query, variables) => {
			const data = await original(query, variables);
			// The first push-event read has not yet associated the merged PR.
			if (calls.graphql.length === 1) {
				const first = data.repository.object.history.nodes[0];
				return { repository: { object: { ...data.repository.object,
					history: { ...data.repository.object.history,
						nodes: [{ ...first, associatedPullRequests: { nodes: [] } },
							...data.repository.object.history.nodes.slice(1)] } } } };
			}
			return data;
		};
		const state = await loadState({ github, version: '0.1.0', baseSha: 'base' });
		assert.deepEqual(state.plan.changes.map(p => p.number), [9]);
		assert.equal(calls.graphql.length, 2);
	});
});

describe('release PR suffix parsing', () => {
	it('parses chore(release): v0.2.0 (#17) as a release, not a change', async () => {
		const nodes = [
			commit('base', 'chore(release): v0.2.0 (#17)',
				pr(17, 'chore(release): v0.2.0', { mergeCommit: { oid: 'base' }, headRefName: 'automation/release' })),
			commit(GENESIS_SHA, 'chore: prepare npm package metadata and install docs (#1)',
				pr(1, 'chore: prepare npm package metadata and install docs', { mergeCommit: { oid: GENESIS_SHA } })),
		];
		const { github } = scenario({ commits: nodes, tags: [] });
		const state = await loadState({ github, version: '0.2.0', baseSha: 'base' });
		assert.equal(state.plan.paused, true);
		assert.equal(state.plan.pendingTag, 'v0.2.0');
		assert.deepEqual(state.plan.changes, []);
	});
});
