import type { Layer, LayerMaskData, PlacedLayer, Psd } from 'ag-psd';
import { normalizeOptions, RenderError, validatePng } from './validation';
export { message, RenderError, type RenderErrorCode } from './validation';

export type RenderTarget = Psd | Layer | LayerMaskData | PlacedLayer;
export type RenderFormat = 'png' | 'raw';

export interface Bounds {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

export type Crop = 'bounds' | 'content' | Bounds | { x: number; y: number; width: number; height: number };

export interface RenderWarning {
	code: 'UNTRACKED_TEXT_BITMAP';
	layer: Layer;
	message: string;
}

export interface RenderOptions {
	/** Parent document for clipping, raw mask channels or placed objects. */
	document?: Psd;
	/** Current object bounds, visible pixels, or a rectangle in document coordinates. */
	crop?: Crop;
	/** Intersect an isolated target's output with the parent document canvas. */
	clipDocument?: boolean;
	/** Output scale, default 1. Must be finite and positive. */
	scale?: number;
	/** PNG file bytes by default, or tightly packed RGBA8 pixels. */
	format?: RenderFormat;
	/** Receives one warning per affected layer per request. */
	onWarning?: (warning: RenderWarning) => void;
}

export interface NormalizedRenderOptions {
	crop: Bounds | 'bounds' | 'content' | undefined;
	clipDocument: boolean;
	scale: number;
	format: RenderFormat;
	onWarning?: (warning: RenderWarning) => void;
}

export interface RenderChanges {
	/** Layers whose text differs from the first render of this layer. */
	changedTextLayers: readonly Layer[];
	/** Text layers encountered for the first time by this renderer. */
	untrackedTextLayers: readonly Layer[];
}

export interface RenderRequest {
	/** Diagnostic path resolved in the current tree at call time. */
	readonly path: string;
	/** Original target passed to render(). */
	readonly target: RenderTarget;
	/** Parent document, or a temporary container for an independent layer. */
	readonly psd: Psd;
	/** Whether the document contained layers on its first render. */
	readonly hadLayers?: boolean;
	/** Target layer or owning layer for a mask or placed object. */
	readonly layer?: Layer;
	readonly mask?: 'mask' | 'realMask';
	readonly changes: RenderChanges;
	readonly options: NormalizedRenderOptions;
}

interface RenderSize {
	/** Final pixel width after cropping and scaling. */
	width: number;
	/** Final pixel height after cropping and scaling. */
	height: number;
}

/** Independent PNG bytes or row-major, straight-alpha RGBA8 pixels. */
export type RenderResult<B extends ArrayBufferLike = ArrayBuffer> = RenderSize & (
	| { format: 'png'; data: Uint8Array<B> }
	| { format: 'raw'; data: Uint8ClampedArray<B> }
);

export type PsdRenderer = ReturnType<typeof createRenderer>;
export type RenderCallback = (request: RenderRequest) => Promise<RenderResult<ArrayBufferLike>>;

/** Deep value copy of writable Layer.text data; textPath is read-only and excluded. */
function snapshotText(text: unknown, ancestors = new Set<object>()): unknown {
	if (!text || typeof text !== 'object') return text;
	if (text instanceof Uint8Array || text instanceof Uint8ClampedArray || text instanceof Uint16Array || text instanceof Float32Array) {
		return text instanceof Uint8Array ? new Uint8Array(text) : text.slice();
	}
	if (ancestors.has(text)) throw new RenderError('INVALID_TARGET', 'Cyclic text layer data');
	ancestors.add(text);
	const out = Array.isArray(text) ? new Array(text.length) : Object.create(null);
	for (const [key, value] of Object.entries(text)) {
		if (key !== 'textPath' && value !== undefined) out[key] = snapshotText(value, ancestors);
	}
	ancestors.delete(text);
	return out;
}

/** Order-sensitive for arrays, key-order-insensitive for objects; undefined == missing. */
function valueEquals(a: any, b: any): boolean {
	if (a === b) return true;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) if (!valueEquals(a[i], b[i])) return false;
		return true;
	}
	if (a instanceof Uint8Array || a instanceof Uint8ClampedArray || a instanceof Uint16Array || a instanceof Float32Array ||
		b instanceof Uint8Array || b instanceof Uint8ClampedArray || b instanceof Uint16Array || b instanceof Float32Array) {
		if (!(a && b && typeof a.length === 'number' && typeof b.length === 'number') || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
		return true;
	}
	if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return a === b || (a == null && b == null);
	const ka = Object.keys(a);
	if (ka.length !== Object.keys(b).length) return false;
	for (const key of ka) {
		if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
		if (!valueEquals(a[key], b[key])) return false;
	}
	return true;
}

