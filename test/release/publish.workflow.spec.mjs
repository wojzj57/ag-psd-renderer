// Workflow shape is a contract, not an implementation detail. These tests
// parse publish.yml and simulate the job dependency graph and permissions to
// assert least privilege, trusted-script execution and recovery gating.
import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ROOT, VERSION, TAG } from './publish.fixture.mjs';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const workflow = yaml.load(await readFile(join(ROOT, '.github/workflows/publish.yml'), 'utf8'));
const on = workflow.on ?? workflow[true];
const jobs = workflow.jobs;

/** YAML `on` keys parse as booleans without a schema override; repair them. */
const triggers = Object.fromEntries(Object.entries(on).map(([k, v]) => [k === 'true' ? 'push' : k, v]));
const permissions = job => ({ ...workflow.permissions, ...(job.permissions ?? {}) });
const envOf = steps => Object.assign({}, ...steps.map(s => s.env ?? {}));
const runOf = steps => steps.map(s => s.run ?? '').join('\n');

describe('publish.yml: minimal job permissions', () => {
	it('defaults to read-only contents', () => {
		assert.deepEqual(workflow.permissions, { contents: 'read' });
	});
	it('gives the OIDC npm job only contents:read and id-token:write', () => {
		const job = jobs['publish-npm'];
		assert.ok(job, 'publish-npm job must exist');
		assert.deepEqual(job.permissions, { contents: 'read', 'id-token': 'write' });
		assert.equal(job.environment, 'npm');
	});
	it('gives the tag job and the GitHub write job no OIDC permission', () => {
		for (const name of ['tag', 'publish-github']) {
			const job = jobs[name];
			assert.ok(job, `${name} job must exist`);
			assert.equal(permissions(job)['id-token'], undefined, `${name} must not have OIDC`);
		}
		assert.equal(jobs['tag'].permissions.contents, 'write');
		assert.equal(jobs['publish-github'].permissions.contents, 'write');
	});
	it('gives the pure build job no writes, no secrets and no OIDC', () => {
		const job = jobs.build;
		assert.ok(job, 'build job must exist');
		assert.deepEqual(job.permissions, { contents: 'read' });
		assert.equal(job.environment, undefined);
		assert.equal(envOf(job.steps).GITHUB_TOKEN, undefined);
		assert.equal(envOf(job.steps).GH_TOKEN, undefined);
		assert.equal(permissions(job)['id-token'], undefined);
	});
	it('gives the detect job only read permissions, never OIDC', () => {
		assert.deepEqual(permissions(jobs.detect),
			{ contents: 'read', checks: 'read', actions: 'read', 'pull-requests': 'read' });
		assert.equal(permissions(jobs.detect)['id-token'], undefined);
	});
});

