import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import canvas from 'canvas';
import 'ag-psd/initialize-canvas.js';
import ag from 'ag-psd';
import { createPhotoCraftRenderer } from 'ag-psd-renderer/wasm';

// The public API takes parsed targets. Exercise malformed serialized PSDs at
// the adapter's private boundary too, without bypassing the production patcher.
import { createWasmRuntime } from '../../dist/wasm/runtime.js';
import { instantiateLite } from '../../dist/wasm/lite.js';

const paths = process.argv.slice(2);
if (paths.length < 1) throw new Error('Pass a PhotoCraft Web or Lite WASM path.');
const outputDirectory = process.env.PHOTOCRAFT_VERIFY_DIR;
if (outputDirectory) await mkdir(outputDirectory, { recursive: true });
const hash = data => createHash('sha256').update(data).digest('hex');
const encode = doc => ag.writePsdUint8Array(doc, { invalidateTextLayers: true });
const read = bytes => ag.readPsd(bytes, { useImageData: true, skipThumbnail: true });
const solid = (width, height, rgba) => {
	const data = new Uint8ClampedArray(width * height * 4);
	for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
	return { width, height, data };
};
const red = solid(12, 8, [255, 0, 0, 255]);
const green = solid(12, 8, [0, 255, 0, 255]);
const blue = solid(12, 8, [0, 0, 255, 255]);
const doc = {
	width: 12, height: 8, imageData: green,
	children: [{ name: 'red', imageData: red }, { name: 'blue', imageData: blue }],
};
const fixtures = { blue: encode(doc) };
doc.children[1].hidden = true;
fixtures.red = encode(doc);
const maskData = solid(2, 2, [0, 0, 0, 255]);
for (const [index, value] of [0, 64, 128, 255].entries()) {
	maskData.data.set([value, value, value, 255], index * 4);
}
const maskBytes = encode({ width: 2, height: 2, children: [{
	name: 'masked', imageData: solid(2, 2, [255, 255, 255, 255]),
	mask: { left: 0, top: 0, right: 2, bottom: 2, imageData: maskData },
}] });
// The two PSDs carry the same deliberately wrong composite.
for (const bytes of Object.values(fixtures)) assert.deepEqual(read(bytes).imageData.data, green.data);

// Construct text from the published ag-psd data model so this test ships no
// Photoshop fixture, font or engine binary.
const text = {
	width: 360, height: 150,
	children: [{ name: 'text', text: {
		text: 'OLD', transform: [1, 0, 0, 1, 28, 95],
		style: { font: { name: 'ArialMT' }, fontSize: 48, fillColor: { r: 0, g: 0, b: 0 } },
	} }],
};
for (const value of ['OLD', 'NEW']) {
	text.children[0].text.text = value;
	fixtures[value] = encode(text);
}
async function decode(png) {
	const result = png instanceof Uint8Array ? undefined : png;
	const bytes = result ? result.data : png;
	assert.ok(bytes instanceof Uint8Array, 'PNG data must be an independent Uint8Array');
	if (result) assert.equal(result.format, 'png');
	const image = await canvas.loadImage(Buffer.from(bytes));
	if (result) assert.deepEqual([result.width, result.height], [image.width, image.height]);
	const ctx = canvas.createCanvas(image.width, image.height).getContext('2d');
	ctx.drawImage(image, 0, 0);
	return ctx.getImageData(0, 0, image.width, image.height);
}
function assertRaw(result, width, height, expected) {
	assert.equal(result.format, 'raw');
	assert.deepEqual([result.width, result.height], [width, height]);
	assert.ok(result.data instanceof Uint8ClampedArray, 'raw data must be Uint8ClampedArray');
	assert.equal(result.data.length, width * height * 4);
	assert.deepEqual(result.data, expected);
}

