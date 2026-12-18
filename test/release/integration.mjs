#!/usr/bin/env node
// Local integration checks for the trusted execution boundary and workflow
// shape. These never call GitHub or npm: they assert structural invariants.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseTitle, releaseTitle } from '../../scripts/release/conventional.mjs';
import { changelogSection, prependChangelog } from '../../scripts/release/changelog-lib.mjs';

const root = new URL('../..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const read = p => readFile(join(root, p), 'utf8');
let checks = 0;
const check = async (name, fn) => { await fn(); checks++; console.log('  ok', name); };

const ci = await read('.github/workflows/ci.yml');
const releasePr = await read('.github/workflows/release-pr.yml');
const publish = await read('.github/workflows/publish.yml');
const validate = await read('scripts/release/validate-pr.mjs');
const prepare = await read('scripts/release/prepare-release.mjs');
const publishScript = await read('scripts/release/publish.mjs');
const contributing = await read('CONTRIBUTING.md');
const prTemplate = await read('.github/PULL_REQUEST_TEMPLATE.md');
const changelog = await read('CHANGELOG.md');

check('CI triggers on the required PR event types', () => {
	for (const type of ['opened', 'synchronize', 'reopened', 'edited']) assert.ok(ci.includes(type));
	assert.ok(ci.includes('cancel-in-progress: true'));
	assert.ok(ci.includes('ubuntu-latest') && ci.includes('windows-latest'));
	assert.ok(/node: \[22, 24\]/.test(ci));
	for (const step of ['npm ci', 'npm test', 'npm run build', 'npm run test:package', 'npm run test:release']) {
		assert.ok(ci.includes(step), `missing ${step}`);
	}
});

check('CI aggregate check rejects abnormal upstream results', () => {
	for (const result of ['failure', 'cancelled', 'skipped', 'timed_out', 'action_required', 'startup_failure', 'stale']) {
		assert.ok(ci.includes(result), `missing ${result}`);
	}
	assert.ok(ci.includes('name: CI / Required') && ci.includes('if: always()'));
});

check('PR validation never interpolates user-controlled strings into shell', () => {
	assert.ok(validate.includes('env.PR_TITLE') || validate.includes('PR_TITLE'));
	assert.ok(validate.includes('pr.title'));
	// The title may appear as a workflow expression, but only inside an env var.
	const titleExpressions = ci.match(/\$\{\{[^}]*pull_request\.title[^}]*\}\}/g) ?? [];
	for (const expression of titleExpressions) {
		const line = ci.split('\n').find(l => l.includes(expression));
		assert.ok(/^\s*PR_TITLE:/.test(line ?? ''), `PR title used outside an env var: ${line}`);
	}
	assert.ok(ci.includes('persist-credentials: false'));
	assert.ok(/permissions:\s*\n\s*contents: read/.test(ci));
});

check('Release PR is the only auto-merge path', () => {
	assert.ok(prepare.includes("RELEASE_BRANCH = 'automation/release'"));
	assert.ok(prepare.includes('/auto-merge') && prepare.includes('AUTOMERGE_RELEASE'));
	assert.ok(releasePr.includes('environment: release') && releasePr.includes('RELEASE_PAT'));
	assert.ok(!cd_modifies_main(ci));
});
function cd_modifies_main(text) { return /git push[^\n]*main/.test(text); }

check('Publishing is isolated, serial and OIDC-only', () => {
	assert.ok(publish.includes('environment: npm'));
	assert.ok(publish.includes('id-token: write'));
	assert.ok(publish.includes('cancel-in-progress: false'));
	assert.ok(!publish.includes('NPM_TOKEN'));
	assert.ok(publishScript.includes("'--provenance'"));
	assert.ok(publish.includes("github.event.head_commit.message, 'chore(release): v'"));
	assert.ok(publish.includes('test:package -- --tgz'));
});

check('Version files are guarded for ordinary PRs', () => {
	assert.ok(validate.includes('Ordinary PRs must not change'));
	assert.ok(validate.includes("packages?.['']?.version"));
	assert.ok(validate.includes('RELEASE_PATHS'));
	assert.ok(validate.includes('release form'));
});

check('Release PR verification uses exact trusted-SHA content', () => {
	assert.ok(validate.includes('blobAt(pr.base.sha'));
	assert.ok(validate.includes('blobAt(pr.head.sha'));
	assert.ok(validate.includes('RELEASE_DATE'));
	assert.ok(validate.includes('loadState'));
});

check('Conventional title and release title forms agree', () => {
	assert.ok(parseTitle(releaseTitle('1.2.3')));
	assert.equal(parseTitle('chore(release): v1.2.3').type, 'chore');
});

check('Docs describe the workflow and external engines', () => {
	for (const text of [contributing, prTemplate]) {
		assert.ok(/Conventional Commits|conventional commit/i.test(text));
	}
	assert.ok(contributing.includes('PHOTOCRAFT_CLI') || contributing.includes('PhotoCraft'));
	assert.ok(prTemplate.includes('Test') && prTemplate.includes('Breaking'));
	assert.ok(changelog.startsWith('# Changelog'));
});

check('Changelog generation is reversible against existing content', () => {
	const section = changelogSection({ version: '9.9.9', date: '2026-12-18',
		changes: [{ number: 1, title: 'feat: demo' }], repo: 'wojzj57/ag-psd-renderer' });
	assert.ok(prependChangelog(changelog, section).startsWith('# Changelog\n\n## [9.9.9]'));
});

await check('Release scripts have no extra runtime dependencies', async () => {
	const files = await readdir(join(root, 'scripts/release'));
	assert.ok(files.every(f => f.endsWith('.mjs')));
	for (const file of files) {
		const text = await read(`scripts/release/${file}`);
		assert.ok(!/from '(?!node:|\.\/)/.test(text), `${file} imports an external package`);
	}
});


// The validate job checks out the PR head; it stays read-only and secret-free.
await check('PR validation stays inside the unprivileged head checkout', async () => {
	assert.ok(ci.includes('ref: ${{ github.event.pull_request.head.sha }}'));
	assert.ok(ci.includes('node scripts/trusted/release/validate-pr.mjs'));
	const trusted = await readdir(join(root, 'scripts/trusted/release'));
	const implemented = await readdir(join(root, 'scripts/release'));
	assert.deepEqual(trusted.sort(), implemented.sort());
	for (const file of trusted) {
		assert.equal(await read(`scripts/trusted/release/${file}`), await read(`scripts/release/${file}`),
			`trusted copy of ${file} diverged`);
	}
});
console.log(`${checks} integration checks passed`);
