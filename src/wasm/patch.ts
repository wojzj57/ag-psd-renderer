// PhotoCraft's private Rust ABI is compiler-dependent. Discover the linked
// callers in the supplied module. Patch a copy and never run an automatic start.
export interface WasmFunction {
	id: number;
	type: number;
	/** Number of i32 parameters for a void function, -1 for other signatures. */
	args: number;
	/** Number of i32 parameters for an i32-returning function, or -1. */
	returnsI32: number;
	b: Uint8Array;
}

interface Section {
	offset: number;
	end: number;
	body: Uint8Array;
}

export function unsupported(what: string): Error {
	return new Error('Unsupported PhotoCraft web build: ' + what);
}

export function leb(value: number) {
	const out = [];
	do {
		const byte = value & 127;
		value >>>= 7;
		out.push(value ? byte | 128 : byte);
	} while (value);
	return out;
}

export function cursor(bytes: Uint8Array, at = 0) {
	return {
		get at() { return at; },
		byte() {
			if (at >= bytes.length) throw unsupported('truncated section');
			return bytes[at++];
		},
		num() {
			let n = 0;
			for (let shift = 0; shift <= 28; shift += 7) {
				const b = this.byte();
				if (shift === 28 && b > 15) throw unsupported('invalid u32');
				n |= (b & 127) << shift;
				if (b < 128) return n >>> 0;
			}
			throw unsupported('invalid LEB128');
		},
		take(size: number) {
			if (size > bytes.length - at) throw unsupported('section length');
			at += size;
			return bytes.subarray(at - size, at);
		},
	};
}

function readSections(bytes: Uint8Array) {
	if (find(bytes.subarray(0, 8), [0, 97, 115, 109, 1, 0, 0, 0]) !== 0) throw unsupported('expected a WASM v1 module');
	const c = cursor(bytes, 8);
	const sections = new Map<number, Section>();
	while (c.at < bytes.length) {
		const offset = c.at;
		const id = c.byte();
		const body = c.take(c.num());
		if (id === 0) continue; // multiple custom sections are legal
		if (sections.has(id)) throw unsupported('duplicate section');
		sections.set(id, { offset, end: c.at, body });
	}
	if (![1, 2, 3, 7, 10].every(id => sections.has(id)) || sections.has(8)) {
		throw unsupported('expected functions and no automatic start');
	}
	return sections;
}

function exportIndex(section: Section, label: string) {
	const exports = cursor(section.body);
	const decoder = new TextDecoder();
	for (let n = exports.num(); n; n--) {
		const name = exports.take(exports.num());
		const kind = exports.byte();
		const id = exports.num();
		if (decoder.decode(name) === label) return kind === 0 ? id : -1;
	}
	return undefined;
}

/** Inspect only the export table. Do not compile a full web module just to identify it. */
export function isLiteModule(bytes: Uint8Array): boolean {
	return (exportIndex(readSections(bytes).get(7)!, 'engine_render_png') ?? -1) >= 0;
}

function indexModule(bytes: Uint8Array) {
	const sections = readSections(bytes);
	// Read the import count here so we never have to compile the original.
	const imports = cursor(sections.get(2)!.body);
	const imported = imports.num();
	for (let i = 0; i < imported; i++) {
		imports.take(imports.num()); // module
		imports.take(imports.num()); // name
		if (imports.byte() !== 0) throw unsupported('non-function import');
		imports.num(); // type
	}
	const types = cursor(sections.get(1)!.body);
	const signatures = [];
	for (let n = types.num(); n; n--) {
		if (types.byte() !== 0x60) throw unsupported('function types');
		const args = types.take(types.num());
		const results = types.take(types.num());
		const arity = args.every(t => t === 0x7f) ? args.length : -1;
		signatures.push({
			args: !results.length ? arity : -1,
			returnsI32: results.length === 1 && results[0] === 0x7f ? arity : -1,
			liteResult: arity === 3 && results.length === 4 && results.every(t => t === 0x7f),
		});
	}
	const declarations = cursor(sections.get(3)!.body);
	const code = cursor(sections.get(10)!.body);
	const count = code.num();
	if (count !== declarations.num()) throw unsupported('code length');
	const functions: WasmFunction[] = [];
	for (let i = 0; i < count; i++) {
		const id = imported + i;
		const type = declarations.num();
		const sig = signatures[type];
		if (!sig) throw unsupported('function signature');
		functions[id] = { id, type, args: sig.args, returnsI32: sig.returnsI32, b: code.take(code.num()) };
	}
	return { functions, sections, signatures, section: sections.get(7)! };
}

export function find(bytes: Uint8Array, pattern: readonly number[], start = 0) {
	for (let i = bytes.indexOf(pattern[0], start); i >= 0 && i <= bytes.length - pattern.length;
		i = bytes.indexOf(pattern[0], i + 1)) {
		if (pattern.every((v, j) => bytes[i + j] === v)) return i;
	}
	return -1;
}

