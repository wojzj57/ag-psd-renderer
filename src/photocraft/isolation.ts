import {
	ChannelID, ColorMode, getCompositeImageData, getLayerImageData, getLayerMaskImageData, getLayerRealMaskImageData, writePsdUint8Array,
	type Layer, type LayerMaskData, type Psd, type PixelData, type UnitsValue,
} from 'ag-psd';
import { RenderError, hasCachedBitmap, message, type NormalizedRenderOptions, type RenderRequest } from '../core';
import { MEMORY_BUDGET, checkBudget, safe, documentRect, requireLayerBounds, union, withMargin, type Rect } from './geometry';

export interface FixedInput {
	/** Deep, fixed document in original document coordinates (never exposed to the caller). */
	doc: Psd;
	options: NormalizedRenderOptions;
	path: string;
	documentRect: Rect;
	/** Document-coordinate coverage estimates from bitmaps, vectors, placed corners, etc. */
	knownExtent?: Rect;
	/** Text layers requiring an engine query for reliable coverage. */
	queryText: { layer: Layer; padding: number }[];
	/** Strict 'bounds' window (no query, no alpha scan). */
	strictWindow?: Rect;
	/** Whether the temporary canvas needs to be arranged (isolated render). */
	isolated: boolean;
	compositeSource: 'transparent' | 'transparent-layer' | 'flat';
	fixedBytes: number;
	invalidateTextLayers: boolean;
}

interface CopyContext { seen: Map<object, unknown>; bytes: number; reuseBuffers?: boolean; }

/** Copy caller-owned buffers once. Only geometry and metadata change between conversions. */
function clonePlain(value: any, ctx: CopyContext): any {
	if (value === null || typeof value !== 'object') return value;
	if (ctx.seen.has(value)) return ctx.seen.get(value);
	if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
		if (ctx.reuseBuffers) return value;
		ctx.bytes += value.byteLength;
		if (ctx.bytes > MEMORY_BUDGET) throw new RenderError('RENDER_LIMIT', 'Snapshot exceeds render memory budget');
		// Buffer.slice() shares storage with the caller, including raw PSD channels.
		let out;
		if (value instanceof Uint8Array) out = new Uint8Array(value);
		else if (value instanceof DataView) out = new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
		else out = (value as any).slice();
		ctx.seen.set(value, out);
		return out;
	}
	if (Array.isArray(value)) {
		const out: any[] = [];
		ctx.seen.set(value, out);
		for (const item of value) out.push(clonePlain(item, ctx));
		return out;
	}
	const out: any = {};
	ctx.seen.set(value, out);
	for (const key of Object.keys(value)) out[key] = clonePlain(value[key], ctx);
	return out;
}

function fixedPixelData(data: PixelData | undefined, ctx: CopyContext): PixelData | undefined {
	if (!data) return undefined;
	return { width: data.width, height: data.height, data: clonePlain(data.data, ctx) };
}

/** Copy only the selected carrier. Raw mask channels may still be needed with decoded colors. */
function fixLayerPixels(original: Layer, copy: Layer, ctx: CopyContext, drop: boolean): void {
	if (!drop && original.rawData && !original.imageData && !original.canvas) {
		// ag-psd writes rawData as a unit, including its old mask channels.
		// Re-encode only when a decoded mask supersedes those channels.
		if (!copy.mask?.imageData && !copy.realMask?.imageData) {
			const channels = original.rawData.channels.filter(channel =>
				(channel.id !== ChannelID.UserMask || copy.mask) && (channel.id !== ChannelID.RealUserMask || copy.realMask));
			copy.rawData = clonePlain({ ...original.rawData, channels }, ctx);
			return;
		}
		const width = (original.right ?? 0) - (original.left ?? 0);
		const height = (original.bottom ?? 0) - (original.top ?? 0);
		if (width > 0 && height > 0) {
			const { bitsPerChannel, colorMode } = original.rawData;
			// CMYK decoding holds both the five-channel source and the RGBA result.
			const bytesPerPixel = (colorMode === ColorMode.CMYK ? 9 : 4) * Math.ceil(bitsPerChannel / 8);
			checkBudget([{ width, height, bytesPerPixel }], ctx.bytes);
			const decoded = getLayerImageData(original);
			if (decoded) {
				copy.imageData = { width, height, data: decoded.data };
				ctx.bytes += decoded.data.byteLength;
			}
		}
	}
	preserveRawMasks(original, copy, ctx);
	if (drop) return;
	if (original.imageData) {
		copy.imageData = fixedPixelData(original.imageData, ctx);
	} else if (original.canvas) {
		const c = original.canvas;
		copy.imageData = fixedPixelData(c.getContext('2d')!.getImageData(0, 0, c.width, c.height), ctx);
	}
}