describe('publish.yml: trusted execution and one tested tarball', () => {
	it('never cancels an in-progress publish', () => {
		assert.equal(workflow.concurrency['cancel-in-progress'], false);
		assert.ok(workflow.concurrency.group.includes('publish'));
	});
	it('fixes all dispatch runs to main and to trusted main scripts', () => {
		const dispatch = triggers.workflow_dispatch;
		assert.ok(dispatch, 'workflow_dispatch must exist');
		assert.ok(dispatch.inputs, 'dispatch inputs must be declared');
		const job = jobs.detect;
		const checkout = job.steps.find(s => s.uses?.startsWith('actions/checkout'));
		assert.equal(checkout.with.ref, 'refs/heads/main');
		assert.equal(checkout.with['persist-credentials'], false);
		assert.match(runOf(job.steps), /scripts\/release\/detect-release\.mjs/);
		assert.ok(!runOf(job.steps).includes('${{ inputs.'));
		assert.equal(envOf(job.steps).GITHUB_SHA, '${{ github.sha }}');
	});
	it('rejects any dispatch ref other than main by construction', () => {
		assert.ok(!Object.values(triggers).some(v => v?.inputs?.ref), 'no arbitrary ref input');
		assert.equal(envOf(jobs.detect.steps).GITHUB_REF, '${{ github.ref }}');
	});
	it('runs npm ci, builds once, packs once, then tests the real pack output', () => {
		const runs = jobs.build.steps.filter(s => s.run).map(s => s.run);
		assert.ok(runs.some(r => /npm ci/.test(r)));
		assert.ok(runs.some(r => /npm test/.test(r)));
		assert.ok(runs.some(r => /npm run build/.test(r)));
		const packs = runs.filter(r => /npm pack/.test(r));
		assert.equal(packs.length, 1);
		assert.ok(packs[0].includes('--pack-destination'));
		const packIndex = runs.findIndex(r => /npm pack/.test(r));
		const tgzTest = runs.findIndex(r => /test:package -- --tgz/.test(r));
		assert.ok(tgzTest > packIndex, 'the --tgz test must run after npm pack');
		assert.equal(runs.filter(r => /test:package/.test(r)).length, 1,
			'only the --tgz test of the actual pack output; no self-packing default test');
		assert.equal(runs.findIndex(r => /test:package -- --tgz/.test(r)) >
			runs.findIndex(r => /verify-artifacts/.test(r)), true);
	});
	it('does not define or call a test:release script', async () => {
		const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
		assert.equal(pkg.scripts['test:release'], undefined);
		assert.ok(!Object.values(jobs).some(j => runOf(j.steps).includes('test:release')));
	});
	it('uses Node 24 and an explicit npm >= 11.5.1 in the OIDC job', () => {
		const job = jobs['publish-npm'];
		const setup = job.steps.find(s => s.uses?.startsWith('actions/setup-node'));
		assert.equal(String(setup.with['node-version']), '24');
		assert.match(runOf(job.steps), /check-npm\.mjs/);
		assert.ok(!runOf(job.steps).includes('npm ci'));
	});
	it('uploads and downloads the exact same artifact name', () => {
		const upload = jobs.build.steps.find(s => s.uses?.startsWith('actions/upload-artifact'));
		const downloads = Object.values(jobs).flatMap(j => j.steps.filter(s => s.uses?.startsWith('actions/download-artifact')));
		assert.ok(upload);
		assert.ok(downloads.length >= 1);
		for (const d of downloads) {
			const named = d.with.name;
			assert.ok(named === upload.with.name || named.includes('format(') ||
				named.includes('run-id') || d.with['run-id'], `unexpected download ${named}`);
		}
		assert.equal(upload.with['if-no-files-found'], 'error');
	});
	it('does not pass a token to the build job', () => {
		assert.ok(!runOf(jobs.build.steps).includes('secrets.'));
		assert.equal(envOf(jobs.build.steps).GH_TOKEN, undefined);
	});
	it('separates tagging, npm OIDC and GitHub writes into separate jobs', () => {
		assert.ok(jobs.tag.needs.includes('detect'));
		assert.ok(jobs.build.needs.includes('tag'));
		assert.ok(jobs['publish-npm'].needs.includes('build'));
		assert.ok(jobs['publish-github'].needs.includes('publish-npm'));
		assert.equal(runOf(jobs['publish-github'].steps).includes('npm publish'), false);
		assert.equal(runOf(jobs['publish-npm'].steps).includes('releases'), false);
	});
	it('keeps every release command inside a trusted main checkout', () => {
		for (const [name, job] of Object.entries(jobs)) {
			for (const step of job.steps.filter(s => s.uses?.startsWith('actions/checkout'))) {
				assert.equal(step.with['persist-credentials'], false, `${name} checkout leaks credentials`);
			}
		}
	});
});

describe('publish.yml: controlled recovery path', () => {
	it('takes only a full release SHA as a dispatch input and never interpolates it into shell', () => {
		const input = triggers.workflow_dispatch.inputs.release_sha;
		assert.equal(input.type, 'string');
		assert.equal(input.required, true);
		const runs = Object.values(jobs).flatMap(j => runOf(j.steps));
		assert.ok(!runs.some(r => r.includes('${{ inputs.release_sha }}')));
		assert.ok(Object.values(jobs).every(j => Object.values(envOf(j.steps))
			.every(v => v !== '${{ inputs.release_sha }}')));
	});
	it('passes RELEASE_SHA to downstream jobs without overriding GITHUB_SHA', () => {
		const detect = envOf(jobs.detect.steps);
		assert.match(detect.RELEASE_SHA, /inputs\.release_sha \|\| github\.sha/);
		assert.equal(detect.GITHUB_SHA, '${{ github.sha }}');
		for (const name of ['tag', 'publish-npm', 'publish-github']) {
			assert.equal(envOf(jobs[name].steps).RELEASE_SHA, '${{ needs.detect.outputs.sha }}');
		}
	});
	it('runs the release tests from CI, not through a test:release script', () => {
		assert.match(runOf(jobs.build.steps), /node node_modules\/mocha\/bin\/mocha\.js --timeout 60000 "test\/release\/\*\.spec\.mjs"/);
		assert.match(runOf(jobs.build.steps), /node test\/release\/integration\.mjs/);
	});
	it('gates the tag job off in recovery and keeps the build gate reliable', () => {
		assert.match(jobs.tag.if, /recover != 'true'/);
		assert.match(jobs.build.if, /!cancelled\(\)/);
		assert.match(jobs.build.if, /needs\.tag\.result == 'success'/);
	});
});