export function unique<T>(matches: T[], purpose: string): T {
	if (matches.length !== 1) throw unsupported(purpose + ' (' + matches.length + ' matches)');
	return matches[0];
}

// Match the two callers of import_with_options_and_interrupt. One supplies
// default import options (max_group_depth = 100), the other Interrupt::NONE.
// Their shared call target ties the constant to this binary's own static data.
function locateImport(functions: WasmFunction[]) {
	const six = functions.filter(f => f.args === 6);
	const prefix = [0x20, 0, 0x20, 1, 0x20, 2, 0x20, 3, 0x20, 4];
	const matches = [];
	for (const f of six) {
		if (f.b.length > 192) continue;
		let builder = f;
		// Before wasm-opt the group depth is passed as a seventh argument
		// to a helper. After inlining it is a constant in the options struct.
		const wrapper = [0, ...prefix, 0x41, 0xe4, 0, 0x20, 5, 0x10];
		if (find(f.b, wrapper) === 0) {
			builder = functions[cursor(f.b, wrapper.length).num()];
			if (builder?.args !== 7 || builder.b.length > 192) continue;
		} else if (find(f.b, [0x41, 0xe4, 0, 0x36]) < 0) continue;
		const params = find(builder.b, [...prefix, 0x20, builder.args]);
		if (params < 0) continue;
		const call = find(builder.b, [0x20, builder.args - 1, 0x10], params + prefix.length);
		if (call < 0) continue;
		const target = cursor(builder.b, call + 3).num();
		if (functions[target]?.args !== 7) continue;
		for (const other of six) {
			if (other.b.length > 35 || find(other.b, [0, ...prefix, 0x20, 5, 0x41]) !== 0) continue;
			const reader = cursor(other.b, 14);
			const interrupt = reader.num();
			if (reader.byte() === 0x10 && reader.num() === target && reader.byte() === 0x0b) {
				matches.push({ load: f.id, interrupt });
			}
		}
	}
	return unique(matches, 'PSD import and interrupt');
}

// Find the web Services.export closure. It passes (doc, path.ptr, path.len)
// from locals 2..4, then an options pointer, to photocraft_io::export.
// io_options() is inlined in some releases. In both shapes check its link
// to the same ExportOptions::default initializer before accepting a match.
function locateExport(functions: WasmFunction[]) {
	// Packed option defaults. Match the stores in the outer object so this
	// works both with and without the nested image codec initializer inlined.
	const defaults = functions.filter(f => f.args === 1 && f.b.length < 256 && (
		(find(f.b, [0x41, 0x82, 4, 0x3b]) >= 0 && find(f.b, [0x41, 0x81, 0x82, 4, 0x36]) >= 0) ||
		(find(f.b, [0x41, 0x82, 0x80, 0x88, 0x78, 0x36]) >= 0 &&
			find(f.b, [0x42, 0x80, 0x80, 0x84, 0x88, 0x90, 0x20, 0x37]) >= 0)));
	const init = unique(defaults, 'export defaults').id;
	const initCall = [0x10, ...leb(init)];
	const builders = functions.filter(f => f.args === 2 && f.b.length < 1200 &&
		find(f.b.subarray(0, 48), initCall) >= 0).map(f => [0x10, ...leb(f.id)]);
	const matches = [];
	for (const f of functions) {
		if (f?.args !== 6 || f.b.length > 1200) continue;
		const head = f.b.subarray(0, 48);
		if (find(head, initCall) < 0 && !builders.some(call => find(head, call) >= 0)) continue;
		const pos = find(f.b, [0x20, 2, 0x20, 3, 0x20, 4, 0x20]);
		if (pos < 0) continue;
		const r = cursor(f.b, pos + 7);
		r.num(); // local holding the options or the stack base
		let op = r.byte();
		if (op === 0x41) {
			r.num(); // stack offset
			if (r.byte() !== 0x6a) continue;
			op = r.byte();
		}
		if (op !== 0x10) continue;
		const save = r.num();
		if (functions[save]?.args !== 5) continue;
		const after = f.b.subarray(r.at, r.at + 48);
		// Success discriminant of Result<ExportResult, IoError>.
		const compares = (value: number) => [0x51, 0x52].some(op => find(after, [0x42, value, op]) >= 0);
		if (compares(0x7f)) matches.push({ save, init, tag: -1 });
		if (compares(19)) matches.push({ save, init, tag: 19 });
	}
	return unique(matches, 'PNG export service');
}

function exportFields(functions: Record<string, number>) {
	const encoder = new TextEncoder();
	const fields: number[] = [];
	for (const name of Object.keys(functions)) {
		const label = encoder.encode(name);
		fields.push(...leb(label.length), ...label, 0, ...leb(functions[name]));
	}
	return new Uint8Array(fields);
}