/** Keep mask boundaries, flags and decoded pixels when dropping raw color channels. */
function preserveRawMasks(original: Layer, copy: Layer, ctx: CopyContext): void {
	if (!original.rawData) return;
	if (copy.mask && !copy.mask.imageData && original.rawData.channels.some(c => c.id === ChannelID.UserMask)) {
		copy.mask.imageData = fixedPixelData(rawMask(original, 'mask'), ctx);
	}
	if (copy.realMask && !copy.realMask.imageData && original.rawData.channels.some(c => c.id === ChannelID.RealUserMask)) {
		copy.realMask.imageData = fixedPixelData(rawMask(original, 'realMask'), ctx);
	}
}

function rawMask(owner: Layer, key: 'mask' | 'realMask') {
	const mask = owner[key]!;
	if (!owner.rawData) return undefined;
	const width = (mask.right ?? 0) - (mask.left ?? 0);
	const height = (mask.bottom ?? 0) - (mask.top ?? 0);
	if (width <= 0 || height <= 0) return undefined;
	// These on-demand public decoders have no access to the original read budget.
	checkBudget([{ width, height, bytesPerPixel: 4 * Math.ceil(owner.rawData.bitsPerChannel / 8) }]);
	return key === 'mask' ? getLayerMaskImageData(owner) : getLayerRealMaskImageData(owner);
}

/** Show the stored coverage channel as an opaque grayscale layer, without the owner's effects. */
function maskLayer(owner: Layer, key: 'mask' | 'realMask'): Layer {
	const mask = owner[key]!;
	const { left = 0, top = 0, canvas } = mask;
	const pixels = mask.imageData ?? (canvas ? canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height) : rawMask(owner, key));
	if (!pixels) throw new RenderError('INVALID_TARGET', 'Mask pixels unavailable. For raw data pass { document: psd }');
	checkBudget([pixels]);
	const { width, height, data } = pixels;
	const gray = new Uint8ClampedArray(width * height * 4);
	const scale = data instanceof Float32Array ? 255 : data instanceof Uint16Array ? 1 / 257 : 1;
	for (let i = 0; i < gray.length; i += 4) {
		gray[i] = gray[i + 1] = gray[i + 2] = data[i] * scale;
		gray[i + 3] = 255;
	}
	return {
		name: key, left, top, right: mask.right ?? left + width, bottom: mask.bottom ?? top + height,
		imageData: { width, height, data: gray },
	};
}

function fixedMask(mask: LayerMaskData | undefined, ctx: CopyContext): LayerMaskData | undefined {
	if (!mask) return undefined;
	const { canvas, imageData, ...metadata } = mask;
	const out: LayerMaskData = clonePlain(metadata, ctx);
	if (imageData) out.imageData = fixedPixelData(imageData, ctx);
	else if (canvas) {
		out.imageData = fixedPixelData(canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height), ctx);
	}
	return out;
}