const emptyModule = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
await assert.rejects(createPhotoCraftRenderer({ wasm: emptyModule }), { code: 'WASM_INIT_FAILED' });
const reports = [];
for (const path of paths) {
	const wasm = await readFile(path);
	const sha256 = hash(wasm);
	assert.ok(!reports.some(r => r.sha256 === sha256), 'Duplicate binary');
	const module = await WebAssembly.compile(wasm);
	const lite = WebAssembly.Module.exports(module).some(entry => entry.name === 'engine_render_png');
	// The expected path is supplied by the test, never inferred from the matcher.
	const expectDirect = !lite || process.env.PHOTOCRAFT_EXPECT_LITE_FALLBACK !== '1';
	const rawRuntime = await createWasmRuntime(wasm, []);
	const directRaw = typeof rawRuntime.convertRaw === 'function';
	assert.equal(directRaw, expectDirect, path + ' direct raw export');
	const patchedLiteRaw = lite && directRaw;
	const start = performance.now();
	const renderer = await createPhotoCraftRenderer({ wasm });
	const report = { file: basename(path), sha256, lite, patchedLiteRaw, directRaw,
		initMs: performance.now() - start, outputs: {} };
	if (directRaw) {
		// PNG round trips can alter RGB at alpha 1. Direct raw must keep it.
		const pixels = Uint8ClampedArray.of(90, 10, 30, 127, 7, 11, 53, 1, 0, 100, 200, 255);
		const imageData = { width: 3, height: 1, data: pixels };
		const lowAlpha = read(encode({ width: 3, height: 1, children: [{ imageData }] }));
		const result = await renderer.render(lowAlpha, { format: 'raw' });
		assertRaw(result, 3, 1, pixels);
		const direct = await rawRuntime.convertRaw(encode({ width: 3, height: 1, children: [{ imageData }] }), 3, 1);
		assert.deepEqual(direct.data, pixels);
		const high = Uint16Array.of(12345, 23456, 39500, 32767, 63535, 512, 32767, 65535, 140, 600, 65440, 128);
		const raw16 = await renderer.render({
			width: 3, height: 1, bitsPerChannel: 16, children: [{ imageData: { ...imageData, data: high } }],
		}, { format: 'raw' });
		assertRaw(raw16, 3, 1, Uint8ClampedArray.from(high, value => value >>> 8));
		if (lite) {
			const original = await instantiateLite(module, [], false);
			assert.deepEqual(await rawRuntime.convert(fixtures.blue), original.convert(fixtures.blue), 'original PNG export');
		}
		report.lowAlphaRawSha256 = hash(result.data);
		report.raw16Sha256 = hash(raw16.data);
	}
	// One red RGB pixel, no layer records. The only source of pixels is the raw composite.
	const flat = Buffer.from('38425053000100000000000000030000000100000001000800030000000000000000000000000000ff0000', 'hex');
	const raw = ag.readPsd(flat, { useRawData: true });
	assert.deepEqual([...(await decode(await renderer.render(raw))).data], [255, 0, 0, 255]);
	assertRaw(await renderer.render(raw, { format: 'raw' }), 1, 1, solid(1, 1, [255, 0, 0, 255]).data);
	const masked = read(maskBytes);
	const mask = masked.children[0].mask;
	const savedMask = mask.imageData.data.slice();
	const renderedMask = await decode(await renderer.render(mask));
	assert.deepEqual([renderedMask.width, renderedMask.height], [2, 2]);
	assert.deepEqual(renderedMask.data, maskData.data);
	assertRaw(await renderer.render(mask, { format: 'raw' }), 2, 2, maskData.data);
	assert.deepEqual(mask.imageData.data, savedMask);
	const rawMasked = ag.readPsd(maskBytes, { useRawData: true, skipThumbnail: true });
	const rawMask = rawMasked.children[0].mask;
	assert.equal(rawMask.imageData, undefined);
	assert.deepEqual((await decode(await renderer.render(rawMask, { document: rawMasked }))).data, maskData.data);
	report.mask = { rgbaSha256: hash(renderedMask.data), width: renderedMask.width, height: renderedMask.height };
	const rgba = {};
	for (const [name, bytes] of Object.entries(fixtures)) {
		const before = hash(bytes);
		const psd = read(bytes);
		const png = await renderer.render(psd);
		assert.equal(hash(bytes), before, 'input PSD changed');
		const { width, height, data } = await decode(png);
		const expected = name === 'blue' ? blue : name === 'red' ? red : text;
		assert.deepEqual([width, height], [expected.width, expected.height]);
		if (expected.data) assert.deepEqual(data, expected.data);
		if (expected.data) assertRaw(await renderer.render(psd, { format: 'raw' }), width, height, expected.data);
		const visible = data.filter((v, i) => i % 4 === 3 && v > 0).length;
		assert.ok(visible > 0, name + ' is blank');
		rgba[name] = data;
		if (outputDirectory) await writeFile(join(outputDirectory, name + '-' + sha256.slice(0, 12) + '.png'), png.data);
		report.outputs[name] = { width, height, visible, pngBytes: png.data.length, rgbaSha256: hash(data) };
	}
	const before = new Uint32Array(rgba.OLD.buffer);
	const after = new Uint32Array(rgba.NEW.buffer);
	report.changedTextPixels = before.filter((v, i) => v !== after[i]).length;
	assert.ok(report.changedTextPixels > 0);
	// Immediate edits after a call must not affect the queued result.
	const layers = read(fixtures.blue);
	const first = renderer.render(layers);
	layers.children[1].hidden = true;
	const second = renderer.render(layers);
	assert.deepEqual((await decode(await first)).data, blue.data);
	assert.deepEqual((await decode(await second)).data, red.data);
	assert.deepEqual(layers.imageData.data, green.data);
	const blueLayer = read(fixtures.blue).children[1];
	const scaledCrop = await renderer.render(blueLayer, {
		crop: { x: 2, y: 1, width: 8, height: 6 }, scale: 2, format: 'raw',
	});
	assertRaw(scaledCrop, 16, 12, solid(16, 12, [0, 0, 255, 255]).data);
	const tracked = read(fixtures.OLD);
	const layer = tracked.children[0];
	for (const value of ['OLD', 'NEW']) {
		layer.text.text = value;
		assert.deepEqual((await decode(await renderer.render(tracked))).data, rgba[value], 'edited text');
	}
	const cached = read(fixtures.OLD);
	// Use the genuine OLD render as a saved bitmap. Render the initial state,
	// edit, then restore the text without changing the caller-owned bitmap.
	const savedBitmap = { width: text.width, height: text.height, data: new Uint8ClampedArray(rgba.OLD) };
	cached.children[0].imageData = savedBitmap;
	cached.children[0].left = 0;
	cached.children[0].top = 0;
	cached.children[0].right = text.width;
	cached.children[0].bottom = text.height;
	const warnings = [];
	const cacheHash = hash(savedBitmap.data);
	for (const value of ['OLD', 'NEW', 'OLD']) {
		cached.children[0].text.text = value;
		assert.deepEqual((await decode(await renderer.render(cached, { onWarning: w => warnings.push(w) }))).data, rgba[value], `cached ${value} text differs from fresh render`);
		assert.equal(cached.children[0].imageData, savedBitmap, 'renderer replaced caller bitmap');
		assert.equal(hash(savedBitmap.data), cacheHash, 'renderer changed caller bitmap pixels');
	}
	assert.equal(warnings.length, 1);
	assert.equal(warnings[0].code, 'UNTRACKED_TEXT_BITMAP');
	assert.equal(warnings[0].layer, cached.children[0]);
	const clippedPsd = read(fixtures.blue);
	const clipped = clippedPsd.children[1];
	const pending = renderer.render(clipped, { crop: 'bounds', document: clippedPsd });
	clipped.right += 12;
	assert.deepEqual((await decode(await pending)).data, blue.data);
	const textLayer = await decode(await renderer.render(layer));
	assert.ok(textLayer.width && textLayer.height);
	report.textLayer = { width: textLayer.width, height: textLayer.height, digest: hash(textLayer.data) };

	// Check bounded views and caller mutation immediately after initialization
	// starts. Probe a real import stub and count native compilations.
	const padded = new Uint8Array(wasm.length + 8);
	padded.set(wasm, 4);
	const { compile, instantiate } = WebAssembly;
	let compiles = 0, instances = 0, runtime;
	try {
		WebAssembly.compile = (...args) => { compiles++; return compile(...args); };
		WebAssembly.instantiate = (module, host) => {
			instances++;
			if (!lite) {
				const { module: namespace, name } = WebAssembly.Module.imports(module)[0];
				assert.throws(() => host[namespace][name](), /Unavailable PhotoCraft web import/);
			}
			return instantiate(module, host);
		};
		const ready = createWasmRuntime(padded.subarray(4, -4), []);
		padded.fill(0);
		runtime = await ready;
		await assert.rejects(runtime.convert(Uint8Array.of(1, 2)), { code: 'WASM_EXECUTION_FAILED' });
		await assert.rejects(runtime.convert(fixtures.blue.subarray(0, 26)), { code: 'WASM_EXECUTION_FAILED' });
		assert.deepEqual((await decode(await runtime.convert(fixtures.blue))).data, blue.data);
		assert.equal(compiles, 1);
		assert.equal(instances, patchedLiteRaw ? 4 : 3);
		report.recovery = { compiles, instances, lite, unavailableImportRejected: lite ? undefined : true };
	} finally {
		WebAssembly.compile = compile;
		WebAssembly.instantiate = instantiate;
	}
	report.query = {};
	for (const value of ['OLD', 'NEW']) {
		report.query[value] = await runtime.query(fixtures[value]);
	}
	assert.notDeepEqual(report.query.OLD, report.query.NEW);
	const shifted = read(fixtures.NEW);
	delete shifted.children[0].imageData;
	const transform = shifted.children[0].text.transform;
	transform[4] -= 300;
	transform[5] -= 300;
	report.query.outside = await runtime.query(encode(shifted));
	assert.deepEqual(report.query.outside, report.query.NEW.map(n => n - 300));
	shifted.children[0].text.text = ' ';
	await assert.rejects(runtime.query(encode(shifted)), { code: 'EMPTY_RENDER' });
	if (reports.length) {
		assert.deepEqual(report.textLayer, reports[0].textLayer, 'isolated text across builds');
		assert.deepEqual(report.query, reports[0].query, 'text bounds across builds');
	}
	assert.equal(hash(wasm), sha256, 'input WASM changed');
	reports.push(report);
	console.log(sha256.slice(0, 12), 'passed', directRaw ? 'direct raw' : 'PNG fallback', report.changedTextPixels, 'changed text pixels');
}
const samePixels = Object.keys(fixtures).every(key =>
	reports.every(r => r.outputs[key].rgbaSha256 === reports[0].outputs[key].rgbaSha256));
if (outputDirectory) await writeFile(join(outputDirectory, 'verification.json'), JSON.stringify({ samePixels, reports }, null, 2) + '\n');
console.log('Same decoded pixels across all builds:', samePixels);
assert.ok(samePixels, 'decoded pixels differ across builds');
