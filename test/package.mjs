// Exercise the tarball outside this checkout, including its public declaration files.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { build } from 'esbuild';
import { loadImage, createCanvas } from 'canvas';

const require = createRequire(import.meta.url);
const npm = process.env.npm_execpath;
assert.ok(npm, 'Run npm run test:package');
const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const peer = lock.packages['node_modules/ag-psd'];
const types = lock.packages['node_modules/@types/node'];
const dir = await mkdtemp(join(tmpdir(), 'ag-psd-renderer-consumer-'));
const env = { ...process.env, NODE_PATH: '' };
// npm pack --json is the source of truth for tarball contents; for a given
// .tgz, `npm pack --dry-run` cannot help, so list via tar instead.
function npmPackFiles(file) {
	// `tar` on Windows/Git Bash treats "C:/..." as a remote tape; feed it stdin.
	const bytes = require('node:fs').readFileSync(file);
	const listing = execFileSync('tar', ['-tzf', '-'], { input: bytes, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
	return listing.split('\n').filter(Boolean).map(path => ({ path: path.replace(/^package\//, '') }))
		.filter(entry => !entry.path.endsWith('/'));
}
for (const key of ['PHOTOCRAFT_CLI', 'PHOTOCRAFT_WASM_LITE', 'PHOTOCRAFT_WASM_WEB']) {
	if (env[key]) env[key] = resolve(env[key]);
}

try {
	// `--tgz <file>` verifies an already-packed tarball (used by publish.yml);
	// the default path packs the current checkout and keeps the original entry.
	const tgzIndex = process.argv.indexOf('--tgz');
	const tgz = tgzIndex === -1 ? null : resolve(process.argv[tgzIndex + 1]);
	let pack;
	if (tgz) {
		const info = await stat(tgz);
		assert.ok(info.isFile(), `Missing tarball ${tgz}`);
		pack = { filename: basename(tgz), size: info.size, files: npmPackFiles(tgz) };
	} else {
		[pack] = JSON.parse(execFileSync(process.execPath, [npm, 'pack', '--json', '--silent', '--pack-destination', dir], { encoding: 'utf8' }));
	}
	const paths = pack.files.map(file => file.path);
	// Catch stale build artifacts after renames as well as missing declarations.
	const expected = ['LICENSE', 'NOTICE.md', 'README.md', 'README.zh-CN.md', 'assets/quick-start.png', 'package.json'];
	for (const file of await readdir('src', { recursive: true })) {
		if (!file.endsWith('.ts')) continue;
		const base = 'dist/' + file.replaceAll('\\', '/').slice(0, -3);
		expected.push(base + '.js', base + '.d.ts');
	}
	assert.deepEqual(paths.sort(), expected.sort());
	const run = (...args) => execFileSync(process.execPath, args, { cwd: dir, env, stdio: 'inherit' });
	await writeFile(join(dir, 'package.json'), '{"private":true}');
	run(npm, 'install', '--ignore-scripts', '--no-fund', '--no-audit', '--prefer-offline',
		tgz ?? './' + pack.filename, 'ag-psd@' + peer.version, '@types/node@' + types.version);
	const installed = JSON.parse(await readFile(join(dir, 'package-lock.json'), 'utf8')).packages;
	assert.equal(installed['node_modules/ag-psd'].integrity, peer.integrity);
	assert.equal(installed['node_modules/canvas'], undefined);
	assert.equal(installed['node_modules/ag-psd-renderer/node_modules/ag-psd'], undefined);

	// Compile and run both module formats with the same public imports.
	for (const file of ['consumer.mts', 'consumer.cts']) await copyFile('test/consumer.mts', join(dir, file));
	run(require.resolve('typescript/bin/tsc'), '--strict', '--target', 'ES2022', '--module', 'Node16', 'consumer.mts', 'consumer.cts');
	run('consumer.cjs');
	run('consumer.mjs', '--engines');
	for (const name of ['CLI', 'WASM_LITE', 'WASM_WEB']) {
		if (!env['PHOTOCRAFT_' + name]) continue;
		for (const file of [name + '.png', name + '-layer.png']) {
			const image = await loadImage(join(dir, file));
			assert.deepEqual([image.width, image.height], [1, 1]);
			const ctx = createCanvas(1, 1).getContext('2d');
			ctx.drawImage(image, 0, 0);
			assert.deepEqual([...ctx.getImageData(0, 0, 1, 1).data], [255, 0, 0, 255]);
		}
		console.log(name, 'rendered the document and layer without canvas in the consumer');
	}
	if (env.PHOTOCRAFT_CLI || env.PHOTOCRAFT_WASM_LITE || env.PHOTOCRAFT_WASM_WEB) {
		run(npm, 'install', '--no-fund', '--no-audit', '--prefer-offline', 'canvas@' + lock.packages[''].peerDependencies.canvas);
		run('--import', 'ag-psd/initialize-canvas.js', 'consumer.mjs', '--engines', '--canvas');
	}
	const bundle = await build({
		stdin: { contents: "export * from 'ag-psd-renderer/wasm'", resolveDir: dir },
		platform: 'browser', bundle: true, write: false, metafile: true,
	});
	const browserInputs = Object.keys(bundle.metafile.inputs).filter(path => !path.startsWith('(disabled):'));
	assert.deepEqual(browserInputs.filter(path => /\/(cli(Runtime)?|nodePixels)\.js$/.test(path)), []);
	assert.ok(browserInputs.some(path => path.endsWith('/browserPixels.js')));
	console.log(pack.filename, pack.size, 'bytes, ag-psd', peer.version, 'ESM, CJS, types and browser bundle passed');
} finally {
	await rm(dir, { recursive: true, force: true });
}