/** Effective bitmap rectangle used by the writer, in document coordinates. */
function effectiveLayerExtent(layer: Layer): Rect | undefined {
	const left = layer.left ?? 0, top = layer.top ?? 0;
	if (layer.rawData) {
		const r: Rect = [layer.left ?? 0, layer.top ?? 0, layer.right ?? 0, layer.bottom ?? 0];
		return r[2] > r[0] && r[3] > r[1] ? r : undefined;
	}
	const data = layer.imageData ?? (layer.canvas ? { width: layer.canvas.width, height: layer.canvas.height } : undefined);
	if (!data || !(data.width > 0 && data.height > 0)) return undefined;
	return [left, top, safe(left + data.width, 'extent right'), safe(top + data.height, 'extent bottom')];
}

/** Allow for disconnected shadows even when the layer has no bitmap of its own. */
function effectPadding(layer: Layer, path: string): number {
	const e = layer.effects;
	if (!e || e.disabled) return 0;
	const px = (v?: UnitsValue) => {
		if (v === undefined) return 0;
		if (v.units !== 'Pixels' || !Number.isFinite(v.value) || v.value < 0) {
			throw new RenderError('UNSUPPORTED_GEOMETRY', `Unsupported effect size/distance on ${path}`);
		}
		return v.value;
	};
	let padding = 0;
	for (const item of [
		...(e.dropShadow ?? []), ...(e.innerShadow ?? []), ...(e.stroke ?? []),
		e.outerGlow, e.innerGlow, e.bevel, e.satin,
	]) {
		if (!item || item.enabled === false || item.present === false) continue;
		const distance = 'distance' in item ? px(item.distance) : 0;
		padding += Math.ceil(px(item.size) + distance) + 2;
	}
	return padding;
}

/** Translate all document-space geometry by (-ox, -oy); refuse unsafe coordinates. */
function translateLayer(layer: Layer, ox: number, oy: number, path: string): void {
	// ag-psd defaults missing origins to zero in document space, before translation.
	const shift = (r?: Partial<Pick<Layer, 'left' | 'right' | 'top' | 'bottom'>>) => {
		if (!r) return;
		r.left = safe((r.left ?? 0) - ox, 'left');
		if (r.right !== undefined) r.right = safe(r.right - ox, 'right');
		r.top = safe((r.top ?? 0) - oy, 'top');
		if (r.bottom !== undefined) r.bottom = safe(r.bottom - oy, 'bottom');
	};
	shift(layer);
	shift(layer.mask);
	shift(layer.realMask);
	if (layer.text) {
		const t = layer.text.transform?.slice() ?? [1, 0, 0, 1, 0, 0];
		if (t.length >= 6) { t[4] = t[4] - ox; t[5] = t[5] - oy; }
		layer.text.transform = t;
	}
	if (layer.vectorMask?.paths) {
		for (const p of layer.vectorMask.paths) for (const k of p.knots ?? []) {
			const pts = k.points.slice();
			for (let i = 0; i + 1 < pts.length; i += 2) { pts[i] -= ox; pts[i + 1] -= oy; }
			k.points = pts;
		}
	}
	if (layer.placedLayer) {
		for (const key of ['transform', 'nonAffineTransform'] as const) {
			const arr = layer.placedLayer[key];
			if (!arr) continue;
			const pts = arr.slice();
			for (let i = 0; i + 1 < pts.length; i += 2) { pts[i] -= ox; pts[i + 1] -= oy; }
			(layer.placedLayer as any)[key] = pts;
		}
	}
	if (layer.artboard?.rect) shift(layer.artboard.rect);
	for (const f of layer.filterEffectsMasks ?? []) { shift(f); shift(f.extra); }
	if (layer.vectorMask?.clipboard) {
		throw new RenderError('UNSUPPORTED_GEOMETRY', `Vector mask clipboard coordinates on ${path} cannot be translated`);
	}
}

