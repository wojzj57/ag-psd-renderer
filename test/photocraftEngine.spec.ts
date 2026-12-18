import { strict as assert } from 'assert';
import { createCanvas } from 'canvas';
import 'ag-psd/initialize-canvas';
import { readPsd, writePsdUint8Array, type Psd } from 'ag-psd';
import { createRenderer, RenderError, type RenderRequest } from '../src/core';
import { createCliRenderer, type CliHost } from '../src/photocraft/cliRuntime';
import { createPhotoCraftRenderer } from '../src/photocraft/cli';
import { createPhotoCraftCallback, type PhotoCraftEngine } from '../src/photocraft/engine';
import { buildFixedInput, serializeTemporary } from '../src/photocraft/isolation';
import { nodePixels } from '../src/photocraft/nodePixels';
import { decodePng as decode, flatRedPsd, pixelPng, solid, textSimple } from './photocraftFixtures';

/** Renders the temporary PSD's own layer pixels into a PNG, so geometry bugs are observable. */
function pixelEngine(log: { converts: { width: number; height: number; step: string; }[]; pixels: number; }) {
	const engine: PhotoCraftEngine = {
		async query() { return [0, 0, 1, 1]; },
		async convert(bytes, width, height, step) {
			log.converts.push({ width, height, step });
			const doc = readPsd(bytes, { useImageData: true, skipThumbnail: true });
			const canvas = createCanvas(width, height);
			const ctx = canvas.getContext('2d')!;
			const walk = (layers: readonly any[] | undefined) => {
				for (const layer of layers ?? []) {
					if (layer.imageData) {
						const tmp = createCanvas(layer.imageData.width, layer.imageData.height);
						tmp.getContext('2d')!.putImageData(layer.imageData, 0, 0);
						ctx.drawImage(tmp as any, layer.left ?? 0, layer.top ?? 0);
					}
					walk(layer.children);
				}
			};
			walk(doc.children);
			return new Uint8Array(canvas.toBuffer());
		},
		async pixels() { log.pixels++; return nodePixels(); },
	};
	return engine;
}

function offCanvasLayer(): Psd {
	return readPsd(writePsdUint8Array({
		width: 100, height: 100, imageData: solid(100, 100, 0, 0, 0, 0),
		children: [{ name: 'off', left: -20, top: -10, right: 20, bottom: 10, imageData: solid(40, 20, 1, 2, 3) }],
	}), { useImageData: true });
}

