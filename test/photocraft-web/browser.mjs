// Run after `npm run build`. Supply trusted modules through PHOTOCRAFT_WASM_LITE
// and PHOTOCRAFT_WASM_WEB. PHOTOCRAFT_FONT applies to Lite, and the optional
// PHOTOCRAFT_WEB_FONT applies to Web when that build exposes font registration.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const engines = [
	{ name: 'lite', path: process.env.PHOTOCRAFT_WASM_LITE, font: process.env.PHOTOCRAFT_FONT },
	{ name: 'web', path: process.env.PHOTOCRAFT_WASM_WEB, font: process.env.PHOTOCRAFT_WEB_FONT },
].filter(engine => engine.path);
assert.ok(engines.length, 'Set PHOTOCRAFT_WASM_LITE or PHOTOCRAFT_WASM_WEB');
const ag = require('ag-psd');
const { createCanvas } = require('canvas');
ag.initializeCanvas(createCanvas);
function solid(r, g, b) {
	const data = new Uint8ClampedArray(12 * 8 * 4);
	for (let i = 0; i < data.length; i += 4) { data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255; }
	return { width: 12, height: 8, data };
}
const fixture = ag.writePsdUint8Array({ width: 12, height: 8, imageData: solid(0, 0, 255), children: [
	{ name: 'red', imageData: solid(255, 0, 0) }, { name: 'blue', imageData: solid(0, 0, 255) },
] });
const textFixture = ag.writePsdUint8Array({ width: 360, height: 150, children: [{ name: 'text', text: {
	text: 'OLD', transform: [1, 0, 0, 1, 28, 95],
	style: { font: { name: 'ArialMT' }, fontSize: 48, fillColor: { r: 0, g: 0, b: 0 } },
} }] }, { invalidateTextLayers: true });
const maskPixels = new Uint8ClampedArray([0, 0, 0, 255, 64, 64, 64, 255,
	128, 128, 128, 255, 255, 255, 255, 255]);
const maskFixture = ag.writePsdUint8Array({ width: 2, height: 2, children: [{
	name: 'masked', imageData: { width: 2, height: 2, data: new Uint8ClampedArray(16).fill(255) },
	mask: { left: 0, top: 0, right: 2, bottom: 2, imageData: { width: 2, height: 2, data: maskPixels } },
}] });
const lowAlphaPixels = new Uint8ClampedArray([90, 10, 30, 127, 7, 11, 53, 1, 0, 100, 200, 255]);
const lowAlphaFixture = ag.writePsdUint8Array({ width: 3, height: 1, children: [{
	imageData: { width: 3, height: 1, data: lowAlphaPixels },
}] });
const { outputFiles } = await build({
	entryPoints: [join(root, 'test/photocraft-web/runner.mjs')],
	bundle: true, platform: 'browser', format: 'iife', write: false,
});
const bundle = outputFiles[0].text;
const resources = new Map([
	['/fixture.psd', fixture], ['/text.psd', textFixture], ['/mask.psd', maskFixture],
	['/low-alpha.psd', lowAlphaFixture],
]);
for (const { name, path, font } of engines) {
	resources.set('/' + name + '.wasm', await readFile(path));
	if (font) resources.set('/' + name + '.font', await readFile(font));
}

const server = createServer((req, res) => {
	if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Renderer test</title>');
	if (req.url === '/bundle.js') return res.writeHead(200, { 'content-type': 'application/javascript' }).end(bundle);
	const data = resources.get(req.url);
	if (!data) return res.writeHead(404).end();
	res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(data);
});
let browser;
const report = { browser: '', cases: [], offlineRequests: [] };
try {
	await new Promise(ok => server.listen(0, '127.0.0.1', ok));
	const origin = `http://127.0.0.1:${server.address().port}`;
	browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
	report.browser = browser.version();
	const context = await browser.newContext();
	let offline = false;
	await context.route('**/*', route => {
		if (offline) report.offlineRequests.push(route.request().url());
		if (offline || new URL(route.request().url()).origin !== origin) return route.abort();
		return route.continue();
	});
	const page = await context.newPage();
	await page.goto(origin);
	await page.addScriptTag({ url: origin + '/bundle.js' });
	await page.evaluate(async paths => {
		const result = {};
		for (const path of paths) result[path] = new Uint8Array(await (await fetch(path)).arrayBuffer());
		globalThis.__fixtures = result;
	}, [...resources.keys()]);
	offline = true;
	await context.setOffline(true);
	for (const surface of ['page', 'worker']) {
		for (const { name, font } of engines) {
			const result = await page.evaluate(async ({ name, directRaw, surface, bundle }) => {
				const files = globalThis.__fixtures;
				const data = {
					engine: name,
					directRaw,
					fixture: files['/fixture.psd'], textFixture: files['/text.psd'], maskFixture: files['/mask.psd'],
					lowAlphaFixture: files['/low-alpha.psd'],
					wasm: files['/' + name + '.wasm'], font: files['/' + name + '.font'],
				};
				if (surface === 'page') return globalThis.runChecks(data);
				const workerUrl = URL.createObjectURL(new Blob([bundle], { type: 'application/javascript' }));
				const worker = new Worker(workerUrl);
				try {
					return await new Promise((resolve, reject) => {
						worker.onmessage = ({ data }) => data.error ? reject(Error(data.error)) : resolve(data.value);
						worker.onerror = event => reject(Error(event.message));
						worker.postMessage(data);
					});
				} finally {
					worker.terminate();
					URL.revokeObjectURL(workerUrl);
				}
			}, { surface, name, directRaw: name === 'web' || process.env.PHOTOCRAFT_EXPECT_LITE_FALLBACK !== '1',
				bundle: surface === 'worker' ? bundle : undefined });
			assert.equal(result.fontRegistered, !!font);
			assert.equal(result.wasmUnchanged, true);
			report.cases.push({ surface, engine: name, result });
		}
	}
	assert.deepEqual(report.offlineRequests, []);
	await context.close();
	console.log(JSON.stringify(report, null, 2));
} finally {
	if (browser) await browser.close();
	if (server.listening) await new Promise(ok => server.close(ok));
}
