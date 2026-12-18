import { RenderError } from '../core';
import type { PixelProcessor, PixelSurface } from './pixels';

/** Browser PNG handling with createImageBitmap, Canvas 2D and toBlob/convertToBlob. */
export async function browserPixels(): Promise<PixelProcessor> {
	if (typeof createImageBitmap !== 'function' || typeof document === 'undefined' && typeof OffscreenCanvas === 'undefined') {
		throw new RenderError('CANVAS_UNAVAILABLE', 'createImageBitmap and Canvas 2D are required for browser pixel processing');
	}
	const makeCanvas = (w: number, h: number): HTMLCanvasElement | OffscreenCanvas => {
		if (typeof document !== 'undefined') {
			const c = document.createElement('canvas');
			c.width = w; c.height = h;
			return c;
		}
		return new OffscreenCanvas(w, h);
	};
	return {
		async decode(bytes: Uint8Array): Promise<PixelSurface> {
			let bitmap: ImageBitmap | undefined;
			try {
				bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: 'image/png' }));
				const canvas = makeCanvas(bitmap.width, bitmap.height);
				const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
				ctx.drawImage(bitmap, 0, 0);
				return { width: bitmap.width, height: bitmap.height, data: ctx.getImageData(0, 0, bitmap.width, bitmap.height).data };
			} catch (e) {
				throw new RenderError('PIXEL_PROCESSING_FAILED', 'Failed to decode engine PNG', e);
			} finally {
				bitmap?.close(); // always close our own bitmap; never release caller canvases
			}
		},
		async output(surface, width, height, format) {
			try {
				const source = makeCanvas(surface.width, surface.height);
				const sctx = source.getContext('2d')!;
				const imageData = sctx.createImageData(surface.width, surface.height);
				imageData.data.set(surface.data);
				sctx.putImageData(imageData, 0, 0);
				const out = width === surface.width && height === surface.height ? source : makeCanvas(width, height);
				if (out !== source) out.getContext('2d')!.drawImage(source, 0, 0, width, height);
				if (format === 'raw') return out.getContext('2d')!.getImageData(0, 0, width, height).data;
				let blob: Blob;
				if ('convertToBlob' in out) {
					blob = await out.convertToBlob({ type: 'image/png' });
				} else {
					blob = await new Promise<Blob>((resolve, reject) =>
						out.toBlob(b => b ? resolve(b) : reject(new Error('toBlob returned null')), 'image/png'));
				}
				return new Uint8Array(await blob.arrayBuffer());
			} catch (e) {
				throw new RenderError('PIXEL_PROCESSING_FAILED', 'Failed to crop, scale or encode PNG', e);
			}
		},
	};
}