// Append to vector sections in file order. Preserve custom sections, all original
// function indices and the caller's exact byte range (including Node Buffer views).
function extend(bytes: Uint8Array, additions: [Section, number, Uint8Array][]) {
	const pieces: Uint8Array[] = [];
	let offset = 0;
	for (const [section, count, extra] of additions) {
		const c = cursor(section.body);
		const entries = leb(c.num() + count);
		const original = section.body.subarray(c.at);
		const size = entries.length + original.length + extra.length;
		pieces.push(bytes.subarray(offset, section.offset), Uint8Array.of(bytes[section.offset], ...leb(size), ...entries),
			original, extra);
		offset = section.end;
	}
	pieces.push(bytes.subarray(offset));
	return join(pieces);
}

function join(pieces: Uint8Array[]) {
	const result = new Uint8Array(pieces.reduce((n, piece) => n + piece.length, 0));
	let offset = 0;
	for (const piece of pieces) {
		result.set(piece, offset);
		offset += piece.length;
	}
	return result;
}

/** Synchronous discovery and snapshot. No view of the caller's buffer escapes. */
export function patchWebModule(bytes: Uint8Array, extra?: (functions: WasmFunction[]) => Record<string, number>) {
	const { functions, section } = indexModule(bytes);
	const { load, interrupt } = locateImport(functions);
	const { save, init, tag } = locateExport(functions);
	const names = { pcLoad: load, pcSave: save, pcDefaults: init, ...extra?.(functions) };
	const patched = extend(bytes, [[section, Object.keys(names).length, exportFields(names)]]);
	return { patched, interrupt, tag };
}

// A path contains one edit per wrapper. Redirect each cloned call to the
// next clone, then change only the format operand of the final export call.
interface LiteEdit { fn: WasmFunction; start: number; end: number }

function hasPngCodec(fn: WasmFunction) {
	return find(fn.b, [0x41, ...leb(0x52444849)]) >= 0 && find(fn.b, [0x41, ...leb(0x54414449)]) >= 0;
}

function exportsRaster(fn: WasmFunction, functions: WasmFunction[]) {
	// The raster exporter checks the low byte of its third argument and
	// either inlines the PNG encoder or forwards (format, options) to it.
	if (find(fn.b.subarray(0, 256), [0x20, 2, 0x41, 0xff, 1, 0x71]) < 0) return false;
	if (hasPngCodec(fn)) return true;
	const forward = [0x20, 2, 0x20, 3, 0x10];
	for (let i = find(fn.b, forward); i >= 0; i = find(fn.b, forward, i + 1)) {
		const codec = functions[cursor(fn.b, i + forward.length).num()];
		if (codec?.args === 4 && hasPngCodec(codec)) return true;
	}
	return false;
}

function exportsLocalFormat(fn: WasmFunction) {
	// Some optimizers save the format in a local, mask it to a byte for
	// dispatch, then forward (out, doc, format, options) to the encoder.
	const save = find(fn.b.subarray(0, 64), [0x20, 2, 0x21]);
	if (save < 0) return false;
	const local = leb(cursor(fn.b, save + 3).num());
	return find(fn.b.subarray(0, 256), [0x20, ...local, 0x41, 0xff, 1, 0x71]) >= 0 &&
		find(fn.b, [0x20, 0, 0x20, 1, 0x20, ...local, 0x20, 3]) >= 0;
}

function optimizedPaths(png: WasmFunction, functions: WasmFunction[]) {
	const paths: LiteEdit[][] = [];
	const b = png.b;
	// export(out, doc, format, options), followed by a check of the i64
	// Result discriminant. The constant form first saves the success tag.
	for (let i = b.indexOf(0x10, 8); i >= 0; i = b.indexOf(0x10, i + 1)) {
		if (b[i - 6] !== 0x20 || b[i - 2] !== 0x20) continue;
		const constant = b[i - 8] === 0x20 && b[i - 4] === 0x41 && b[i - 3] === 0;
		const local = b[i - 8] === 0x22 && b[i - 4] === 0x20;
		if (!constant && !local) continue;
		const r = cursor(b, i + 1);
		const save = functions[r.num()];
		if (save?.args !== 4) continue;
		let tag = 0x7f;
		if (constant) {
			if (r.byte() !== 0x42) continue;
			tag = r.byte();
			if (r.byte() !== 0x21) continue;
			r.num();
		}
		if (r.byte() !== 0x20) continue;
		r.num();
		if (r.byte() !== 0x29 || r.num() !== 3) continue;
		r.num(); // i64.load offset
		if (find(b, [0x42, tag, 0x52, 0x04, 0x40], r.at) !== r.at) continue;
		if (constant ? exportsRaster(save, functions) : exportsLocalFormat(save)) {
			paths.push([{ fn: png, start: i - 4, end: i - 2 }]);
		}
	}
	return paths;
}

