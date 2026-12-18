import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { createCanvas } from 'canvas';
import 'ag-psd/initialize-canvas.js';
import { readPsd, writePsdUint8Array, type Layer, type Psd } from 'ag-psd';
import { createRenderer, type PsdRenderer } from '../src';
import { createPhotoCraftRenderer as cli } from '../src/photocraft/cli';
import { buildFixedInput } from '../src/photocraft/isolation';
import { createPhotoCraftRenderer as wasm } from '../src/wasm';
import { decodePng, pixelPng, solid } from './photocraftFixtures';

function mask(mid: number) {
	const data = Uint8ClampedArray.of(0, 0, 0, 255, mid, mid, mid, 255, 255, 255, 255, 255);
	return { left: -1, top: 0, right: 2, bottom: 1, defaultColor: 0, imageData: { width: 3, height: 1, data } };
}

function masks() {
	return writePsdUint8Array({ width: 3, height: 1, children: [{
		imageData: solid(3, 1, 42, 12, 80), mask: mask(127), realMask: mask(63),
	}] });
}

function smartDocument(): Psd {
	const id = '00000000-0000-0000-0000-000000000001';
	const image = createCanvas(2, 2);
	const ctx = image.getContext('2d');
	ctx.fillStyle = 'red';
	ctx.fillRect(0, 0, 2, 2);
	const bytes = writePsdUint8Array({
		width: 10, height: 10,
		children: [
			{ imageData: solid(10, 10, 0, 0, 255) },
			{
				name: 'smart', hidden: true, left: 4, top: 2, imageData: solid(2, 2, 255, 0, 0),
				placedLayer: { id, type: 'raster', width: 2, height: 2, transform: [4, 2, 6, 2, 6, 4, 4, 4] },
			},
		],
		linkedFiles: [{ name: 'red.png', id, type: 'png ', data: image.toBuffer() }],
	});
	return readPsd(bytes, { useRawData: true });
}

describe('direct masks and smart objects', () => {
	it('resolves a placed object by identity, including when dimensions resemble a document', async () => {
		const doc = smartDocument();
		const owner = doc.children![1];
		const object = owner.placedLayer!;
		const r = createRenderer(async request => {
			assert.equal(request.target, object);
			assert.equal(request.layer, owner);
			assert.equal(request.psd, doc);
			assert.deepEqual(buildFixedInput(request).doc.linkedFiles, doc.linkedFiles);
			return pixelPng;
		});
		await assert.rejects(r.render(object), { code: 'INVALID_TARGET' });
		await r.render(object, { document: doc });
		await assert.rejects(r.render({ ...object }, { document: doc }), { code: 'INVALID_TARGET' });
		delete owner.placedLayer;
		await assert.rejects(r.render(object), { code: 'INVALID_TARGET' });
	});

	it('checks raw mask dimensions before decoding and skips unrelated text', async () => {
		const r = createRenderer(async request => {
			assert.equal(request.changes.untrackedTextLayers.length, 0);
			buildFixedInput(request);
			return pixelPng;
		});
		const doc = readPsd(masks(), { useRawData: true });
		const owner = doc.children![0];
		owner.text = { text: 'unrelated' };
		owner.mask!.right = 99999999;
		await assert.rejects(r.render(owner.mask!, { document: doc }), { code: 'RENDER_LIMIT' });
		await r.render(owner.realMask!, { document: doc });
	});

	it('preserves fractional placed corners and rounds only the temporary canvas', async () => {
		const doc = smartDocument();
		const object = doc.children![1].placedLayer!;
		object.transform = object.transform.map(n => n + 0.25);
		const r = createRenderer(async request => {
			const input = buildFixedInput(request);
			assert.ok(input.knownExtent?.every(Number.isSafeInteger));
			assert.deepEqual(input.doc.children![0].placedLayer!.transform, object.transform);
			return pixelPng;
		});
		await r.render(object, { document: doc });
	});
});

