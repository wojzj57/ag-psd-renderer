import type { Bounds, Crop, NormalizedRenderOptions, RenderOptions } from './core';

export type RenderErrorCode =
	| 'INVALID_TARGET' | 'INVALID_OPTIONS' | 'INVALID_LAYER_BOUNDS'
	| 'EMPTY_RENDER' | 'RENDER_LIMIT' | 'RENDER_EXTENT_UNCERTAIN'
	| 'UNSUPPORTED_GEOMETRY' | 'PSD_WRITE_FAILED'
	| 'CLI_NOT_FOUND' | 'CLI_FAILED' | 'TEMP_IO_FAILED' | 'INVALID_OUTPUT'
	| 'WASM_INIT_FAILED' | 'FONT_REGISTRATION_FAILED' | 'WASM_EXECUTION_FAILED'
	| 'CANVAS_UNAVAILABLE' | 'PIXEL_PROCESSING_FAILED';

export class RenderError extends Error {
	readonly code: RenderErrorCode;
	readonly diagnostics?: Readonly<Record<string, unknown>>;

	constructor(code: RenderErrorCode, message: string, cause?: unknown, diagnostics?: Readonly<Record<string, unknown>>) {
		super(message, { cause });
		this.name = 'RenderError';
		this.code = code;
		this.diagnostics = diagnostics;
	}
}

export function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function normalizeCrop(crop: Crop | undefined): NormalizedRenderOptions['crop'] {
	if (crop === undefined || crop === 'content' || crop === 'bounds') return crop;
	if (!crop || typeof crop !== 'object' || Array.isArray(crop)) {
		throw new RenderError('INVALID_OPTIONS', 'crop must be a rectangle, "content" or "bounds"');
	}
	const hasEdges = 'left' in crop || 'top' in crop || 'right' in crop || 'bottom' in crop;
	const hasSize = 'x' in crop || 'y' in crop || 'width' in crop || 'height' in crop;
	if (hasEdges === hasSize) {
		throw new RenderError('INVALID_OPTIONS', 'Use exactly one of { left, top, right, bottom } or { x, y, width, height }');
	}
	let rect: Bounds;
	if ('x' in crop) {
		const { x, y, width, height } = crop;
		if (![x, y, width, height].every(Number.isSafeInteger)) {
			throw new RenderError('INVALID_OPTIONS', 'crop coordinates and dimensions must be safe integers');
		}
		rect = { left: x, top: y, right: x + width, bottom: y + height };
	} else {
		const { left, top, right, bottom } = crop;
		rect = { left, top, right, bottom };
	}
	if (!Object.values(rect).every(Number.isSafeInteger) || rect.right <= rect.left || rect.bottom <= rect.top) {
		throw new RenderError('INVALID_OPTIONS', 'crop must have safe integer edges and positive width and height');
	}
	return rect;
}

export function normalizeOptions(options: RenderOptions | undefined): NormalizedRenderOptions {
	if (options === undefined) options = {};
	if (!options || typeof options !== 'object' || Array.isArray(options)) throw new RenderError('INVALID_OPTIONS', 'Render options must be an object');
	if ('layer' in options) throw new RenderError('INVALID_OPTIONS', 'Pass the layer directly to render(layer, options)');
	if (options.document !== undefined && (!options.document || typeof options.document !== 'object' || Array.isArray(options.document))) {
		throw new RenderError('INVALID_OPTIONS', 'document must be a PSD');
	}
	if ('bounds' in options) throw new RenderError('INVALID_OPTIONS', 'Use the crop option to set the output area');
	const { crop, clipDocument, scale, format, onWarning } = options;
	if (clipDocument !== undefined && typeof clipDocument !== 'boolean') throw new RenderError('INVALID_OPTIONS', 'clipDocument must be a boolean');
	if (scale !== undefined && !(typeof scale === 'number' && Number.isFinite(scale) && scale > 0)) {
		throw new RenderError('INVALID_OPTIONS', 'scale must be a finite positive number');
	}
	if (format !== undefined && format !== 'png' && format !== 'raw') throw new RenderError('INVALID_OPTIONS', `Unsupported render format: ${String(format)}`);
	if (onWarning !== undefined && typeof onWarning !== 'function') throw new RenderError('INVALID_OPTIONS', 'onWarning must be a function');
	return {
		crop: normalizeCrop(crop),
		clipDocument: clipDocument ?? false,
		scale: scale ?? 1,
		format: format ?? 'png',
		onWarning,
	};
}

/** Check framing and dimensions without decoding pixels or importing a canvas backend. */
export function validatePng(bytes: Uint8Array, width: number, height: number): void {
	const signature = [137, 80, 78, 71, 13, 10, 26, 10];
	if (!(bytes instanceof Uint8Array) || !signature.every((byte, i) => bytes[i] === byte)) {
		throw new RenderError('INVALID_OUTPUT', 'Missing PNG signature');
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let dataLength = 0;
	for (let offset = 8; offset + 12 <= bytes.length;) {
		const size = view.getUint32(offset);
		const end = offset + size + 12;
		if (end > bytes.length) throw new RenderError('INVALID_OUTPUT', 'Truncated PNG chunk');
		const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
		if (offset === 8) {
			if (type !== 'IHDR' || size !== 13) throw new RenderError('INVALID_OUTPUT', 'Invalid PNG header');
			if (view.getUint32(offset + 8) !== width || view.getUint32(offset + 12) !== height) {
				throw new RenderError('INVALID_OUTPUT', 'PNG dimensions differ from the declared size');
			}
		} else if (type === 'IHDR') {
			throw new RenderError('INVALID_OUTPUT', 'Repeated PNG header');
		} else if (type === 'IDAT') {
			dataLength += size;
		} else if (type === 'IEND') {
			if (!dataLength || size || end !== bytes.length) throw new RenderError('INVALID_OUTPUT', 'Invalid PNG end');
			return;
		}
		offset = end;
	}
	throw new RenderError('INVALID_OUTPUT', 'Incomplete PNG');
}
