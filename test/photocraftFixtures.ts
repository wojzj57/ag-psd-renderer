import { strict as assert } from 'node:assert';
import { createCanvas, Image } from 'canvas';
import { writePsdUint8Array, type Layer, type Psd, type PixelData } from 'ag-psd';
import type { RenderResult } from '../src';

/** Real PNG for tests that only need to observe RenderRequest. */
export const pixelPng = { width: 1, height: 1, format: 'png' as const, data: createCanvas(1, 1).toBuffer() };

/** One uncompressed RGB pixel with no layer records. The PSD writer adds an empty layer. */
export function flatRedPsd() {
	return Buffer.from('38425053000100000000000000030000000100000001000800030000000000000000000000000000ff0000', 'hex');
}

/** RGBA solid, 8-bit. */
export function solid(width: number, height: number, r: number, g: number, b: number, a = 255): PixelData {
	const data = new Uint8ClampedArray(width * height * 4);
	for (let i = 0; i < data.length; i += 4) {
		data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = a;
	}
	return { width, height, data };
}

export function decodePng({ width, height, format, data }: RenderResult) {
	assert.equal(format, 'png');
	assert.ok(data instanceof Uint8Array);
	const image = new Image();
	image.src = Buffer.from(data);
	assert.deepEqual([width, height], [image.width, image.height]);
	const canvas = createCanvas(image.width, image.height);
	const context = canvas.getContext('2d')!;
	context.drawImage(image, 0, 0);
	return { width: image.width, height: image.height, data: context.getImageData(0, 0, image.width, image.height).data };
}

export function countDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
	assert.equal(a.length, b.length);
	let count = 0;
	for (let i = 0; i < a.length; i += 4) {
		if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) count++;
	}
	return count;
}

/** Synthetic Arial point text. The test package does not ship a PSD or a font. */
export function textSimple(): Uint8Array {
	return writePsdUint8Array({
		width: 512, height: 256,
		children: [{
			name: 'text', left: 54, top: 38, right: 78, bottom: 65,
			imageData: solid(24, 27, 0, 0, 0),
			text: { text: 'A', transform: [1, 0, 0, 1, 54, 65], style: {
				font: { name: 'ArialMT' }, fontSize: 36, fillColor: { r: 0, g: 0, b: 0 },
			} },
		}],
	});
}

/** Seven horizontal point text cases, rebuilt from the fixture. */
export const TEXT_CASES = [
	{ id: 'short', text: 'A' },
	{ id: 'long', text: 'NEW LONGER TEXT WITH MANY MORE GLYPHS AND WORDS' },
	{ id: 'gap', text: 'A' + ' '.repeat(28) + 'Z' },
	{ id: 'multiline', text: 'FIRST LINE\nSECOND LINE\nTHIRD LINE' },
	{ id: 'fontsize', text: 'SIZED', fontSize: 96 },
	{ id: 'negative', text: 'NEGATIVE', transform: [1, 0, 0, 1, -120, -40] },
	{ id: 'faroff', text: 'MOVED FAR OUTSIDE', transform: [1, 0, 0, 1, 900, 620] },
] as const;

export interface TextCase { id: string; text: string; fontSize?: number; transform?: number[]; }

/** Apply a case to the single text layer of a text-simple-based document. */
export function applyTextCase(psd: Psd, c: TextCase): Layer {
	const layer = psd.children![0];
	layer.text!.text = c.text;
	if (c.transform) layer.text!.transform = c.transform.slice();
	if (c.fontSize) layer.text!.style = { ...layer.text!.style, fontSize: c.fontSize };
	return layer;
}

/** Red-blue visibility fixture, 12x8, with a blue saved composite. */
export function redBlue(): Psd {
	return {
		width: 12, height: 8, imageData: solid(12, 8, 0, 0, 255),
		children: [
			{ name: 'red', imageData: solid(12, 8, 255, 0, 0) },
			{ name: 'blue', imageData: solid(12, 8, 0, 0, 255) },
		],
	};
}
