import { RenderError, reportUntrackedTextWarnings, type RenderCallback, type RenderResult } from '../core';
import { buildFixedInput, serializeTemporary, type FixedInput } from './isolation';
import {
	INITIAL_MARGIN, MAX_CONVERSIONS, checkBudget, contains, finalWindow, outputSize, safe,
	translate, union, withMargin, type Rect,
} from './geometry';
import { validatePng } from '../validation';
import { alphaBounds, cropPixels, sameOverlap, type PixelProcessor, type PixelSurface } from './pixels';

/** Platform operations on temporary PSD bytes; no paths, pointers or canvases cross this boundary. */
export interface PhotoCraftEngine {
	/** Query the unique target text layer's bounds in temporary-PSD coordinates. */
	query(bytes: Uint8Array, step: string): Promise<Rect>;
	/** Convert temporary PSD bytes into an independent PNG byte array. */
	convert(bytes: Uint8Array, width: number, height: number, step: string): Promise<Uint8Array>;
	/** Obtain straight RGBA pixels without a PNG round trip, when supported. */
	convertRaw?(bytes: Uint8Array, width: number, height: number, step: string): Promise<PixelSurface>;
	/** Pixel processing, loaded only when the request needs it. */
	pixels(): Promise<PixelProcessor>;
}

/** Builds the render callback shared by the CLI and WASM adapters. */
export function createPhotoCraftCallback(engine: PhotoCraftEngine): RenderCallback {
	return async request => {
		const input = buildFixedInput(request);
		// Warnings fire once per request, after the input is fixed; extensions never warn again.
		reportUntrackedTextWarnings(request.changes.untrackedTextLayers, request.options);
		let required = input.knownExtent;
		if (input.isolated && !input.strictWindow) {
			// Query just the fixed text layer at the document origin, once per request.
			for (const { layer, padding } of input.queryText) {
				const bounds = await engine.query(serializeTemporary(input, input.documentRect, layer), 'query');
				validateRect(bounds, 'query');
				required = union(required, withMargin(bounds, padding));
			}
			if (!required) throw new RenderError('EMPTY_RENDER', `No reliable content extent for ${input.path}`);
		}
		return runConversions(engine, input, required);
	};
}

function validateRect(r: Rect, what: string): void {
	if (!Array.isArray(r) || r.length !== 4 || r.some(v => typeof v !== 'number' || !Number.isSafeInteger(v)) ||
		!(r[2] > r[0] && r[3] > r[1])) {
		throw new RenderError('INVALID_OUTPUT', `Invalid ${what} rectangle`);
	}
}

interface Conversion {
	surface: PixelSurface;
	visible?: Rect;
	origin: Rect;
}

