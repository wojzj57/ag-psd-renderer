import { strict as assert } from 'assert';
import { readFile } from 'node:fs/promises';
import { createPhotoCraftRenderer } from '../src/wasm';
import { parseTextBounds } from '../src/wasm/bounds';
import { hasLiteRawPath, leb, patchLiteModule, patchWebModule } from '../src/wasm/patch';
import { createWasmRuntime } from '../src/wasm/runtime';
import { writePsdUint8Array } from 'ag-psd';

const wasmHeader = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);

// A minimal, compilable Lite-shaped wrapper. Repeating its export call
// should make discovery ambiguous, even though either call looks valid.
function liteWrapper(calls: number) {
	const block = (...bytes: number[]) => [...leb(bytes.length), ...bytes];
	const text = (value: string) => block(...new TextEncoder().encode(value));
	const call = [
		0x20, 0, 0x20, 1, 0x41, 0, 0x20, 2, 0x10, 1,
		0x42, 0x7f, 0x21, 3, 0x20, 0, 0x29, 3, 0, 0x42, 0x7f, 0x52, 4, 0x40, 0x0b,
	];
	const wrapper = block(1, 1, 0x7e, ...Array(calls).fill(call).flat(),
		0x41, 0, 0x41, 0, 0x41, 0, 0x41, 0, 0x0b);
	const codec = block(0, 0x20, 2, 0x41, 0xff, 1, 0x71, 0x1a,
		0x41, ...leb(0x52444849), 0x1a, 0x41, ...leb(0x54414449), 0x1a, 0x0b);
	return Uint8Array.of(...wasmHeader,
		1, ...block(2, 0x60, 3, 127, 127, 127, 4, 127, 127, 127, 127, 0x60, 4, 127, 127, 127, 127, 0),
		2, ...block(0), 3, ...block(2, 0, 1), 5, ...block(1, 0, 1),
		7, ...block(1, ...text('engine_render_png'), 0, 0),
		10, ...block(2, ...wrapper, ...codec),
		11, ...block(1, 0, 0x41, 0, 0x0b, ...text('P7\nWIDTH 1\nENDHDR\n')));
}

describe('PhotoCraft web WASM input validation', () => {
	it('only patches a unique Lite export call', () => {
		const single = patchLiteModule(liteWrapper(1));
		assert.ok(single && WebAssembly.validate(single));
		const ambiguous = liteWrapper(2);
		assert.ok(WebAssembly.validate(ambiguous));
		assert.equal(patchLiteModule(ambiguous), undefined);
	});

	it('classifies absent and malformed engine input', async () => {
		for (const value of [undefined, null, {}, { wasm: new Uint8Array(0) }, { wasm: 'binary' }]) {
			await assert.rejects(createPhotoCraftRenderer(value as any), { code: 'WASM_INIT_FAILED' });
		}
		await assert.rejects(createPhotoCraftRenderer({ wasm: Uint8Array.of(1, 2, 3) }), { code: 'WASM_INIT_FAILED' });
		await assert.rejects(createPhotoCraftRenderer({ wasm: wasmHeader }), { code: 'WASM_INIT_FAILED' });
	});

	it('rejects invalid font arguments before compiling and leaves their bytes unchanged', async () => {
		const wasm = wasmHeader.slice();
		const font = Uint8Array.of(1, 2, 3);
		await assert.rejects(createPhotoCraftRenderer({ wasm, fonts: 'font' as any }), { code: 'WASM_INIT_FAILED' });
		await assert.rejects(createPhotoCraftRenderer({ wasm, fonts: [new Uint8Array(0)] }), { code: 'FONT_REGISTRATION_FAILED' });
		await assert.rejects(createPhotoCraftRenderer({ wasm, fonts: [font] }), { code: 'WASM_INIT_FAILED' });
		assert.deepEqual(font, Uint8Array.of(1, 2, 3));
		assert.deepEqual(wasm, wasmHeader);
	});

	it('rejects modules with a start section before any function can run', () => {
		// Section 8, start function index zero. No functions are present, and the
		// structural gate must fail before compilation or instantiation.
		const start = Uint8Array.of(...wasmHeader, 8, 1, 0);
		assert.throws(() => patchWebModule(start), /Unsupported PhotoCraft web build/);
		assert.deepEqual(start, Uint8Array.of(...wasmHeader, 8, 1, 0));
	});

	it('rejects missing discovery links and truncated sections without modifying the module', () => {
		for (const module of [wasmHeader, Uint8Array.of(...wasmHeader, 1, 2, 0)]) {
			const before = module.slice();
			assert.throws(() => patchWebModule(module), /Unsupported PhotoCraft web build/);
			assert.deepEqual(module, before);
		}
	});
});