// Before wasm-opt, the wasm-bindgen shim reaches the exporter through
// small Rust wrappers. Constrain each call by its signature and the tail
// of its argument list. An unrelated call or a second path must not be
// selected merely because it also passes i32.const 0.
function wrapperPath(png: WasmFunction, functions: WasmFunction[]) {
	const path: LiteEdit[] = [];
	let fn = png;
	const wrappers: [arity: number, beforeCall: number[], afterCall: number[]][] = [
		[4, [0x20, 0, 0x20, 1, 0x20, 2], [0x20]],
		[2, [0x6a], [0x02, 0x40]],
		[4, [0xa7, 0x20, 3, 0x20, 1], [0x20]],
		[5, [0x6a], [0x02, 0x40]],
		[6, [], [0x0b]],
		[8, [0x41, 0, 0x20, 5], [0x0b]],
		[8, [0x20, 5, 0x20, 6, 0x20, 7], [0x20]],
	];
	for (const [args, before, after] of wrappers) {
		if (fn.b.length > 1024) return;
		const calls: { target: WasmFunction; start: number; end: number }[] = [];
		const pattern = [...before, 0x10];
		for (let i = find(fn.b, pattern); i >= 0; i = find(fn.b, pattern, i + 1)) {
			const start = i + pattern.length;
			const r = cursor(fn.b, start);
			const target = functions[r.num()];
			if (target?.args === args && target.b.length <= 1024 && find(fn.b, after, r.at) === r.at) {
				calls.push({ target, start, end: r.at });
			}
		}
		if (calls.length !== 1) return;
		const { target, start, end } = calls[0];
		path.push({ fn, start, end });
		fn = target;
	}
	const pattern = [0x20, 1, 0x41, 0, 0x20, 4, 0x20, 5, 0x20, 6, 0x20, 7, 0x10];
	const pos = find(fn.b, pattern);
	if (pos < 0 || find(fn.b, pattern, pos + 1) >= 0) return;
	const r = cursor(fn.b, pos + pattern.length);
	const save = functions[r.num()];
	if (save?.args !== 7 || find(fn.b, [0x42, 0x7f, 0x21], r.at) !== r.at ||
		find(save.b, [0x20, 2, 0x41, 0xff, 1, 0x71]) < 0) return;
	path.push({ fn, start: pos + 2, end: pos + 4 });
	return path;
}

function locateLiteRaw(bytes: Uint8Array) {
	const { functions, sections, signatures, section } = indexModule(bytes);
	const png = functions[exportIndex(section, 'engine_render_png') ?? -1];
	const data = sections.get(11)?.body;
	if (!png || !signatures[png.type].liteResult || exportIndex(section, 'pcLitePam') !== undefined || !data) return;
	const encoder = new TextEncoder();
	if (find(data, [...encoder.encode('P7\nWIDTH ')]) < 0 || find(data, [...encoder.encode('\nENDHDR\n')]) < 0) return;
	const paths = optimizedPaths(png, functions);
	const wrappers = wrapperPath(png, functions);
	if (wrappers) paths.push(wrappers);
	if (paths.length !== 1) return;
	return { sections, path: paths[0], id: functions.length };
}

function liteCandidate(bytes: Uint8Array) {
	// The optional fast path must not reject otherwise usable Engine v1 builds
	// whose compiler emits different types, declarations or instructions.
	try { return locateLiteRaw(bytes); } catch { return undefined; }
}

export function hasLiteRawPath(bytes: Uint8Array) {
	return !!liteCandidate(bytes);
}

export function patchLiteModule(bytes: Uint8Array) {
	const match = liteCandidate(bytes);
	if (!match) return;
	const { sections, path, id } = match;
	// All original bodies and indices remain unchanged. A new call target
	// can need more LEB128 bytes, so recalculate every cloned body's size.
	const types: number[] = [];
	const bodies: Uint8Array[] = [];
	for (const [i, { fn, start, end }] of path.entries()) {
		types.push(...leb(fn.type));
		const replacement = i + 1 < path.length ? leb(id + i + 1) : [0x41, 8]; // i32.const Format::Pnm
		const size = leb(fn.b.length + replacement.length - (end - start));
		bodies.push(new Uint8Array(size), fn.b.subarray(0, start), new Uint8Array(replacement), fn.b.subarray(end));
	}
	return extend(bytes, [
		[sections.get(3)!, path.length, new Uint8Array(types)],
		[sections.get(7)!, 1, exportFields({ pcLitePam: id })],
		[sections.get(10)!, path.length, join(bodies)],
	]);
}
