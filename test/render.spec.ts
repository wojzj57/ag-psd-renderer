import { strict as assert } from 'node:assert';
import 'ag-psd/initialize-canvas.js';
import { readPsd, writePsdBuffer, type Layer, type Psd } from 'ag-psd';
import { createRenderer, RenderError, type RenderRequest, type RenderOptions, type RenderResult } from '../src';
import { buildFixedInput, serializeTemporary } from '../src/photocraft/isolation';
import { reportUntrackedTextWarnings } from '../src/core';
import { pixelPng, solid } from './photocraftFixtures';

function sample(): Psd {
	return {
		width: 2, height: 1, imageData: solid(2, 1, 42, 42, 42),
		children: [
			{ name: 'same', imageData: solid(1, 1, 13, 13, 13) },
			{ name: 'group', children: [
				{ name: 'same', text: { text: 'OLD', style: { fontSize: 12 } }, imageData: solid(1, 1, 70, 70, 70) },
			] },
		],
	};
}

function recorder() {
	const calls: RenderRequest[] = [];
	const renderer = createRenderer(async request => {
		calls.push(request);
		return pixelPng;
	});
	return { calls, renderer };
}

describe('standalone renderer', () => {
	for (const mode of ['canvas', 'imageData', 'rawData'] as const) {
		it('accepts plain public read results with ' + mode + ' and never installs methods', async () => {
			const { calls, renderer } = recorder();
			const psd = readPsd(writePsdBuffer(sample()), { useImageData: mode === 'imageData', useRawData: mode === 'rawData' });
			const target = psd.children![1].children![0];
			const before = writePsdBuffer(psd);
			assert.deepEqual(Object.keys(renderer), ['render']);
			await renderer.render(psd);
			await renderer.render(target, { scale: 2, format: 'png', clipDocument: true });
			assert.equal(calls[0].layer, undefined);
			assert.equal(calls[0].path, '(document)');
			assert.equal(calls[1].target, target);
			assert.equal(calls[1].layer, target);
			assert.equal(calls[1].psd, psd);
			assert.equal(calls[1].path, 'group / same');
			assert.equal(calls[1].options.scale, 2);
			assert.equal(calls[1].options.clipDocument, true);
			assert.ok(target[mode]);
			assert.ok(!('render' in psd) && !('render' in target));
			assert.deepEqual(writePsdBuffer(psd), before);
		});
	}

	it('compares nested text to the first render even when switching between layer and document', async () => {
		const a = recorder(), b = recorder();
		const psd = sample();
		const text = psd.children![1].children![0];
		const pending = a.renderer.render(text);
		text.text!.style!.fontSize = 20;
		await a.renderer.render(psd);
		await pending;
		assert.deepEqual(a.calls[0].changes.untrackedTextLayers, [text]);
		assert.deepEqual(a.calls[1].changes.changedTextLayers, [text]);
		await b.renderer.render(psd);
		assert.deepEqual(b.calls[0].changes.untrackedTextLayers, [text]);
		text.text = { style: { fontSize: 12 }, text: 'OLD' };
		await a.renderer.render(psd);
		await b.renderer.render(text);
		assert.deepEqual(a.calls[2].changes.changedTextLayers, []);
		assert.deepEqual(b.calls[1].changes.changedTextLayers, [text]);
		delete text.text;
		await a.renderer.render(psd);
		assert.deepEqual(a.calls[3].changes.changedTextLayers, []);
	});

	it('distinguishes a document emptied after its first render from a flat input', async () => {
		const { renderer, calls } = recorder();
		const layered = sample();
		await renderer.render(layered);
		delete layered.children;
		await renderer.render(layered);
		await renderer.render({ ...layered });
		assert.equal(buildFixedInput(calls[1]).compositeSource, 'transparent-layer');
		assert.equal(buildFixedInput(calls[2]).compositeSource, 'flat');
	});

	it('resolves by current identity after regrouping, including newly inserted and cloned layers', async () => {
		const { calls, renderer } = recorder();
		const psd = sample();
		await renderer.render(psd);
		calls.length = 0;
		const [first, group] = psd.children!;
		psd.children = [group];
		group.children!.unshift(first);
		await renderer.render(first);
		assert.equal(calls[0].path, 'group / same');
		const copy = structuredClone(group.children![1]);
		psd.children.push(copy);
		await renderer.render(copy, { document: psd });
		assert.deepEqual(calls[1].changes.untrackedTextLayers, [copy]);
		await renderer.render(group);
		assert.deepEqual(calls[2].changes.untrackedTextLayers, []);
		psd.children.pop();
		await assert.rejects(renderer.render(copy), { code: 'INVALID_TARGET' });
		await assert.rejects(renderer.render(first, { document: sample() }), { code: 'INVALID_TARGET' });
	});

	it('accepts self-contained untracked layers and requires a document for clipping', async () => {
		const { calls, renderer } = recorder();
		const psd = sample();
		const layer = psd.children![0];
		await renderer.render(layer);
		assert.equal(calls[0].layer, layer);
		await assert.rejects(renderer.render(layer, { clipDocument: true }), { code: 'INVALID_OPTIONS' });
		await renderer.render(layer, { document: psd, clipDocument: true });
		assert.equal(calls[1].psd, psd);
	});

	it('rejects shared or cyclic trees before rendering', async () => {
		const { calls, renderer } = recorder();
		const psd = sample();
		const group = psd.children![1];
		group.children!.push(group);
		await assert.rejects(renderer.render(psd), { code: 'INVALID_TARGET' });
		group.children = [psd.children![0]];
		await assert.rejects(renderer.render(group, { document: psd }), { code: 'INVALID_TARGET' });
		assert.equal(calls.length, 0);
	});

	it('rejects cyclic text without committing partial baselines, but accepts shared styles', async () => {
		const { calls, renderer } = recorder();
		const style = { fontSize: 14 };
		const a = { text: { text: 'A', style } };
		const b = { text: { text: 'B', style } };
		const doc = { width: 1, height: 1, children: [a, b] };
		Object.assign(b.text, { cycle: [b.text] });
		await assert.rejects(renderer.render(doc), { code: 'INVALID_TARGET' });
		assert.equal(calls.length, 0);
		b.text = { text: 'B', style };
		await renderer.render(doc);
		assert.deepEqual(calls[0].changes.untrackedTextLayers, [a, b]);
	});

	it('validates options and rejects the old layer selector instead of rendering the document', async () => {
		const { calls, renderer } = recorder();
		const psd = sample();
		for (const bad of [
			{ scale: 0 }, { scale: Infinity }, { clipDocument: 'yes' }, { format: 'jpg' }, { layer: psd.children![0] },
			{ onWarning: 1 }, { crop: { left: 0, top: 0, right: 10, bottom: 10.5 } },
			{ crop: { left: 0, top: 0, right: 0, bottom: 10 } }, { crop: 'other' }, { bounds: 'layer' }, { crop: 'layer' },
			{ crop: { x: 1, y: 1, width: 0, height: 3 } }, { crop: { x: 1, y: 1, width: 3 } },
			{ crop: { x: 0.5, y: 0, width: 1, height: 1 } },
			{ crop: { x: 0, y: 0, width: 1, height: 1, left: 0, right: 1, top: 0, bottom: 1 } },
			{ crop: { x: Number.MAX_SAFE_INTEGER, y: 0, width: 1, height: 2 } },
			{ document: null }, { document: [] }, null, [],
		]) await assert.rejects(renderer.render(psd, bad as RenderOptions), { code: 'INVALID_OPTIONS' });
		await assert.rejects(renderer.render(null as unknown as Layer), { code: 'INVALID_TARGET' });
		assert.equal(calls.length, 0);
	});

	it('only warns for cached text in the selected subtree and preserves warning errors', async () => {
		const psd = sample();
		const group = psd.children![1];
		group.children!.push({ text: { text: 'uncached' } });
		const warnings: Layer[] = [];
		const renderer = createRenderer(async request => {
			reportUntrackedTextWarnings(request.changes.untrackedTextLayers, request.options);
			return pixelPng;
		});
		const onWarning: RenderOptions['onWarning'] = warning => {
			assert.equal(warning.code, 'UNTRACKED_TEXT_BITMAP');
			warnings.push(warning.layer);
		};
		await renderer.render(psd.children![0], { document: psd, onWarning });
		await renderer.render(group, { onWarning });
		await renderer.render(group, { onWarning });
		assert.deepEqual(warnings, [group.children![0]]);
		await assert.rejects(renderer.render(structuredClone(group), { onWarning() { throw Error('warn'); } }), /warn/);
	});

	it('normalizes and snapshots either crop rectangle in document coordinates', async () => {
		const { calls, renderer } = recorder();
		const psd = sample();
		const edges = { left: -10, top: -20, right: 25, bottom: 10 };
		const first = renderer.render(psd, { crop: edges });
		edges.left = 5;
		await first;
		await renderer.render(psd, { crop: { x: -10, y: -20, width: 35, height: 30 } });
		assert.deepEqual(calls[0].options.crop, { left: -10, top: -20, right: 25, bottom: 10 });
		assert.deepEqual(calls[1].options.crop, calls[0].options.crop);
	});

	it('snapshots Buffer-backed pixel and linked file data before the caller can reuse it', async () => {
		const pixels = Buffer.from([31, 2, 3, 255]);
		const layer = { imageData: { width: 1, height: 1, data: pixels } };
		const psd = { width: 1, height: 1, children: [layer], linkedFiles: [{ name: 'a', id: 'x', data: pixels }] };
		const { renderer, calls } = recorder();
		await renderer.render(psd);
		const input = buildFixedInput(calls[0]);
		pixels.fill(0);
		assert.deepEqual([...input.doc.children![0].imageData!.data], [31, 2, 3, 255]);
		assert.deepEqual([...input.doc.linkedFiles![0].data!], [31, 2, 3, 255]);
	});

	it('rejects invalid output, isolates callback buffers and propagates callback failures', async () => {
		const psd = sample();
		const boom = new Error('boom');
		await assert.rejects(createRenderer(() => { throw boom; }).render(psd), boom);
		const bytes = Buffer.from(pixelPng.data);
		const renderer = createRenderer(async () => ({ width: 1, height: 1, format: 'png', data: bytes }));
		const [one, two] = await Promise.all([renderer.render(psd), renderer.render(psd)]);
		one.data[0] = 0;
		assert.equal(bytes[0], 137);
		assert.equal(two.data[0], 137);
		await assert.rejects(renderer.render(psd, { format: 'raw' }), { code: 'INVALID_OUTPUT' });
		for (const bad of [
			{}, { ...two, width: 0 }, { ...two, height: 1.5 }, { ...two, data: new Uint8Array() },
			{ ...two, width: 2 }, { ...two, data: Uint8Array.of(137) }, { ...two, data: bytes.subarray(0, -1) },
			{ ...two, data: Buffer.concat([bytes.subarray(0, 33), bytes.subarray(8)]) },
			{ ...two, format: 'raw', data: new Uint8ClampedArray(3) }, { ...two, format: 'raw', data: new Uint8Array(4) },
		]) {
			const invalid = createRenderer(async () => bad as RenderResult);
			await assert.rejects(invalid.render(psd, { format: 'format' in bad ? bad.format as 'png' | 'raw' : 'png' }),
				e => e instanceof RenderError && e.code === 'INVALID_OUTPUT');
		}
	});

	it('returns independent, tightly packed raw data even when a custom engine reuses a subarray', async () => {
		const shared = Uint8ClampedArray.of(99, 10, 20, 30, 40, 99);
		const renderer = createRenderer(async ({ options }) => {
			assert.equal(options.format, 'raw');
			return { width: 1, height: 1, format: 'raw', data: shared.subarray(1, 5) };
		});
		const first = await renderer.render(sample(), { format: 'raw' });
		assert.equal(first.data.buffer.byteLength, 4);
		first.data[0] = 0;
		const second = await renderer.render(sample(), { format: 'raw' });
		assert.deepEqual([...second.data], [10, 20, 30, 40]);
		assert.equal(shared[1], 10);
	});

	it('bounds allocations and wraps temporary PSD writer failures', async () => {
		const { renderer, calls } = recorder();
		await renderer.render({ width: 1, height: 1, bitsPerChannel: 5 });
		const input = buildFixedInput(calls[0]);
		assert.throws(() => serializeTemporary(input, [0, 0, 1, 1]), { code: 'PSD_WRITE_FAILED' });
		assert.throws(() => serializeTemporary(input, [0, 0, 30001, 1]), { code: 'RENDER_LIMIT' });
	});

	it('retains the raw channel depth of children inside a standalone group', async () => {
		const data = Uint16Array.of(32768, 16384, 49152, 65535);
		const raw = readPsd(writePsdBuffer({
			width: 1, height: 1, bitsPerChannel: 16,
			children: [{ imageData: { width: 1, height: 1, data } }],
		}), { useRawData: true });
		const { renderer, calls } = recorder();
		const group = { children: raw.children! };
		await renderer.render(group);
		const input = buildFixedInput(calls[0]);
		const encoded = serializeTemporary(input, [0, 0, 1, 1]);
		const decoded = readPsd(encoded, { useImageData: true });
		assert.equal(decoded.bitsPerChannel, 16);
		assert.deepEqual(decoded.children![0].children![0].imageData!.data, data);
		group.children.push(readPsd(writePsdBuffer(sample()), { useRawData: true }).children![0]);
		await assert.rejects(renderer.render(group), { code: 'INVALID_TARGET' });
	});
});