const litePath = process.env.PHOTOCRAFT_WASM_LITE;
(litePath ? describe : describe.skip)('Lite Web Patch compatibility', () => {
	let original: Buffer<ArrayBuffer>;
	before(async () => {
		original = await readFile(litePath!);
	});

	if (process.env.PHOTOCRAFT_EXPECT_LITE_FALLBACK === '1') {
		it('uses PNG decoding for an explicitly supplied fallback build', async () => {
			assert.equal((await createWasmRuntime(original, [])).convertRaw, undefined);
		});
		return;
	}

	it('adds one independent wrapper while preserving the original exports and bounded input', async () => {
		const padded = Buffer.concat([Buffer.of(1, 2), original, Buffer.of(3, 4)]);
		const view = padded.subarray(2, -2);
		const patched = patchLiteModule(view);
		assert.ok(patched, 'expected an independent uncompressed export');
		assert.deepEqual(view, original);
		const names = (m: WebAssembly.Module) => WebAssembly.Module.exports(m).map(entry => entry.name);
		const before = names(await WebAssembly.compile(view));
		padded.fill(0);
		assert.deepEqual(names(await WebAssembly.compile(patched)), [...before, 'pcLitePam']);
		assert.equal(patchLiteModule(patched), undefined, 'never patch an existing export twice');
	});

	it('compiles the original snapshot when the optional wrapper fails validation', async () => {
		const bytes = Buffer.from(original);
		const compile = WebAssembly.compile;
		let calls = 0;
		try {
			WebAssembly.compile = async input => {
				if (++calls === 1) throw new WebAssembly.CompileError('simulated unsupported patch');
				return compile(input);
			};
			const pending = createWasmRuntime(bytes, []);
			bytes.fill(0);
			const runtime = await pending;
			assert.equal(calls, 2);
			assert.equal(runtime.convertRaw, undefined);
			const png = await runtime.convert(writePsdUint8Array({ width: 1, height: 1, children: [] }));
			assert.deepEqual([...png.subarray(0, 4)], [137, 80, 78, 71]);
		} finally {
			WebAssembly.compile = compile;
		}
	});

	it('keeps PNG available when discovery fails or the optional exporter produces invalid output', async () => {
		const imageData = { width: 1, height: 1, data: Uint8ClampedArray.of(40, 90, 180, 255) };
		const doc = { width: 1, height: 1, children: [{ imageData }] };
		for (const changeHeader of [false, true]) {
			// Simulate two forks in memory. Break either the discovery marker or
			// a different PAM field that only the disposable instance can check.
			const bytes = Buffer.from(original);
			const start = bytes.indexOf('P7\nWIDTH ');
			const at = changeHeader ? bytes.indexOf('\nHEIGHT ', start) + 1 : start;
			assert.ok(start >= 0 && at >= start && at < start + 64);
			bytes[at] = 88;
			assert.equal(hasLiteRawPath(bytes), changeHeader);
			const runtime = await createWasmRuntime(bytes, []);
			assert.equal(runtime.convertRaw, undefined);
			const renderer = await createPhotoCraftRenderer({ wasm: bytes });
			assert.equal((await renderer.render(doc)).format, 'png');
			assert.deepEqual(await renderer.render(doc, { format: 'raw' }), { ...imageData, format: 'raw' });
		}
	});
});

describe('PhotoCraft web WASM text bounds output validation', () => {
	it('accepts a single Lite v1 rectangle in document coordinates and rejects ambiguous results', () => {
		const valid = { version: 1, warnings: [], text: [{ bounds: [-30, -5, 14, 10] }] };
		assert.deepEqual(parseTextBounds(JSON.stringify(valid)), [-30, -5, 14, 10]);
		for (const result of [
			{ version: 2 }, { warnings: ['skipped text'] }, { warnings: null }, { text: [] },
			{ text: [...valid.text, ...valid.text] }, { text: [{ bounds: [1.5, 0, 5, 7] }] },
			{ text: [{ bounds: [1, 2, 3] }] }, { text: [null] },
		]) {
			assert.throws(() => parseTextBounds(JSON.stringify({ ...valid, ...result })), { code: 'INVALID_OUTPUT' });
		}
		assert.throws(() => parseTextBounds('{'), { code: 'INVALID_OUTPUT' });
		assert.throws(() => parseTextBounds(JSON.stringify({ ...valid, text: [{ bounds: [0, 0, 0, 0] }] })),
			{ code: 'EMPTY_RENDER' });
	});

	it('reads exactly one nonempty text layer from a PSD without modifying it', () => {
		const psd = writePsdUint8Array({ width: 64, height: 48, children: [{
			name: 'text', left: 3, top: 5, right: 23, bottom: 17,
			imageData: { width: 20, height: 12, data: new Uint8ClampedArray(20 * 12 * 4) },
			text: { text: 'A', transform: [1, 0, 0, 1, 3, 17], style: { font: { name: 'ArialMT' }, fontSize: 12 } },
		}] });
		const before = psd.slice();
		assert.deepEqual(parseTextBounds(psd), [3, 5, 23, 17]);
		assert.deepEqual(psd, before);
	});

	it('rejects non PSD, missing text, multiple text layers and empty bounds', () => {
		assert.throws(() => parseTextBounds(Uint8Array.of(1, 2, 3)), { code: 'INVALID_OUTPUT' });
		const noText = writePsdUint8Array({ width: 2, height: 2, children: [{ name: 'pixels' }] });
		assert.throws(() => parseTextBounds(noText), { code: 'INVALID_OUTPUT' });
		const textLayer = (name: string) => ({
			name, imageData: { width: 1, height: 1, data: new Uint8ClampedArray(4) },
			text: { text: 'A', transform: [1, 0, 0, 1, 0, 1], style: { font: { name: 'ArialMT' }, fontSize: 12 } },
		});
		const multiple = writePsdUint8Array({ width: 2, height: 2, children: [textLayer('a'), textLayer('b')] });
		assert.throws(() => parseTextBounds(multiple), { code: 'INVALID_OUTPUT' });
		const empty = writePsdUint8Array({ width: 64, height: 48, children: [{
			name: 'blank', left: 0, top: 0, right: 0, bottom: 0,
			text: { text: ' ', transform: [1, 0, 0, 1, 0, 0], style: { font: { name: 'ArialMT' }, fontSize: 12 } },
		}] });
		assert.throws(() => parseTextBounds(empty), { code: 'EMPTY_RENDER' });
	});
});