async function runConversions(engine: PhotoCraftEngine, input: FixedInput, required?: Rect): Promise<RenderResult<ArrayBufferLike>> {
	let previous: Conversion | undefined;
	let processor: Promise<PixelProcessor> | undefined;
	const pixels = () => processor ??= engine.pixels();
	const { crop, scale, format } = input.options;
	// Whole documents and strict layer bounds have a known window before conversion.
	// Preserve the engine's PNG bytes if a rectangle or clip leaves it unchanged.
	const fixedWindow = !required && crop !== 'content'
		? finalWindow(input.documentRect, input.isolated, input.options, undefined, input.path, input.strictWindow)
		: undefined;
	// PAM cannot carry ICC profiles. PhotoCraft can convert tagged colors to
	// sRGB on export, and float PFM drops alpha. Keep PNG for these cases.
	const { colorMode = 3, bitsPerChannel = 8, imageResources } = input.doc;
	const direct = format === 'raw' && colorMode === 3 && (bitsPerChannel === 8 || bitsPerChannel === 16) &&
		!imageResources?.iccProfile?.length;
	for (let i = 0; i < MAX_CONVERSIONS; i++) {
		const origin = required ? withMargin(required, INITIAL_MARGIN * 2 ** i) : input.strictWindow ?? input.documentRect;
		const width = origin[2] - origin[0], height = origin[3] - origin[1];
		const step = `convert:${i + 1}`;
		const bytes = serializeTemporary(input, origin);
		let surface: PixelSurface;
		if (direct && engine.convertRaw) {
			if (bitsPerChannel === 16) checkBudget([{ width, height, bytesPerPixel: 12 }], input.fixedBytes);
			surface = await engine.convertRaw(bytes, width, height, step);
		} else {
			const png = await engine.convert(bytes, width, height, step);
			// Avoid a canvas round trip when the engine already produced the requested PNG.
			if (fixedWindow && contains(fixedWindow, origin) && scale === 1 && format === 'png') {
				return { width, height, format, data: png };
			}
			validatePng(png, width, height);
			const decoder = await pixels();
			surface = await decoder.decode(png);
		}
		if (surface.width !== width || surface.height !== height || surface.data.length !== width * height * 4) {
			throw new RenderError('INVALID_OUTPUT', 'Unexpected pixel surface dimensions');
		}
		if (!required) {
			const visible = crop === 'content' ? alphaBounds(surface) : undefined;
			return finish(pixels, { surface, origin, visible }, input, fixedWindow);
		}
		const alpha = alphaBounds(surface);
		const visible = alpha && translate(alpha, origin[0], origin[1]);
		const current = { surface, origin, visible };
		const touchesEdge = !!visible && (visible[0] <= origin[0] || visible[1] <= origin[1] ||
			visible[2] >= origin[2] || visible[3] >= origin[3]);
		const lastBounds = previous?.visible;
		const stable = previous && (visible === lastBounds || visible?.every((v, i) => v === lastBounds?.[i])) &&
			sameOverlap(previous.surface, [previous.origin[0], previous.origin[1]], surface, [origin[0], origin[1]]);
		// Confirm the same document-space bounds and overlapping pixels in an expanded render.
		if (contains(origin, required) && !touchesEdge && stable) {
			if (!visible) throw new RenderError('EMPTY_RENDER', `No visible content for ${input.path}`);
			return finish(pixels, current, input);
		}
		previous = current;
	}
	throw new RenderError('RENDER_EXTENT_UNCERTAIN', `Exceeded ${MAX_CONVERSIONS} conversions without confirming coverage for ${input.path}`);
}

async function finish(pixels: () => Promise<PixelProcessor>, c: Conversion, input: FixedInput, fixedWindow?: Rect): Promise<RenderResult<ArrayBufferLike>> {
	const { origin } = c;
	const options = input.options;
	const window = fixedWindow ?? finalWindow(input.documentRect, input.isolated, options, c.visible, input.path, input.strictWindow);
	const { width, height } = outputSize(window, options.scale);
	const { format } = options;
	// Account for the independent RGBA copy returned to the caller.
	checkBudget([{ width, height, bytesPerPixel: format === 'raw' ? 8 : 4 }], input.fixedBytes);
	const relative: Rect = [safe(window[0] - origin[0], 'window'), safe(window[1] - origin[1], 'window'),
		safe(window[2] - origin[0], 'window'), safe(window[3] - origin[1], 'window')];
	if (relative[0] < 0 || relative[1] < 0 || relative[2] > c.surface.width || relative[3] > c.surface.height) {
		throw new RenderError('RENDER_LIMIT', `Final window lies outside the temporary canvas for ${input.path}`);
	}
	// Sampling a subrectangle of a larger canvas can blend in pixels outside
	// the requested window. Give both canvas backends exactly the crop.
	const cropped = cropPixels(c.surface, relative);
	if (format === 'raw' && width === cropped.width && height === cropped.height) {
		return { ...cropped, format };
	}
	const processor = await pixels();
	const data = await processor.output(cropped, width, height, format);
	if (format === 'raw' && data instanceof Uint8ClampedArray) return { width, height, format, data };
	if (format === 'png' && data instanceof Uint8Array) {
		return { width, height, format, data };
	}
	throw new RenderError('INVALID_OUTPUT', 'Pixel processor returned the wrong output format');
}
