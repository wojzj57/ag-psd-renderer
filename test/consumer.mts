// Copied into a separate project as both .mts and .cts by package.mjs.
import { strict as assert } from 'node:assert';
import { readFile, writeFile } from 'node:fs/promises';
import { readPsd, writePsdUint8Array, type Psd } from 'ag-psd';
import { createRenderer, RenderError, type PsdRenderer, type RenderOptions, type RenderResult } from 'ag-psd-renderer';
import { createPhotoCraftRenderer as cli, type PhotoCraftRendererOptions } from 'ag-psd-renderer/cli';
import { createPhotoCraftRenderer as wasm, type WasmRendererOptions } from 'ag-psd-renderer/wasm';

async function main() {
	const imageData = { width: 1, height: 1, data: Uint8ClampedArray.of(255, 0, 0, 255) };
	const bytes = writePsdUint8Array({ width: 1, height: 1, imageData, children: [{ imageData }] });
	const psd: Psd = readPsd(bytes, { useRawData: true });
	const layer = psd.children![0];
	const options: RenderOptions = { document: psd, crop: 'bounds' };
	const renderer: PsdRenderer = createRenderer(async req => {
		assert.equal(req.layer, layer);
		const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAABmJLR0QA/wD/AP+gvaeTAAAAC0lEQVQImWNgAAIAAAUAAWJVMogAAAAASUVORK5CYII=', 'base64');
		return { width: 1, height: 1, format: 'png', data };
	});
	const output: RenderResult = await renderer.render(layer, options);
	assert.deepEqual([output.width, output.height, output.format, output.data[0]], [1, 1, 'png', 137]);
	assert.deepEqual(Object.keys(renderer), ['render']);
	await renderer.render(layer, { crop: 'content' });
	await renderer.render(layer, { crop: { left: 0, top: 0, right: 1, bottom: 1 } });
	await renderer.render(layer, { crop: { x: 0, y: 0, width: 1, height: 1 } });
	if (layer.mask) await renderer.render(layer.mask);
	if (layer.placedLayer) await renderer.render(layer.placedLayer);
	assert.equal('render' in psd || 'render' in layer, false);
	const config: PhotoCraftRendererOptions = { executablePath: process.env.PHOTOCRAFT_CLI };
	const local = cli(config);
	await assert.rejects(local.render({ ...layer }, { document: psd }), (e: unknown) =>
		e instanceof RenderError && e.code === 'INVALID_TARGET');
	await assert.rejects(wasm({ wasm: new Uint8Array() }), { code: 'WASM_INIT_FAILED' });
	if (!process.argv.includes('--engines')) return;
	for (const name of ['CLI', 'WASM_LITE', 'WASM_WEB']) {
		const path = process.env['PHOTOCRAFT_' + name];
		if (!path) continue;
		const wasmBytes = name === 'CLI' ? undefined : await readFile(path);
		const engine = name === 'CLI' ? local : await wasm({ wasm: wasmBytes! } satisfies WasmRendererOptions);
		if (process.argv.includes('--canvas')) {
			const raw = await engine.render(psd, { format: 'raw' });
			assert.equal(raw.format, 'raw');
			assert.deepEqual([raw.width, raw.height], [1, 1]);
			assert.deepEqual(raw.data, Uint8ClampedArray.of(255, 0, 0, 255));
			const roundTrip = writePsdUint8Array({ width: 1, height: 1, children: [{ imageData: raw }] });
			const decoded = readPsd(roundTrip, { useImageData: true, skipThumbnail: true });
			assert.deepEqual(decoded.children![0].imageData!.data, raw.data);
			console.log(name, 'raw RGBA round trip through ag-psd passed');
			continue;
		}
		const document = await engine.render(psd);
		const isolated = await engine.render(layer, { crop: 'bounds' });
		assert.deepEqual([document.width, document.height, isolated.width, isolated.height], [1, 1, 1, 1]);
		assert.equal(document.format, 'png');
		assert.equal(isolated.format, 'png');
		await writeFile(name + '.png', document.data);
		await writeFile(name + '-layer.png', isolated.data);
		await assert.rejects(engine.render(psd, { scale: 2 }), { code: 'CANVAS_UNAVAILABLE' });
		if (name === 'WASM_LITE' && process.env.PHOTOCRAFT_EXPECT_LITE_FALLBACK === '1') {
			await assert.rejects(engine.render(psd, { format: 'raw' }), { code: 'CANVAS_UNAVAILABLE' });
		} else {
			const raw = await engine.render(psd, { format: 'raw' });
			assert.deepEqual(raw.data, imageData.data);
			assert.deepEqual(await engine.render(layer, { format: 'raw', crop: 'content' }), raw);
			console.log(name, 'rendered raw document and cropped layer without canvas');
		}
	}
}

// Type-check the browser use cases for literals and dynamically selected formats.
export async function browser(renderer: PsdRenderer, psd: Psd, options: RenderOptions) {
	const raw = await renderer.render(psd, { format: 'raw' });
	psd.imageData = raw;
	const pixels = new ImageData(raw.data, raw.width, raw.height);
	const png = await renderer.render(psd);
	const file = new Blob([png.data], { type: 'image/png' });
	const result = await renderer.render(psd, options);
	if (result.format === 'raw') return new ImageData(result.data, result.width, result.height);
	const bytes: Uint8Array = result.data;
	return { pixels, file, bytes };
}
main().catch(error => { console.error(error); process.exitCode = 1; });
