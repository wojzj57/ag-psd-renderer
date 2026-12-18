// Run after npm run build. Set PHOTOCRAFT_CLI or put photocraft-cli on PATH.
import { mkdir, writeFile } from 'node:fs/promises';
import { createCanvas } from 'canvas';
import 'ag-psd/initialize-canvas.js';
import { readPsd, writePsdUint8Array } from 'ag-psd';
import { createPhotoCraftRenderer } from 'ag-psd-renderer/cli';

const renderer = createPhotoCraftRenderer({ executablePath: process.env.PHOTOCRAFT_CLI });

// Create a small input locally so the example needs no external PSD.
const canvas = createCanvas(288, 104);
const context = canvas.getContext('2d');
context.fillStyle = '#0d6973';
context.font = '52px Arial';
context.fillText('OLD', 32, 72);
const input = writePsdUint8Array({
	width: 288, height: 104,
	children: [{
		name: 'Title', canvas,
		text: {
			text: 'OLD', transform: [1, 0, 0, 1, 32, 72],
			style: { font: { name: 'ArialMT' }, fontSize: 52, fillColor: { r: 13, g: 105, b: 115 } },
		},
	}],
});

const psd = readPsd(input, { useImageData: true, skipThumbnail: true });
// Render before editing to establish the initial text and layer state.
const before = await renderer.render(psd, {
	onWarning: warning => console.warn(warning.code, warning.layer.name),
});
const title = psd.children[0];
title.text.text = 'NEW';

const results = new URL('../results/photocraft-example/', import.meta.url);
await mkdir(results, { recursive: true });
async function save(name, { width, height, data }) {
	await writeFile(new URL(name, results), data);
	console.log(name, width, '×', height);
}
await save('before.png', before);
await save('document.png', await renderer.render(psd));
await save('layer.png', await renderer.render(title));
await save('scaled.png', await renderer.render(title, { crop: 'bounds', scale: 2 }));
console.log('Saved previews to', results.pathname);
