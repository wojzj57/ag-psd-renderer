import { initializeCanvas, readPsd } from 'ag-psd';
import { createPhotoCraftRenderer } from 'ag-psd-renderer/wasm';

// Identical checks run in the main window and in an offline dedicated Worker.
globalThis.runChecks = async ({ engine, directRaw, fixture, textFixture, maskFixture, lowAlphaFixture, wasm, font }) => {
	initializeCanvas((width, height) => new OffscreenCanvas(width, height));
	const originalWasm = wasm.slice();
	const renderer = await createPhotoCraftRenderer({ wasm, ...(font ? { fonts: [font] } : {}) });
	let blockedPngDecodes = 0;
	const renderRaw = async (target, options = {}) => {
		if (!directRaw) return renderer.render(target, { ...options, format: 'raw' });
		const originalCreateImageBitmap = globalThis.createImageBitmap;
		const OriginalBlob = globalThis.Blob;
		globalThis.createImageBitmap = () => {
			blockedPngDecodes++;
			throw Error('Direct raw rendering attempted PNG bitmap decoding');
		};
		globalThis.Blob = class extends OriginalBlob {
			constructor(parts, options) {
				if (options?.type === 'image/png') {
					blockedPngDecodes++;
					throw Error('Direct raw rendering attempted PNG Blob decoding');
				}
				super(parts, options);
			}
		};
		try {
			return await renderer.render(target, { ...options, format: 'raw' });
		} finally {
			globalThis.createImageBitmap = originalCreateImageBitmap;
			globalThis.Blob = OriginalBlob;
		}
	};
	const psd = readPsd(fixture, { useImageData: true, skipThumbnail: true });
	const pixels = async result => {
		if (result.format !== 'png') throw Error('render result format is not PNG');
		if (!(result.data instanceof Uint8Array)) throw Error('render result data is not PNG bytes');
		const bitmap = await createImageBitmap(new Blob([result.data], { type: 'image/png' }));
		try {
			if (result.width !== bitmap.width || result.height !== bitmap.height) throw Error('render result dimensions differ from PNG');
			const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
			const ctx = canvas.getContext('2d', { willReadFrequently: true });
			ctx.drawImage(bitmap, 0, 0);
			return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
		} finally {
			bitmap.close();
		}
	};
	const equalColor = (rgba, color) => rgba.every((v, index) => v === color[index % 4]);
	const checkRaw = (result, width, height, expected) => {
		if (result.format !== 'raw' || result.width !== width || result.height !== height ||
			!(result.data instanceof Uint8ClampedArray) || result.data.length !== width * height * 4 ||
			!result.data.every((value, index) => value === expected[index])) throw Error('raw RGBA result differs');
		const image = new ImageData(result.data, result.width, result.height);
		if (image.data !== result.data) throw Error('ImageData did not reuse the raw buffer');
	};
	if (directRaw) {
		const lowAlpha = readPsd(lowAlphaFixture, { useImageData: true, skipThumbnail: true });
		checkRaw(await renderRaw(lowAlpha), 3, 1,
			new Uint8ClampedArray([90, 10, 30, 127, 7, 11, 53, 1, 0, 100, 200, 255]));
		const high = Uint16Array.of(12345, 23456, 39500, 32767, 63535, 512, 32767, 65535);
		const layer = { imageData: { width: 2, height: 1, data: high } };
		checkRaw(await renderRaw({ width: 2, height: 1, bitsPerChannel: 16, children: [layer] }),
			2, 1, Uint8ClampedArray.from(high, value => value >>> 8));
	}
	const blue = await pixels(await renderer.render(psd));
	let fallbackDecodes = 0;
	if (engine === 'lite') {
		// Hide the PAM marker in a private copy to exercise the real browser
		// decoder, even when every supplied build supports direct raw output.
		const copy = wasm.slice();
		if (directRaw) {
			const marker = new TextEncoder().encode('P7\nWIDTH ');
			const at = copy.findIndex((value, i) => value === marker[0] && marker.every((v, j) => copy[i + j] === v));
			if (at < 0) throw Error('Expected the PAM template');
			copy[at] = 88;
		}
		const fallback = await createPhotoCraftRenderer({ wasm: copy });
		const decode = globalThis.createImageBitmap;
		globalThis.createImageBitmap = (...args) => {
			fallbackDecodes++;
			return decode(...args);
		};
		try {
			checkRaw(await fallback.render(psd, { format: 'raw' }), 12, 8, blue);
			if (!fallbackDecodes) throw Error('Expected PNG fallback decoding');
		} finally {
			globalThis.createImageBitmap = decode;
		}
	}
	const rgb = Uint8ClampedArray.of(255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255);
	const standalone = { imageData: { width: 3, height: 1, data: rgb } };
	const zoom = { crop: { x: 1, y: 0, width: 1, height: 1 }, scale: 3 };
	const green = [0, 255, 0, 255];
	const enlarged = await renderRaw(standalone, zoom);
	if (enlarged.width !== 3 || enlarged.height !== 3 || !equalColor(enlarged.data, green) ||
		!equalColor(await pixels(await renderer.render(standalone, zoom)), green)) throw Error('crop color bleed');
	if (!equalColor(blue, [0, 0, 255, 255])) throw Error('composite pixels');
	checkRaw(await renderRaw(psd), 12, 8, blue);
	psd.children[1].hidden = true;
	const red = await pixels(await renderer.render(psd));
	if (!equalColor(red, [255, 0, 0, 255])) throw Error('visibility edit');
	const layer = await pixels(await renderer.render(psd.children[1]));
	if (!equalColor(layer, [0, 0, 255, 255])) throw Error('isolated hidden layer');
	const byEdges = await pixels(await renderer.render(psd.children[1], {
		crop: { left: 2, top: 1, right: 8, bottom: 5 },
	}));
	const byDimensions = await pixels(await renderer.render(psd.children[1], {
		crop: { x: 2, y: 1, width: 6, height: 4 },
	}));
	if (byEdges.length !== 6 * 4 * 4 || !byEdges.every((value, i) => value === byDimensions[i]) ||
		!equalColor(byEdges, [0, 0, 255, 255])) throw Error('crop rectangle forms differ');
	const rawCrop = await renderRaw(psd.children[1], {
		crop: { x: 2, y: 1, width: 6, height: 4 }, scale: 2,
	});
	const expectedCrop = new Uint8ClampedArray(12 * 8 * 4);
	for (let i = 0; i < expectedCrop.length; i += 4) expectedCrop.set([0, 0, 255, 255], i);
	checkRaw(rawCrop, 12, 8, expectedCrop);
	psd.children.length = 0;
	const clear = await pixels(await renderer.render(psd));
	if (!clear.every((v, index) => index % 4 !== 3 || v === 0)) throw Error('empty layer tree');
	const text = readPsd(textFixture, { useImageData: true });
	const original = await pixels(await renderer.render(text));
	const bitmap = text.children[0].imageData?.data?.slice();
	text.children[0].text.text = 'NEW';
	const edited = await pixels(await renderer.render(text));
	if (original.every((v, i) => v === edited[i])) throw Error('text edit did not change pixels');
	if (bitmap && !bitmap.every((v, i) => v === text.children[0].imageData.data[i])) throw Error('text cache changed');
	text.children[0].text.text = 'OLD';
	const restored = await pixels(await renderer.render(text));
	if (!restored.every((v, i) => v === original[i])) throw Error('text restore changed pixels');
	const masks = readPsd(maskFixture, { useImageData: true });
	const mask = masks.children[0].mask;
	const originalMask = [...mask.imageData.data];
	const maskOutput = await pixels(await renderer.render(mask, { document: masks }));
	const expectedMask = [0, 64, 128, 255].flatMap(value => [value, value, value, 255]);
	if (maskOutput.length !== expectedMask.length || !maskOutput.every((value, index) => value === expectedMask[index])) throw Error('mask output');
	checkRaw(await renderRaw(mask, { document: masks }), 2, 2, new Uint8ClampedArray(expectedMask));
	if (directRaw && blockedPngDecodes !== 0) throw Error('Direct raw rendering decoded a PNG');
	if (wasm.length !== originalWasm.length || !wasm.every((value, index) => value === originalWasm[index])) {
		throw Error('Renderer changed caller-owned WASM bytes');
	}
	if (!originalMask.every((value, index) => value === mask.imageData.data[index])) throw Error('mask source changed');
	return { blue: blue.length, red: red.length, layer: layer.length, crop: byEdges.length, rawBytes: rawCrop.data.length,
		clear: clear.length, editedText: edited.length, mask: [...maskOutput], fontRegistered: !!font, wasmUnchanged: true,
		...(directRaw ? { blockedPngDecodes } : {}), ...(engine === 'lite' ? { fallbackDecodes } : {}) };
};

if (typeof document === 'undefined') {
	globalThis.onmessage = async event => {
		try { postMessage({ value: await globalThis.runChecks(event.data) }); }
		catch (error) { postMessage({ error: String(error.stack || error) }); }
	};
}