interface Selection {
	psd: Psd;
	path: string;
	layer?: Layer;
	mask?: 'mask' | 'realMask';
}

/** Resolve by identity every time. Names, layer IDs and linked file IDs need not be unique. */
function inspectDocument(psd: Psd, target: RenderTarget, visit: (layer: Layer) => void): Selection {
	if (!psd || typeof psd !== 'object' || typeof psd.width !== 'number' || typeof psd.height !== 'number') {
		throw new RenderError('INVALID_TARGET', 'Expected a PSD document');
	}
	if (!Number.isSafeInteger(psd.width) || !Number.isSafeInteger(psd.height) || psd.width <= 0 || psd.height <= 0) {
		throw new RenderError('INVALID_OPTIONS', 'Invalid document size');
	}
	let match: Selection | undefined = target === psd ? { psd, path: '(document)' } : undefined;
	const seen = new Set<Layer>();
	const names: string[] = [];
	function walk(layers: Layer[] | undefined) {
		if (layers === undefined) return;
		if (!Array.isArray(layers)) throw new RenderError('INVALID_TARGET', 'Expected an array of layers');
		for (const layer of layers) {
			if (!layer || typeof layer !== 'object' || Array.isArray(layer) || layer === psd || seen.has(layer)) {
				throw new RenderError('INVALID_TARGET', 'Invalid, repeated or cyclic layer in document');
			}
			for (const item of [layer.mask, layer.realMask, layer.placedLayer]) {
				if (item !== undefined && (!item || typeof item !== 'object' || Array.isArray(item))) {
					throw new RenderError('INVALID_TARGET', 'Invalid mask or placed object in document');
				}
			}
			seen.add(layer);
			names.push(layer.name ?? '(unnamed)');
			const mask = target === layer.mask ? 'mask' : target === layer.realMask ? 'realMask' : undefined;
			if (target === layer || target === layer.placedLayer || mask) {
				if (match || (mask && layer.mask === layer.realMask)) {
					throw new RenderError('INVALID_TARGET', 'Target appears more than once in document');
				}
				match = { psd, layer, mask, path: names.join(' / ') + (mask ? ' / ' + mask : '') };
			}
			visit(layer);
			walk(layer.children);
			names.pop();
		}
	}
	walk(psd.children);
	if (!match) throw new RenderError('INVALID_TARGET', 'Target is not in the current document');
	return match;
}

function standalone(target: RenderTarget, clip: boolean): Selection {
	if ('transform' in target && 'id' in target) {
		throw new RenderError('INVALID_TARGET', 'A placed object needs its document. Pass { document: psd }');
	}
	if ('width' in target || 'height' in target) throw new RenderError('INVALID_TARGET', 'Incomplete document size');
	if (clip) throw new RenderError('INVALID_OPTIONS', 'clipDocument needs the parent document. Pass { document: psd }');

	// Isolated conversions derive their canvas from the target's extents. The
	// document here only supplies a coordinate origin for the text query.
	const isMask = 'defaultColor' in target || 'positionRelativeToLayer' in target ||
		'fromVectorData' in target || 'disabled' in target || 'userMaskDensity' in target ||
		'userMaskFeather' in target || 'vectorMaskDensity' in target || 'vectorMaskFeather' in target;
	const layer: Layer = isMask ? { mask: target } : target;
	if (!isMask && !layer.children && !layer.text && !layer.rawData && !layer.canvas && !layer.imageData &&
		!layer.placedLayer && !layer.vectorMask && !layer.vectorFill && !layer.adjustment) {
		throw new RenderError('INVALID_TARGET', 'Expected a document, layer, mask or placed object');
	}
	const psd: Psd = { width: 1, height: 1, children: [layer] };
	return inspectDocument(psd, target, item => {
		// Groups may carry no channels themselves. Their descendants' raw
		// channels must all be written with the same header as the source.
		if (!item.rawData) return;
		const { bitsPerChannel, colorMode } = item.rawData;
		if (psd.bitsPerChannel !== undefined && (psd.bitsPerChannel !== bitsPerChannel || psd.colorMode !== colorMode)) {
			throw new RenderError('INVALID_TARGET', 'Raw layers have incompatible bit depths or color modes');
		}
		psd.bitsPerChannel = bitsPerChannel;
		psd.colorMode = colorMode;
	});
}