for (const name of ['CLI', 'WASM_LITE', 'WASM_WEB']) {
	const path = process.env['PHOTOCRAFT_' + name];
	(path ? describe : describe.skip)(name + ' direct targets', function () {
		let renderer: PsdRenderer;
		before(async () => {
			renderer = name === 'CLI' ? cli({ executablePath: path }) : await wasm({ wasm: await readFile(path!) });
		});

		it('preserves low-alpha RGB without a PNG or canvas round trip where supported', async function () {
			if (name === 'WASM_LITE' && process.env.PHOTOCRAFT_EXPECT_LITE_FALLBACK === '1') this.skip();
			const data = Uint8ClampedArray.of(90, 10, 30, 127, 7, 11, 53, 1, 0, 100, 200, 255);
			const imageData = { width: 3, height: 1, data };
			const psd = { width: 3, height: 1, children: [{ imageData }] };
			const result = await renderer.render(psd, { format: 'raw' });
			assert.deepEqual(result, { format: 'raw', ...imageData });
			const cropped = await renderer.render(psd, { format: 'raw', crop: { x: 1, y: 0, width: 1, height: 1 } });
			assert.deepEqual([...cropped.data], [7, 11, 53, 1]);
			const high = Uint16Array.of(12345, 23456, 39500, 32767, 63535, 512, 32767, 65535, 140, 600, 65440, 128);
			const raw16 = await renderer.render({
				width: 3, height: 1, bitsPerChannel: 16, children: [{ imageData: { ...imageData, data: high } }],
			}, { format: 'raw' });
			assert.deepEqual(raw16.data, Uint8ClampedArray.from(high, value => value >>> 8));
		});

		it('renders decoded and raw masks, with live document clipping and scaling', async () => {
			const bytes = masks();
			const decoded = readPsd(bytes, { useImageData: true });
			const direct = decodePng(await renderer.render(decoded.children![0].mask!));
			assert.deepEqual(direct.data, mask(127).imageData.data);
			const padded = decoded.children![0].mask!;
			padded.right = 3;
			const preview = decodePng(await renderer.render(padded, { crop: 'bounds' }));
			assert.deepEqual([preview.width, preview.height], [4, 1]);
			assert.deepEqual([...preview.data.slice(-4)], [0, 0, 0, 0]);
			const doc = readPsd(bytes, { useRawData: true });
			const owner = doc.children![0];
			await assert.rejects(renderer.render(owner.mask!), { code: 'INVALID_TARGET' });
			const original = bytes.slice();
			const a = decodePng(await renderer.render(owner.mask!, { document: doc, clipDocument: true }));
			assert.deepEqual(a.data, mask(127).imageData.data.slice(4));
			const b = decodePng(await renderer.render(owner.realMask!, { crop: 'bounds' }));
			assert.deepEqual(b.data, mask(63).imageData.data);
			const scaled = decodePng(await renderer.render(owner.realMask!, { scale: 2 }));
			assert.deepEqual([scaled.width, scaled.height], [6, 2]);
			const raw = await renderer.render(owner.realMask!, { format: 'raw', scale: 2 });
			assert.deepEqual(raw, { format: 'raw', ...scaled });
			assert.deepEqual(bytes, original);
			assert.equal(owner.mask!.imageData, undefined);
		});

		it('uses an edited mask on a raw layer without changing the original channels', async () => {
			const bytes = writePsdUint8Array({ width: 2, height: 1, children: [{
				imageData: solid(2, 1, 255, 255, 255),
				mask: { left: 0, top: 0, right: 2, bottom: 1, imageData: solid(2, 1, 255, 255, 255) },
			}] });
			const doc = readPsd(bytes, { useRawData: true });
			const layer = doc.children![0];
			const original = bytes.slice();
			layer.mask!.imageData = solid(2, 1, 128, 128, 128);
			const result = await renderer.render(doc, { format: 'raw' });
			assert.deepEqual(result.data, solid(2, 1, 255, 255, 255, 128).data);
			assert.equal(layer.imageData, undefined);
			assert.ok(layer.rawData);
			assert.deepEqual(bytes, original);
			delete layer.mask!.imageData;
			assert.deepEqual((await renderer.render(doc, { format: 'raw' })).data, solid(2, 1, 255, 255, 255).data);
		});

		it('renders a hidden placed object as its isolated appearance, preserving its source', async () => {
			const doc = smartDocument();
			const owner = doc.children![1];
			const object = owner.placedLayer!;
			const before = writePsdUint8Array(doc);
			const placed = decodePng(await renderer.render(object, { document: doc }));
			assert.deepEqual([placed.width, placed.height], [2, 2]);
			assert.deepEqual(placed.data, solid(2, 2, 255, 0, 0).data);
			assert.deepEqual(await renderer.render(object, { format: 'raw' }), { format: 'raw', ...placed });
			assert.deepEqual(decodePng(await renderer.render(owner)).data, placed.data);
			assert.equal(owner.hidden, true);
			assert.deepEqual(writePsdUint8Array(doc), before);
		});

		it('renders a standalone layer and group without previously seeing their parent', async () => {
			const layer = { left: -8, top: -9, imageData: solid(2, 3, 1, 2, 3) };
			assert.deepEqual(decodePng(await renderer.render({ imageData: layer.imageData })), layer.imageData);
			assert.deepEqual(decodePng(await renderer.render(layer)).data, layer.imageData.data);
			assert.deepEqual(decodePng(await renderer.render({ children: [layer] })).data, layer.imageData.data);
			const raw = await renderer.render({ children: [layer] }, { format: 'raw' });
			assert.deepEqual(raw, { format: 'raw', ...layer.imageData });
			raw.data.fill(0);
			assert.deepEqual(layer.imageData, solid(2, 3, 1, 2, 3));
		});

		it('includes a detached group shadow beyond the first two expansion margins', async () => {
			const group: Layer = {
				children: [{ left: 170, top: 170, imageData: solid(3, 3, 255, 255, 255) }],
				effects: { dropShadow: [{
					enabled: true, present: true, opacity: 1, angle: 0, useGlobalLight: false, blendMode: 'multiply',
					distance: { units: 'Pixels', value: 100 }, color: { r: 0, g: 0, b: 0 },
				}] },
			};
			const reference = await renderer.render({ width: 400, height: 400, children: [group] }, { format: 'raw', crop: 'content' });
			assert.ok(reference.width > 100);
			assert.deepEqual(await renderer.render(group, { format: 'raw' }), reference);
		});

		it('resolves content, bounds and both rectangular crops on a padded layer', async () => {
			const imageData = solid(100, 80, 0, 0, 0, 0);
			for (let y = 20; y < 60; y++) for (let x = 20; x < 80; x++) {
				imageData.data.set([x, y, 42, 255], (y * 100 + x) * 4);
			}
			const layer = { left: -10, top: -10, right: 90, bottom: 70, imageData };
			const full = decodePng(await renderer.render(layer, { crop: 'bounds' }));
			assert.deepEqual([full.width, full.height], [100, 80]);
			assert.deepEqual(full.data, imageData.data);
			const tight = decodePng(await renderer.render(layer, { crop: 'content' }));
			assert.deepEqual([tight.width, tight.height], [60, 40]);
			assert.deepEqual(decodePng(await renderer.render(layer)), tight);
			// Content occupies [10, 70) x [10, 50) in document coordinates.
			const a = decodePng(await renderer.render(layer, { crop: { left: -5, top: 30, right: 45, bottom: 90 } }));
			const b = decodePng(await renderer.render(layer, { crop: { x: -5, y: 30, width: 50, height: 60 } }));
			assert.deepEqual(a, b);
			assert.deepEqual([a.width, a.height], [35, 20]);
			assert.deepEqual([...a.data.slice(0, 4)], [20, 40, 42, 255]);
			const raw = await renderer.render(layer, { format: 'raw', crop: { x: -5, y: 30, width: 50, height: 60 } });
			assert.deepEqual(raw, { format: 'raw', ...a });
			await assert.rejects(renderer.render(layer, { crop: { x: 70, y: 10, width: 2, height: 3 } }), { code: 'EMPTY_RENDER' });
		});

		it('allows transparent canvas output but rejects an empty content crop', async () => {
			const doc = { width: 2, height: 3, children: [{ imageData: solid(2, 3, 0, 0, 0, 0) }] };
			const full = decodePng(await renderer.render(doc, { crop: 'bounds' }));
			assert.deepEqual([full.width, full.height], [2, 3]);
			assert.deepEqual(await renderer.render(doc, { format: 'raw' }), { format: 'raw', ...full });
			await assert.rejects(renderer.render(doc, { format: 'raw', crop: 'content' }), { code: 'EMPTY_RENDER' });
			await assert.rejects(renderer.render(doc, { crop: 'content' }), { code: 'EMPTY_RENDER' });
		});
	});
}