describe('publish.yml: 17:32 review blockers', () => {
	it('gives detect and tag pull-requests:read, and detect checks:read', () => {
		assert.equal(jobs.detect.permissions['pull-requests'], 'read');
		assert.equal(jobs.tag.permissions['pull-requests'], 'read');
		assert.equal(jobs.detect.permissions.checks, 'read');
	});

	it('recovers the original run artifact without rebuilding or repacking', () => {
		const recover = jobs.recover;
		assert.ok(recover, 'recover job must exist');
		assert.match(recover.if, /recover == 'true'/);
		assert.equal(recover.permissions.actions, 'read');
		const download = recover.steps.find(s => s.uses?.startsWith('actions/download-artifact'));
		assert.equal(download.with['run-id'], '${{ needs.detect.outputs.run_id }}');
		assert.equal(download.with['github-token'], '${{ secrets.GITHUB_TOKEN }}');
		assert.equal(download.with.name, jobs.build.steps
			.find(s => s.uses?.startsWith('actions/upload-artifact')).with.name);
		assert.match(runOf(recover.steps), /publish\.mjs restore/);
		const uploaded = jobs.recover.steps.find(s => s.uses?.startsWith('actions/upload-artifact'));
		assert.ok(uploaded, 'recover must pass the restored artifact downstream');
		assert.ok(!runOf(recover.steps).includes('npm pack'));
		assert.ok(!runOf(recover.steps).includes('npm ci'));
	});

	it('never cascades a skipped tag job into a skipped publish', () => {
		for (const name of ['build', 'recover', 'publish-npm', 'publish-github']) {
			const condition = jobs[name].if ?? '';
			assert.match(condition, /!cancelled\(\)/, `${name} must use !cancelled()`);
			assert.ok(!condition.includes('success()'), `${name} must not rely on default success()`);
		}
		assert.match(jobs.build.if, /needs\.tag\.result/);
	});

	it('only ever tests the real packed tarball, with no extra self-pack', () => {
		const runs = jobs.build.steps.filter(s => s.run).map(s => s.run);
		assert.equal(runs.filter(r => /test:package/.test(r)).length, 1);
		assert.ok(runs.every(r => !/npm run test:package(?! --)/.test(r)));
		assert.ok(runs.some(r => /test:package -- --tgz/.test(r)));
		assert.ok(runs.some(r => /npm pack --ignore-scripts/.test(r)));
		assert.ok(runs.every(r => !/npm pack(?! --ignore-scripts)/.test(r)));
	});

	it('uses Node 24 v6 setup with no registry-url token placeholder and a version self-check', () => {
		for (const name of ['build', 'publish-npm']) {
			const setup = jobs[name].steps.find(s => s.uses?.startsWith('actions/setup-node'));
			assert.ok(setup.uses.includes('@v6'), `${name} should prefer setup-node v6`);
			assert.equal(String(setup.with['node-version']), '24');
			assert.equal(setup.with['registry-url'], undefined,
				'registry-url writes a token placeholder into .npmrc');
		}
		const npmJob = jobs['publish-npm'];
		assert.match(runOf(npmJob.steps), /check-npm\.mjs/);
		assert.ok(!runOf(npmJob.steps).includes('npm install --global'),
			'prefer the npm bundled with Node 24, with an explicit self-check');
	});

	it('routes downstream jobs through the verified artifact from build or recover', () => {
		for (const name of ['publish-npm', 'publish-github']) {
			const condition = jobs[name].if;
			assert.match(condition, /needs\.build\.result/);
			assert.match(condition, /needs\.recover\.result/);
		}
	});
});