function collectChanges(selection: Selection, baselines: WeakMap<Layer, unknown>): RenderChanges {
	const changed: Layer[] = [], untracked: Layer[] = [];
	const initial = new Map<Layer, unknown>();
	function walk(layer: Layer) {
		if (layer.text) {
			const baseline = baselines.get(layer);
			const current = snapshotText(layer.text);
			if (baseline === undefined) {
				untracked.push(layer);
				initial.set(layer, current);
			} else if (!valueEquals(current, baseline)) changed.push(layer);
		}
		layer.children?.forEach(walk);
	}
	if (!selection.mask) {
		if (selection.layer) walk(selection.layer);
		else selection.psd.children?.forEach(walk);
	}
	for (const [layer, snapshot] of initial) baselines.set(layer, snapshot);
	return { changedTextLayers: Object.freeze(changed), untrackedTextLayers: Object.freeze(untracked) };
}

/** Reports untracked text layers that still hold a cached bitmap. */
export function reportUntrackedTextWarnings(layers: readonly Layer[], options: NormalizedRenderOptions): void {
	const message = 'First render of this text layer uses the saved bitmap. Edits made before this call may be missing.';
	for (const layer of layers) {
		if (!hasCachedBitmap(layer)) continue;
		const warning: RenderWarning = { code: 'UNTRACKED_TEXT_BITMAP', layer, message };
		if (options.onWarning) options.onWarning(warning); // throwing rejects the request
		else console.warn('UNTRACKED_TEXT_BITMAP:', message);
	}
}

/** Nonzero imageData/canvas or valid rawData with a nonempty color channel count as a cache. */
export function hasCachedBitmap(layer: Layer): boolean {
	const { canvas, imageData, rawData } = layer;
	if (imageData && imageData.width > 0 && imageData.height > 0) return true;
	if (canvas && canvas.width > 0 && canvas.height > 0) return true;
	if (rawData && rawData.channels?.some(c => c.id >= 0 && (c.data?.length ?? 0) > 0)) return true;
	return false;
}

/** Builds a renderer that resolves targets, validates options and computes text changes. */
export function createRenderer(callback: RenderCallback) {
	if (typeof callback !== 'function') throw new RenderError('INVALID_OPTIONS', 'createRenderer requires a callback function');
	// Keep the first value, so restoring a text edit can reuse the original bitmap.
	// A layer may be rendered alone before its containing document is ever seen.
	const baselines = new WeakMap<Layer, unknown>();
	const initiallyLayered = new WeakMap<Psd, boolean>();
	const owners = new WeakMap<RenderTarget, Psd>();

	function inspect(psd: Psd, target: RenderTarget) {
		const layers: Layer[] = [];
		const selection = inspectDocument(psd, target, layer => layers.push(layer));
		// Commit associations only after validating the complete tree.
		for (const layer of layers) {
			owners.set(layer, psd);
			if (layer.mask) owners.set(layer.mask, psd);
			if (layer.realMask) owners.set(layer.realMask, psd);
			if (layer.placedLayer) owners.set(layer.placedLayer, psd);
		}
		if (!initiallyLayered.has(psd)) initiallyLayered.set(psd, !!psd.children?.length);
		return selection;
	}

	function render(target: RenderTarget, options: RenderOptions & { format: 'raw' }): Promise<Extract<RenderResult, { format: 'raw' }>>;
	function render(target: RenderTarget, options?: RenderOptions & { format?: 'png' }): Promise<Extract<RenderResult, { format: 'png' }>>;
	function render(target: RenderTarget, options?: RenderOptions): Promise<RenderResult>;
	async function render(target: RenderTarget, options?: RenderOptions): Promise<RenderResult> {
		const normalized = normalizeOptions(options);
		if (!target || typeof target !== 'object') throw new RenderError('INVALID_TARGET', 'Expected a render target');
		// PlacedLayer also has width and height, but no pixels or back pointer.
		const isDocument = 'width' in target && 'height' in target && !('transform' in target);
		const document = options?.document ?? (isDocument ? target as Psd : owners.get(target));
		const selection = document ? inspect(document, target) : standalone(target, normalized.clipDocument);
		const changes = collectChanges(selection, baselines);
		const hadLayers = initiallyLayered.get(selection.psd);
		const { format } = normalized;
		const result = await callback({ ...selection, target, hadLayers, changes, options: normalized });
		if (result?.format !== format || !Number.isSafeInteger(result.width) || result.width <= 0 ||
			!Number.isSafeInteger(result.height) || result.height <= 0) {
			throw new RenderError('INVALID_OUTPUT', 'Expected positive integer dimensions and the requested format');
		}
		if (result.format === 'raw') {
			if (!(result.data instanceof Uint8ClampedArray) || result.data.length !== result.width * result.height * 4) {
				throw new RenderError('INVALID_OUTPUT', 'Expected four RGBA bytes per pixel in a Uint8ClampedArray');
			}
			return { ...result, data: new Uint8ClampedArray(result.data) };
		}
		validatePng(result.data, result.width, result.height);
		return { ...result, data: new Uint8Array(result.data) };
	}
	return { render };
}
