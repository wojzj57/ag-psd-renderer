// Tiny GitHub REST helper for release automation. Auth comes from the token
// supplied by the caller; never from the ambient `gh` login.
import assert from 'node:assert/strict';

const API = process.env.GITHUB_API_BASE || 'https://api.github.com';

export class GitHub {
	constructor(repo, token) {
		assert.ok(/^[\w.-]+\/[\w.-]+$/.test(repo ?? ''), 'GITHUB_REPOSITORY must be owner/repo');
		assert.ok(token, 'A GitHub token is required');
		this.repo = repo;
		this.token = token;
	}

	async request(method, path, body) {
		const url = path.startsWith('https://') ? path : `${API}/repos/${this.repo}/${path.replace(/^\//, '')}`;
		const response = await fetch(url, {
			method,
			headers: {
				Accept: 'application/vnd.github+json',
				Authorization: `Bearer ${this.token}`,
				'X-GitHub-Api-Version': '2022-11-28',
				'User-Agent': 'ag-psd-renderer-release',
				...body === undefined ? {} : { 'Content-Type': 'application/json' },
			},
			...body === undefined ? {} : { body: JSON.stringify(body) },
		});
		const text = await response.text();
		let data;
		try { data = text ? JSON.parse(text) : null; } catch { data = text; }
		if (!response.ok) {
			const message = typeof data === 'object' && data !== null ? data.message : text;
			throw new Error(`GitHub ${method} ${path} failed (${response.status}): ${message}`);
		}
		return data;
	}

	/** All pages of a list endpoint, up to a hard cap to avoid runaway loops. */
	async paginate(path, { perPage = 100, maxPages = 100 } = {}) {
		const separator = path.includes('?') ? '&' : '?';
		const items = [];
		for (let page = 1; page <= maxPages; page++) {
			const batch = await this.request('GET', `${path}${separator}per_page=${perPage}&page=${page}`);
			assert.ok(Array.isArray(batch), `Expected an array from ${path}`);
			items.push(...batch);
			if (batch.length < perPage) return items;
		}
		throw new Error(`Pagination exceeded ${maxPages} pages for ${path}`);
	}

	async graphql(query, variables) {
		const response = await fetch(process.env.GITHUB_GRAPHQL_URL ?? `${API}/graphql`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${this.token}`,
				'Content-Type': 'application/json',
				'User-Agent': 'ag-psd-renderer-release',
			},
			body: JSON.stringify({ query, variables }),
		});
		const data = await response.json();
		if (!response.ok || data.errors?.length) {
			throw new Error(`GitHub GraphQL failed (${response.status}): ${JSON.stringify(data.errors ?? data)}`);
		}
		return data.data;
	}
}
