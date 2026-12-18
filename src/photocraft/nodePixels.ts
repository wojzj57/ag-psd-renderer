import { RenderError } from '../core';
import type { PixelProcessor, PixelSurface } from './pixels';

/** The `canvas` package is loaded only when a request needs pixel operations. */
export async function nodePixels(): Promise<PixelProcessor> {
	let mod: typeof import('canvas');
	try {
		// Keep the optional Node dependency out of browser bundles.
		const packageName = 'canvas';
		mod = await import(/* webpackIgnore: true */ /* @vite-ignore */ packageName);
	} catch (e) {
		throw new RenderError('CANVAS_UNAVAILABLE', 'Install "canvas" for PNG pixel processing or scaling', e);
	}
	if (!mod || typeof mod.createCanvas !== 'function' || typeof mod.Image !== 'function') {
		throw new RenderError('CANVAS_UNAVAILABLE', 'Node canvas package does not provide createCanvas and Image');
	}
	return {
		async decode(bytes: Uint8Array): Promise<PixelSurface> {
			try {
				const image = new mod.Image();
				image.src = Buffer.from(bytes);
				if (!(image.width > 0 && image.height > 0)) throw new Error('invalid image size');
				const canvas = mod.createCanvas(image.width, image.height);
				const ctx = canvas.getContext('2d')!;
				ctx.drawImage(image, 0, 0);
				return { width: image.width, height: image.height, data: ctx.getImageData(0, 0, image.width, image.height).data };
			} catch (e) {
				throw new RenderError('PIXEL_PROCESSING_FAILED', 'Failed to decode engine PNG', e);
			}
		},
		async output(surface, width, height, format) {
			try {
				const source = mod.createCanvas(surface.width, surface.height);
				source.getContext('2d').putImageData(new mod.ImageData(surface.data, surface.width, surface.height), 0, 0);
				const out = width === surface.width && height === surface.height ? source : mod.createCanvas(width, height);
				if (out !== source) out.getContext('2d').drawImage(source, 0, 0, width, height);
				if (format === 'raw') return out.getContext('2d').getImageData(0, 0, width, height).data;
				return out.toBuffer('image/png');
			} catch (e) {
				throw new RenderError('PIXEL_PROCESSING_FAILED', 'Failed to crop, scale or encode PNG', e);
			}
		},
	};
}
