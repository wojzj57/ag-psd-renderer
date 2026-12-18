import { writePsdUint8Array } from 'ag-psd';
import { RenderError } from '../core';
import { parseTextBounds } from './bounds';
import { readPam } from '../photocraft/pam';
import type { PixelSurface } from '../photocraft/pixels';

// PhotoCraft Lite Engine v1. One instance serves one
// query or conversion. No pointers or views survive the operation.
type Result = [ptr: number, size: number, error: number, failed: number];
interface LiteExports extends WebAssembly.Exports {
	memory: WebAssembly.Memory;
	__wbindgen_externrefs: WebAssembly.Table;
	__wbindgen_start(): void;
	__wbindgen_malloc(length: number, align: number): number;
	interface_version(): number;
	engine_new(): number;
	engine_version(handle: number): number;
	engine_register_font(handle: number, ptr: number, size: number): [number, number];
	engine_render_png(handle: number, ptr: number, size: number): Result;
	engine_text_bounds(handle: number, ptr: number, size: number): Result;
}

export async function instantiateLite(module: WebAssembly.Module, fonts: Uint8Array[], usePam: boolean) {
	const decoder = new TextDecoder('utf-8', { fatal: true });
	const view = (ptr: number, size: number) => new Uint8Array(wasm.memory.buffer, ptr >>> 0, size >>> 0);
	const string = (ptr: number, size: number): string => decoder.decode(view(ptr, size));
	// Supply the known wasm-bindgen imports only. The generated JS namespace
	// depends on the build's output filename and is never imported from disk.
	const host = {
		__wbindgen_generic_0000000000000001: string,
		__wbg___wbindgen_throw_4c88d8bf264fd984(ptr: number, size: number) { throw new Error(string(ptr, size)); },
		__wbg_getRandomValues_8b6f1f663e6f188d(ptr: number, size: number) {
			globalThis.crypto.getRandomValues(view(ptr, size));
		},
		__wbindgen_init_externref_table() {
			const table = wasm.__wbindgen_externrefs;
			if (table.length !== 1028) throw new Error('Unsupported Lite externref table');
			table.set(0, undefined);
			[undefined, null, true, false].forEach((value, i) => table.set(1024 + i, value));
		},
	};
	const imports: WebAssembly.Imports = Object.create(null);
	for (const entry of WebAssembly.Module.imports(module)) {
		if (entry.kind !== 'function' || !Object.prototype.hasOwnProperty.call(host, entry.name)) {
			throw new Error('Unsupported Lite import: ' + entry.name);
		}
		imports[entry.module] = host;
	}
	const instance = await WebAssembly.instantiate(module, imports);
	const wasm = instance.exports as LiteExports;
	// Older bindings expose the same two-argument allocator under a generic name.
	const allocate = wasm.__wbindgen_malloc ?? wasm.__wbindgen_export;
	if (!(wasm.memory instanceof WebAssembly.Memory) || !(wasm.__wbindgen_externrefs instanceof WebAssembly.Table) ||
		typeof allocate !== 'function' || allocate.length !== 2 || wasm.engine_render_png?.length !== 3 ||
		wasm.engine_text_bounds?.length !== 3 || wasm.engine_register_font?.length !== 3) {
		throw new Error('Unsupported PhotoCraft Lite binding');
	}
	const renderPam = usePam ? wasm.pcLitePam as LiteExports['engine_render_png'] : undefined;
	wasm.__wbindgen_start();
	if (wasm.interface_version() !== 1) throw new Error('Expected PhotoCraft Lite interface v1');
	const engine = wasm.engine_new();
	if (!engine || wasm.engine_version(engine) !== 1) throw new Error('Expected PhotoCraft Lite Engine v1');

	const store = (bytes: Uint8Array) => {
		const ptr = allocate(bytes.length, 1);
		if (!ptr) throw new Error('Lite allocation failed');
		view(ptr, bytes.length).set(bytes);
		return ptr;
	};
	for (const [index, font] of fonts.entries()) {
		try {
			const families = JSON.parse(string(...wasm.engine_register_font(engine, store(font), font.length)));
			if (!Array.isArray(families) || !families.length || !families.every(s => typeof s === 'string' && s.length)) {
				throw new Error('No font family registered');
			}
		} catch (error) {
			throw new RenderError('FONT_REGISTRATION_FAILED', 'Lite font input ' + index + ' failed', error);
		}
	}
	function call(fn: LiteExports['engine_render_png'], bytes: Uint8Array) {
		const [address, size, error, failed] = fn(engine, store(bytes), bytes.length);
		if (failed) throw new Error(String(wasm.__wbindgen_externrefs.get(error)));
		const ptr = address >>> 0;
		if (!ptr || !Number.isSafeInteger(size) || size <= 0 || ptr + size > wasm.memory.buffer.byteLength) {
			throw new RenderError('INVALID_OUTPUT', 'Invalid PhotoCraft Lite result buffer');
		}
		return view(ptr, size);
	}
	return {
		query: (bytes: Uint8Array) => parseTextBounds(decoder.decode(call(wasm.engine_text_bounds, bytes))),
		convert: (bytes: Uint8Array) => call(wasm.engine_render_png, bytes).slice(),
		convertRaw: renderPam ? (bytes: Uint8Array, width: number, height: number): PixelSurface =>
			readPam(call(renderPam, bytes).slice(), width, height) : undefined,
	};
}

// A fork may keep the same call shape but change the format enum. Verify the
// uncompressed output in a disposable instance before accepting the fast path.
export async function checkLitePam(module: WebAssembly.Module) {
	try {
		const instance = await instantiateLite(module, [], true);
		const data = Uint8ClampedArray.of(7, 11, 53, 1, 90, 10, 30, 127, 0, 100, 200, 255);
		const imageData = { width: 3, height: 1, data };
		const psd = writePsdUint8Array({ width: 3, height: 1, children: [{ imageData }] });
		const pixels = instance.convertRaw!(psd, 3, 1);
		return pixels.data.every((value, i) => value === data[i]);
	} catch {
		return false;
	}
}