/** Query text geometry is only reliable for horizontal point text with a translation-only transform. */
function queryableText(layer: Layer, path: string): void {
	const t = layer.text!;
	// TODO: path text, box text, warp, rotation/scale transforms are not verified.
	if (t.shapeType === 'box' || (t.warp && t.warp.style && t.warp.style !== 'none') || t.textOnPath ||
		t.orientation === 'vertical' ||
		(t.transform && t.transform.some((v, i) => i < 4 ? v !== (i === 0 || i === 3 ? 1 : 0) : false))) {
		throw new RenderError('UNSUPPORTED_GEOMETRY', `Unsupported text geometry for query on ${path}`);
	}
}

// PSD paths and placed-object corners can be fractional. Only the temporary
// canvas envelope needs integer coordinates. Keep the source transform exact.
function pointExtent(x: number, y: number): Rect {
	const left = Math.floor(x), top = Math.floor(y);
	return [left, top, left + 1, top + 1];
}

/** Union geometry as we traverse rather than retaining one rectangle per vector knot. */
function gatherExtents(layer: Layer, queries: FixedInput['queryText'], path: string, inherited = 0): Rect | undefined {
	if (layer.hidden) return;
	const padding = inherited + effectPadding(layer, path);
	let extent = effectiveLayerExtent(layer);
	if (layer.text && !hasCachedBitmap(layer)) {
		queryableText(layer, path);
		queries.push({ layer, padding });
		extent = undefined;
	}
	const addPoints = (points: number[]) => {
		for (let i = 0; i + 1 < points.length; i += 2) {
			extent = union(extent, pointExtent(points[i], points[i + 1]));
		}
	};
	for (const p of layer.vectorMask?.paths ?? []) for (const knot of p.knots) addPoints(knot.points);
	if (layer.placedLayer) addPoints(layer.placedLayer.transform);
	for (const f of layer.filterEffectsMasks ?? []) {
		if (f.right > f.left && f.bottom > f.top) extent = union(extent, [f.left, f.top, f.right, f.bottom]);
	}
	if (extent) extent = withMargin(extent, padding);
	for (const child of layer.children ?? []) {
		extent = union(extent, gatherExtents(child, queries, path + ' / ' + (child.name ?? '(unnamed)'), padding));
	}
	return extent;
}

function transparentData(width: number, height: number): PixelData {
	return { width, height, data: new Uint8ClampedArray(width * height * 4) };
}

