// Generates a synthetic PSD and submits it in the local offline demo page.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { createCanvas } from 'canvas';
import ag from 'ag-psd';

const wasmPath = process.argv[2];
assert.ok(wasmPath, 'Pass a trusted Lite or Web WASM path');
ag.initializeCanvas(createCanvas);
const data = new Uint8ClampedArray([255, 0, 0, 255]);
const imageData = { width: 1, height: 1, data };
const psd = ag.writePsdUint8Array({ width: 1, height: 1, imageData, children: [{ imageData }] });
const demo = resolve(process.env.PHOTOCRAFT_VERIFY_DIR || 'results/photocraft-web', 'PhotoCraft-WASM.html');
const browser = await chromium.launch({
	headless: true,
	...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
});
try {
	const page = await browser.newPage();
	await page.goto(pathToFileURL(demo).href);
	// Full Web builds can exceed Playwright's 50 MiB in-memory input limit.
	await page.locator('#wasm').setInputFiles(resolve(wasmPath));
	await page.locator('#psd').setInputFiles({ name: 'sample.psd', mimeType: 'image/vnd.adobe.photoshop', buffer: Buffer.from(psd) });
	await page.locator('button').click();
	await page.locator('img').waitFor({ state: 'visible', timeout: 30000 });
	assert.deepEqual(await page.locator('img').evaluate(image => [image.naturalWidth, image.naturalHeight]), [1, 1]);
	assert.match(await page.locator('output').textContent(), /1 × 1/);
	console.log('Local demo rendered a 1 × 1 PNG from file inputs.');
} finally {
	await browser.close();
}
