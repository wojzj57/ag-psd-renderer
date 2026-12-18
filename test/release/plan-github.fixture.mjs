// In-memory GitHub API double for release-planning behavior tests. It speaks
// the same REST/GraphQL shapes as github.mjs, including cursor paging.
const HISTORY_QUERY = 'history(';

export function fakeGitHub({ tags = [], commits = [], first = 2, pages = 100,
	byNumber = new Map(), extraGraphql = {}, extraRest = {}, graphql: graphqlOverride,
} = {}) {
	const calls = { rest: [], graphql: [] };
	const nodes = commits.length ? commits : [...byNumber.values()].map(p => ({
		oid: p.mergeCommit?.oid, message: `${p.title} (#${p.number})`, associatedPullRequests: { nodes: [p] },
	}));

	const graphql = async (query, variables) => {
		calls.graphql.push({ query, variables });
		if (extraGraphql[query]) return extraGraphql[query](variables);
		if (!query.includes(HISTORY_QUERY)) throw new Error(`Unexpected GraphQL query: ${query.slice(0, 120)}`);
		const fromBase = nodes.findIndex(c => c.oid === variables.oid);
		if (fromBase === -1) throw new Error(`Unknown base SHA ${variables.oid}`);
		const start = fromBase + (variables.after ? Number(variables.after.slice(1)) : 0);
		const end = Math.min(start + first, nodes.length);
		const batch = nodes.slice(start, end);
		const hasNextPage = end < nodes.length;
		return { repository: { object: { oid: variables.oid, history: {
			pageInfo: { hasNextPage, endCursor: `c${end}` },
			nodes: batch,
		} } } };
	};

	const request = async (method, path) => {
		calls.rest.push({ method, path });
		const clean = path.replace(/\?.*$/, '');
		if (clean === 'tags') return tags.slice(0, pages * 100);
		const match = /^pulls\/(\d+)$/.exec(clean);
		if (match) {
			const p = byNumber.get(Number(match[1]));
			if (!p) throw new Error(`Unknown PR ${match[1]}`);
			return { ...p, merged: true, state: 'closed' };
		}
		if (Object.hasOwn(extraRest, clean)) return extraRest[clean];
		throw new Error(`Unexpected REST request: ${method} ${path}`);
	};

	return {
		repo: 'wojzj57/ag-psd-renderer',
		calls,
		graphql: graphqlOverride ?? graphql,
		request,
		paginate: async path => request('GET', path),
	};
}
