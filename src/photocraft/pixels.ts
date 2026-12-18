import type { Rect } from './geometry';

export interface PixelSurface {
	width: number;
	height: number;
	/** RGBA, 4 bytes per pixel, straight alpha where the platform can provide it. */
	data: Uint8ClampedArray;
}

/** Extract tight RGBA rows without a second trip through premultiplied canvas pixels. */
export function cropPixels(surface: PixelSurface, [left, top, right, bottom]: Rect): PixelSurface {
	const width = right - left, height = bottom - top;
	if (width === surface.width && height === surface.height) return surface;
	const stride = width * 4;
	const data = new Uint8ClampedArray(stride * height);
	for (let y = 0; y < height; y++) {
		const start = ((top + y) * surface.width + left) * 4;
		data.set(surface.data.subarray(start, start + stride), y * stride);
	}
	return { width, height, data };
}

/** The platform supplies PNG decode and a shared canvas scaling path for both formats. */
export interface PixelProcessor {
	decode(bytes: Uint8Array): Promise<PixelSurface>;
	output(surface: PixelSurface, width: number, height: number, format: 'png' | 'raw'): Promise<Uint8Array | Uint8ClampedArray>;
}

/** alpha > 0 bounding box in surface coordinates; half-open [L,T,R,B), or undefined. */
export function alphaBounds(surface: PixelSurface): Rect | undefined {
	const { width, height, data } = surface;
	let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			if (data[(y * width + x) * 4 + 3] > 0) {
				if (x < x0) x0 = x;
				if (y < y0) y0 = y;
				if (x + 1 > x1) x1 = x + 1;
				if (y + 1 > y1) y1 = y + 1;
			}
		}
	}
	return x1 > x0 ? [x0, y0, x1, y1] : undefined;
}

/** Compare the intersection of two RGBA surfaces with different origins (document coordinates). */
export function sameOverlap(a: PixelSurface, originA: [number, number], b: PixelSurface, originB: [number, number]): boolean {
	const [ax, ay] = originA, [bx, by] = originB;
	const x0 = Math.max(ax, bx), y0 = Math.max(ay, by);
	const x1 = Math.min(ax + a.width, bx + b.width), y1 = Math.min(ay + a.height, by + b.height);
	if (!(x1 > x0 && y1 > y0)) return true;
	for (let y = y0; y < y1; y++) {
		for (let x = x0; x < x1; x++) {
			const ia = ((y - ay) * a.width + (x - ax)) * 4;
			const ib = ((y - by) * b.width + (x - bx)) * 4;
			for (let k = 0; k < 4; k++) if (a.data[ia + k] !== b.data[ib + k]) return false;
		}
	}
	return true;
}
