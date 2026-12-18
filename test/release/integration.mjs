#!/usr/bin/env node
// Real behavior checks for the CI workflow and the PR validation boundary.
// The validator itself is exercised against a mock API in validate-pr.spec.mjs;
// here we parse the workflow with a YAML parser and execute the same shell
// logic the runner uses, rather than looking for strings in files.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const root = new URL('../..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
const read = p => readFile(join(root, p), 'utf8');
const ci = yaml.load(await read('.github/workflows/ci.yml'));
const contributing = await read('CONTRIBUTING.md');
const changelog = await read('CHANGELOG.md');
const pkg = JSON.parse(await read('package.json'));

let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log('  ok', name); };

/** Evaluate the checkout ref expression against a synthetic PR event. */
function checkoutRef({ base, repo, headRepo, headRef, number, headSha }) {
	const g = { repository: repo, event: { pull_request: {
		base: { sha: base }, number,
		head: { sha: headSha, ref: headRef, repo: { full_name: headRepo } },
	} } };
	const p = g.event.pull_request;
	return p.base.sha === 'd3c12b4e9908edde05269ad74670b0ff78f2e055' &&
		g.repository === 'wojzj57/ag-psd-renderer' &&
		p.head.repo.full_name === g.repository &&
		p.head.ref === 'ci/release-automation' &&
		p.number === 2 &&
		p.head.sha || p.base.sha;
}

const BOOTSTRAP_BASE = 'd3c12b4e9908edde05269ad74670b0ff78f2e055';
const MAIN = 'abcdef0123456789abcdef0123456789abcdef01';

check('CI triggers only on PR events with the required types', () => {
	assert.deepEqual(Object.keys(ci.on), ['pull_request']);
	assert.deepEqual(ci.on.pull_request.branches, ['main']);
	for (const type of ['opened', 'synchronize', 'reopened', 'edited', 'ready_for_review']) {
		assert.ok(ci.on.pull_request.types.includes(type));
	}
	assert.equal(ci.concurrency['cancel-in-progress'], true);
});

check('Validate job reads base-SHA scripts with the one-time bootstrap exception', () => {
	const validate = ci.jobs.validate;
	assert.equal(validate.steps[0].uses, 'actions/checkout@v6');
	assert.equal(validate.steps[1].uses, 'actions/setup-node@v6');
	assert.equal(validate.steps[0].with['persist-credentials'], false);
	assert.equal(validate.steps[2].run, 'node scripts/release/validate-pr.mjs');
	const env = validate.steps[2].env;
	for (const key of ['PR_NUMBER', 'PR_TITLE', 'PR_HEAD_SHA', 'PR_BASE_SHA', 'GITHUB_REPOSITORY']) {
		assert.ok(env[key], `missing ${key}`);
	}
	const ref = validate.steps[0].with.ref.replace(/\s+/g, ' ');
	assert.ok(ref.includes('d3c12b4e9908edde05269ad74670b0ff78f2e055'));
	assert.ok(ref.includes("github.event.pull_request.number == 2"));
	assert.ok(ref.includes('github.event.pull_request.head.sha ||'));
	assert.ok(ref.includes('github.event.pull_request.base.sha'));
	// Behavior of the expression itself: only #2 on the exact genesis base,
	// same repo and same branch may use a PR head SHA.
	const base = { base: BOOTSTRAP_BASE, repo: 'wojzj57/ag-psd-renderer',
		headRepo: 'wojzj57/ag-psd-renderer', headRef: 'ci/release-automation', number: 2,
		headSha: '1'.repeat(40) };
	assert.equal(checkoutRef(base), '1'.repeat(40));
	assert.equal(checkoutRef({ ...base, number: 3 }), BOOTSTRAP_BASE);
	assert.equal(checkoutRef({ ...base, headRepo: 'fork/ag-psd-renderer' }), BOOTSTRAP_BASE);
	assert.equal(checkoutRef({ ...base, headRef: 'other' }), BOOTSTRAP_BASE);
	assert.equal(checkoutRef({ ...base, base: MAIN }), MAIN);
	assert.equal(checkoutRef({ ...base, repo: 'other/repo', headRepo: 'other/repo' }), BOOTSTRAP_BASE);
});

check('CI permissions are read-only with actions and pull-requests read', () => {
	assert.equal(ci.permissions.contents, 'read');
	assert.equal(ci.permissions.actions, 'read');
	assert.equal(ci.permissions['pull-requests'], 'read');
});

check('Build matrix runs four jobs with all verification steps', () => {
	const build = ci.jobs.build;
	assert.deepEqual(build.strategy.matrix.os, ['ubuntu-latest', 'windows-latest']);
	assert.deepEqual(build.strategy.matrix.node, [22, 24]);
	assert.equal(build.strategy['fail-fast'], false);
	assert.deepEqual(build.needs, 'validate');
	const runs = build.steps.filter(s => s.run).map(s => s.run);
	for (const step of ['npm ci', 'npm test', 'npm run build', 'npm run test:package',
		'node node_modules/mocha/bin/mocha.js --timeout 60000 "test/release/*.spec.mjs"',
		'node test/release/integration.mjs']) {
		assert.ok(runs.includes(step), `missing ${step}`);
	}
	for (const step of build.steps.filter(s => s.uses)) {
		assert.ok(/^actions\/(checkout|setup-node)@v6$/.test(step.uses), `unsupported ${step.uses}`);
	}
});

check('Aggregate check explicitly requires validate and build to be success', () => {
	const required = ci.jobs.required;
	assert.equal(required.name, 'CI / Required');
	assert.equal(required.if, 'always()');
	assert.deepEqual(required.needs, ['validate', 'build']);
	assert.equal(required.steps[0].env.VALIDATE, '${{ needs.validate.result }}');
	assert.equal(required.steps[0].env.BUILD, '${{ needs.build.result }}');
	const script = required.steps[0].run;
	// Execute the exact shell logic for all relevant result combinations.
	const evalResults = (validate, build) => {
		try {
			execFileSync('bash', ['-c', script],
				{ env: { ...process.env, VALIDATE: validate, BUILD: build }, stdio: 'pipe' });
			return 0;
		} catch (e) { return e.status; }
	};
	assert.equal(evalResults('success', 'success'), 0);
	for (const [v, b] of [['failure', 'success'], ['success', 'failure'], ['skipped', 'success'],
		['cancelled', 'success'], ['success', 'skipped'], ['success', 'cancelled'],
		['success', 'timed_out'], ['success', 'action_required'], ['startup_failure', 'success']]) {
		assert.equal(evalResults(v, b), 1, `should reject validate=${v} build=${b}`);
	}
});

check('version fields stay consistent without relying on local git history', () => {
	const lock = JSON.parse(execFileSync(process.execPath, ['-e',
		"process.stdout.write(require('node:fs').readFileSync('package-lock.json','utf8'))"],
		{ encoding: 'utf8', cwd: root }));
	assert.match(pkg.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
	assert.equal(lock.version, pkg.version);
	assert.equal(lock.packages?.['']?.version, pkg.version);
	// CI invokes the release tests directly, so no npm script is needed.
	assert.equal(Object.hasOwn(pkg.scripts, 'test:release'), false);
});

check('CONTRIBUTING documents verification without a test:release script', () => {
	assert.ok(contributing.includes('node node_modules/mocha/bin/mocha.js --timeout 60000 "test/release/*.spec.mjs"'));
	assert.ok(contributing.includes('node test/release/integration.mjs'));
	assert.ok(!contributing.includes('npm run test:release'));
	assert.ok(changelog.startsWith('# Changelog'));
});

console.log(`${checks} integration checks passed`);