/** Build the fixed input synchronously, before the first await in the renderer. */
export function buildFixedInput(request: RenderRequest): FixedInput {
	const { changes, options, path } = request;
	let { psd, layer } = request;
	if (request.mask && layer) {
		layer = maskLayer(layer, request.mask);
		psd = { width: psd.width, height: psd.height, children: [layer] };
	}
	const changed = new Set(changes.changedTextLayers);
	const ctx: CopyContext = { seen: new Map(), bytes: 0 };

	const copyLayer = (original: Layer): Layer => {
		const { children, canvas, imageData, rawData, mask, realMask, ...metadata } = original;
		const copy: Layer = clonePlain(metadata, ctx);
		const drop = changed.has(original) && !!original.text;
		copy.mask = fixedMask(mask, ctx);
		copy.realMask = fixedMask(realMask, ctx);
		fixLayerPixels(original, copy, ctx, drop);
		if (children) copy.children = children.map(copyLayer);
		return copy;
	};

	const targetLayers: Layer[] = layer ? [layer] : (psd.children ?? []);
	const copiedTargets = targetLayers.map(copyLayer);
	if (layer) {
		copiedTargets[0].hidden = false; // force target visible
		copiedTargets[0].clipping = false; // remove dependency on layers below the target
	}

	const metadata: Record<string, unknown> = {};
	for (const key of Object.keys(psd)) {
		if (['children', 'canvas', 'imageData', 'rawCompositeData', 'rawCompositeDataInfo', 'imageResources',
			'thumbnail', 'thumbnailRaw', 'engineData', 'engineData2'].includes(key)) continue;
		metadata[key] = (psd as any)[key];
	}
	const doc: Psd = clonePlain(metadata, ctx) as Psd;
	if (psd.imageResources) {
		const { thumbnail, thumbnailRaw, layerComps, ...resources } = psd.imageResources;
		doc.imageResources = clonePlain(resources, ctx);
	}

	const currentHasLayers = !!(psd.children && psd.children.length);
	const compositeSource: FixedInput['compositeSource'] = layer ? 'transparent' :
		currentHasLayers ? 'transparent' : request.hadLayers ? 'transparent-layer' :
			(psd.imageData || psd.canvas || psd.rawCompositeData) ? 'flat' : 'transparent';

	if (compositeSource === 'flat') {
		checkBudget([{ ...doc, bytesPerPixel: 4 * Math.ceil((doc.bitsPerChannel ?? 8) / 8) }], ctx.bytes);
		const data = psd.imageData ?? (psd.canvas ? psd.canvas.getContext('2d')!.getImageData(0, 0, psd.canvas.width, psd.canvas.height) : getCompositeImageData(psd));
		if (data) doc.imageData = fixedPixelData(data, ctx);
		const layersAllowed = doc.colorMode !== ColorMode.Bitmap && doc.colorMode !== ColorMode.Indexed;
		if (layersAllowed && doc.imageData) {
			doc.children = [{ name: 'composite', left: 0, top: 0, right: doc.width, bottom: doc.height, imageData: doc.imageData }];
		}
	} else if (compositeSource === 'transparent-layer') {
		checkBudget([doc]);
		doc.children = [{ name: 'transparent', left: 0, top: 0, right: doc.width, bottom: doc.height, imageData: transparentData(doc.width, doc.height) }];
		ctx.bytes += doc.width * doc.height * 4;
	} else {
		doc.children = copiedTargets;
	}

	const queryText: FixedInput['queryText'] = [];
	const knownExtent = layer && options.crop !== 'bounds' ? gatherExtents(copiedTargets[0], queryText, path) : undefined;
	const strictWindow = layer && options.crop === 'bounds' ? requireLayerBounds(layer, path) : undefined;
	return {
		doc, options, path,
		documentRect: documentRect(psd),
		knownExtent, queryText,
		strictWindow, isolated: !!layer,
		compositeSource, fixedBytes: ctx.bytes,
		invalidateTextLayers: changed.size > 0,
	};
}

/** Serialize a fresh copy of the fixed document with the temporary origin applied exactly once. */
export function serializeTemporary(input: FixedInput, origin: Rect, queryLayer?: Layer): Uint8Array {
	const ox = origin[0], oy = origin[1];
	const width = origin[2] - origin[0], height = origin[3] - origin[1];
	checkBudget([{ width, height }, { width, height }], input.fixedBytes);
	const source = queryLayer ? { ...input.doc, children: [queryLayer] } : input.doc;
	const doc: Psd = clonePlain(source, { seen: new Map(), bytes: 0, reuseBuffers: true });
	doc.width = width;
	doc.height = height;
	if (ox !== 0 || oy !== 0) {
		const walk = (layers: readonly Layer[] | undefined, names: string[]) => {
			for (const l of layers ?? []) {
				const here = [...names, l.name ?? '(unnamed)'].join(' / ');
				translateLayer(l, ox, oy, here);
				walk(l.children, [...names, l.name ?? '(unnamed)']);
			}
		};
		walk(doc.children, input.path === '(document)' ? [] : [input.path]);
	}
	// Transparent composite placeholder at the temporary canvas size.
	if (input.compositeSource !== 'flat') doc.imageData = transparentData(width, height);
	else if (doc.imageData && (ox !== 0 || oy !== 0)) {
		// Flat input has no layer translation; an off-origin flat canvas is unsupported.
		throw new RenderError('UNSUPPORTED_GEOMETRY', 'Flat composite input requires the original canvas origin');
	}
	try {
		return writePsdUint8Array(doc, { invalidateTextLayers: input.invalidateTextLayers, noBackground: true });
	} catch (e) {
		throw new RenderError('PSD_WRITE_FAILED', `Failed to serialize temporary PSD: ${message(e)}`, e);
	}
}