describe('PhotoCraft shared engine regressions (simulated engines)', () => {
	it('translates implicit layer, mask and text origins without changing the caller', async () => {
		const renderer = createRenderer(createPhotoCraftCallback(pixelEngine({ converts: [], pixels: 0 })));
		const layer = { imageData: solid(3, 2, 1, 2, 3) };
		assert.deepEqual(decode(await renderer.render(layer)), layer.imageData);
		assert.deepEqual(layer, { imageData: solid(3, 2, 1, 2, 3) });

		const source = { ...layer, left: 2, mask: { imageData: solid(1, 1, 255, 255, 255) }, text: { text: 'A' } };
		const inspect = createRenderer(async request => {
			const bytes = serializeTemporary(buildFixedInput(request), [-4, -5, 12, 11]);
			const [copy] = readPsd(bytes, { useImageData: true }).children!;
			assert.deepEqual([copy.left, copy.top, copy.mask?.left, copy.mask?.top], [6, 5, 4, 5]);
			assert.deepEqual(copy.text?.transform, [1, 0, 0, 1, 4, 5]);
			return pixelPng;
		});
		await inspect.render(source);
		assert.ok(!('transform' in source.text) && !('left' in source.mask));
	});

	it('scales only the cropped pixels, without sampling adjacent colors', async () => {
		const renderer = createRenderer(createPhotoCraftCallback(pixelEngine({ converts: [], pixels: 0 })));
		const imageData = solid(3, 3, 255, 0, 0);
		imageData.data.set([0, 255, 0, 255], 16);
		const psd = { width: 3, height: 3, children: [{ imageData }] };
		const options = { crop: { x: 1, y: 1, width: 1, height: 1 }, scale: 3 };
		const green = solid(3, 3, 0, 255, 0);
		assert.deepEqual(decode(await renderer.render(psd, options)), green);
		assert.deepEqual(await renderer.render(psd, { ...options, format: 'raw' }), { ...green, format: 'raw' });
	});

	it('uses raw pixels without canvas for RGB and retains PNG decoding for tagged colors and float alpha', async () => {
		const calls: string[] = [];
		const engine = pixelEngine({ converts: [], pixels: 0 });
		const renderer = createRenderer(createPhotoCraftCallback({
			...engine,
			async convertRaw() {
				calls.push('raw');
				return { width: 2, height: 1, data: Uint8ClampedArray.of(0, 0, 0, 0, 23, 42, 99, 1) };
			},
			async convert(_bytes, width, height) {
				calls.push('png');
				return createCanvas(width, height).toBuffer();
			},
			async pixels() {
				calls.push('canvas');
				return nodePixels();
			},
		}));
		const doc = { width: 2, height: 1 };
		const direct = await renderer.render(doc, { format: 'raw', crop: 'content' });
		assert.deepEqual([...direct.data], [23, 42, 99, 1]);
		assert.deepEqual(calls, ['raw']);
		await renderer.render({ ...doc, imageResources: { iccProfile: Uint8Array.of(1) } }, { format: 'raw' });
		await renderer.render({ ...doc, bitsPerChannel: 32 }, { format: 'raw' });
		assert.deepEqual(calls, ['raw', 'png', 'canvas', 'png', 'canvas']);
	});

	it('keeps raw composite pixels when rendering a flat PSD', () => {
		const psd = readPsd(flatRedPsd(), { useRawData: true });
		const request: RenderRequest = { psd, target: psd, path: '(document)', options: { crop: undefined, scale: 1, format: 'png', clipDocument: false }, changes: { changedTextLayers: [], untrackedTextLayers: [] } };
		const input = buildFixedInput(request);
		const restored = readPsd(serializeTemporary(input, [0, 0, 1, 1]), { useImageData: true });
		assert.deepEqual([...restored.imageData!.data], [255, 0, 0, 255]);
	});

	it('preserves raw mask pixels when an edited text bitmap is discarded', async () => {
		const mask = solid(2, 1, 255, 255, 255);
		mask.data.fill(0, 0, 3);
		const bytes = writePsdUint8Array({ width: 2, height: 1, children: [{
			text: { text: 'A' }, imageData: solid(2, 1, 30, 30, 30),
			mask: { left: 0, top: 0, right: 2, bottom: 1, imageData: mask },
		}] });
		const psd = readPsd(bytes, { useRawData: true });
		const engine = pixelEngine({ converts: [], pixels: 0 });
		let conversions = 0;
		const renderer = createRenderer(createPhotoCraftCallback({
			...engine,
			async convert(...args) {
				const layer = readPsd(args[0], { useImageData: true }).children![0];
				assert.deepEqual(layer.mask?.imageData?.data, mask.data);
				conversions++;
				return engine.convert(...args);
			},
		}));
		const warnings: string[] = [];
		await renderer.render(psd, { onWarning: warning => warnings.push(warning.code) });
		assert.deepEqual(warnings, ['UNTRACKED_TEXT_BITMAP']);
		psd.children![0].text!.text = 'B';
		await renderer.render(psd);
		assert.equal(conversions, 2);
	});

	it('keeps the call-time layer and document bounds across an await', async () => {
		const psd = offCanvasLayer();
		const layer = psd.children![0];
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const engine = pixelEngine({ converts: [], pixels: 0 });
		const delayed: PhotoCraftEngine = { ...engine, async convert(...args) { await gate; return engine.convert(...args); } };
		const renderer = createRenderer(createPhotoCraftCallback(delayed));
		const pending = renderer.render(layer, { document: psd, crop: 'bounds', clipDocument: true });
		psd.width = 5;
		layer.right = 100;
		release();
		const result = decode(await pending);
		assert.deepEqual([result.width, result.height], [20, 10]);
	});

	it('copies selected pixels once across conversions and skips siblings and the composite', () => {
		const copied: string[] = [];
		class CopyProbe extends Uint8ClampedArray {
			label = '';
			slice(start?: number, end?: number) { copied.push(this.label); return super.slice(start, end); }
		}
		const data = (label: string) => { const bytes = new CopyProbe(4); bytes.label = label; return { width: 1, height: 1, data: bytes }; };
		const layer = { imageData: data('target') };
		const psd: Psd = { width: 1, height: 1, imageData: data('composite'),
			imageResources: { thumbnail: { width: 1, height: 1, data: data('thumbnail').data } } as any,
			children: [layer, { imageData: data('sibling') }] };
		const request: RenderRequest = { psd, target: layer, layer, path: 'target', options: { crop: undefined, scale: 1, format: 'png', clipDocument: false }, changes: { changedTextLayers: [], untrackedTextLayers: [] } };
		const input = buildFixedInput(request);
		serializeTemporary(input, [-32, -32, 33, 33]);
		serializeTemporary(input, [-64, -64, 65, 65]);
		assert.deepEqual(copied, ['target']);
		assert.equal(input.doc.children!.length, 1);
	});

	it(`crop 'bounds' keeps the whole current layer rectangle with negative coordinates`, async () => {
		const psd = offCanvasLayer();
		const log = { converts: [] as { width: number; height: number; step: string; }[], pixels: 0 };
		const renderer = createRenderer(createPhotoCraftCallback(pixelEngine(log)));
		const png = await renderer.render(psd.children![0], { crop: 'bounds' });
		const out = decode(png);
		assert.deepEqual([out.width, out.height], [40, 20]);
		assert.deepEqual([...out.data.slice(0, 4)], [1, 2, 3, 255]);
		assert.deepEqual(log.converts.map(c => [c.width, c.height]), [[40, 20]]);
		assert.equal(log.pixels, 0);
		const clipped = decode(await renderer.render(psd.children![0], { document: psd, crop: 'bounds', clipDocument: true }));
		assert.deepEqual([clipped.width, clipped.height], [20, 10]);
		assert.equal(log.pixels, 1);
	});

	it('does not load pixel processing when a whole document only needs a structural check', async () => {
		const psd = readPsd(writePsdUint8Array({
			width: 4, height: 2, imageData: solid(4, 2, 1, 2, 3), children: [{ imageData: solid(4, 2, 1, 2, 3) }],
		}), { useImageData: true });
		const engine: PhotoCraftEngine = {
			async query() { return [0, 0, 1, 1]; },
			async convert(_bytes, width, height) {
				const canvas = createCanvas(width, height);
				return new Uint8Array(canvas.toBuffer());
			},
			async pixels() { throw new Error('canvas must not be needed'); },
		};
		const renderer = createRenderer(createPhotoCraftCallback(engine));
		// clipDocument has no effect on document targets, so no re-encode is needed.
		const result = await renderer.render(psd);
		assert.deepEqual([result.width, result.height, result.data[0]], [4, 2, 137]);
		assert.equal((await renderer.render(psd, { clipDocument: true })).data[0], 137);
		assert.deepEqual(await renderer.render(psd, { crop: { x: -1, y: 0, width: 5, height: 2 } }), result);
		assert.deepEqual(await renderer.render(psd.children![0], { crop: 'bounds', clipDocument: true }), result);
		await assert.rejects(renderer.render(psd, { crop: { x: 1, y: 0, width: 1, height: 1 } }), /canvas must not be needed/);
		await assert.rejects(renderer.render(psd, { scale: 2 }), /canvas must not be needed/);
	});

	it('re-checks an extent-dependent render with a second conversion before accepting it', async () => {
		const psd = readPsd(textSimple(), { useImageData: true, skipThumbnail: true });
		const layer = psd.children![0];
		layer.text!.text = 'A VERY LONG NEW TEXT';
		delete layer.imageData;
		delete layer.rawData;
		delete layer.canvas;
		let converts = 0;
		let firstOrigin: [number, number] | undefined;
		const engine: PhotoCraftEngine = {
			async query() { return [54, 38, 1472, 75]; },
			async convert(_bytes, width, height) {
				converts++;
				// The first window is Q + INITIAL_MARGIN; later ones add margin to that origin.
				const ox = 54 - 32 * Math.pow(2, converts - 1);
				const oy = 38 - 32 * Math.pow(2, converts - 1);
				firstOrigin ??= [ox, oy];
				const canvas = createCanvas(width, height);
				const ctx = canvas.getContext('2d')!;
				ctx.fillStyle = 'rgba(1,2,3,1)';
				// A fixed document-coordinate pixel: identical V and overlap in every window.
				ctx.fillRect(60 - ox, 50 - oy, 2, 2);
				return new Uint8Array(canvas.toBuffer());
			},
			async pixels() { return nodePixels(); },
		};
		await createRenderer(createPhotoCraftCallback(engine)).render(layer, { document: psd });
		assert.equal(converts, 2, 'a margin-dependent extent must be confirmed by an expanded second conversion');
	});

	it('keeps the primary error and attaches clean-up diagnostics when both fail', async () => {
		const host: CliHost = {
			async tempDir() { return 'fake'; },
			async cleanup() { throw new Error('cleanup boom'); },
			async run() {
				const e: any = new Error('cli failed');
				e.code = 7; e.stderr = Buffer.from('bad');
				throw new RenderError('CLI_FAILED', 'PhotoCraft CLI failed during convert:1', e,
					{ step: 'convert:1', exitCode: 7 });
			},
			async write() { /* ok */ },
			async read() { return new Uint8Array([1]); },
			join: (dir, name) => `${dir}/${name}`,
			maxQueryBytes: 1024,
		};
		await assert.rejects(createCliRenderer(host).render({ width: 1, height: 1 }), (e: any) => {
			assert.equal(e.code, 'CLI_FAILED');
			assert.equal(e.diagnostics?.step, 'convert:1');
			assert.equal(e.diagnostics?.exitCode, 7);
			assert.match(String(e.diagnostics?.cleanupError), /cleanup boom/);
			return true;
		});
	});

	it('classifies an object with an invalid document size as INVALID_TARGET', async () => {
		await assert.rejects(createRenderer(async () => assert.fail('invalid target reached the engine')).render({ name: 'x', width: 20 } as any),
			{ code: 'INVALID_TARGET' });
	});
});

describe('PhotoCraft real CLI regressions', () => {
	const CLI = process.env.PHOTOCRAFT_CLI;
	const withCli = CLI ? it : it.skip;
	let r: ReturnType<typeof createPhotoCraftRenderer>;
	beforeEach(() => { r = createPhotoCraftRenderer({ executablePath: CLI }); });

	withCli(`crop 'bounds' with negative coordinates returns the full 40x20 window`, async () => {
		const psd = offCanvasLayer();
		const png = await r.render(psd.children![0], { crop: 'bounds' });
		const out = decode(png);
		assert.deepEqual([out.width, out.height], [40, 20]);
		assert.deepEqual([...out.data.slice(0, 4)], [1, 2, 3, 255]);
		assert.deepEqual([...out.data.slice((19 * 40 + 39) * 4, (19 * 40 + 39) * 4 + 4)], [1, 2, 3, 255]);
	});
});




