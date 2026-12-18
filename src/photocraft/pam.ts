import { RenderError } from '../core';
import type { PixelSurface } from './pixels';

const MAX_HEADER_BYTES = 1024;

function invalid(reason: string): never {
	throw new RenderError('INVALID_OUTPUT', 'Invalid PhotoCraft PAM output: ' + reason);
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
	for (let i = start; i < end; i++) {
		if (bytes[i] < 32 || bytes[i] > 126) invalid('non-ASCII header');
	}
	return String.fromCharCode(...bytes.subarray(start, end));
}

function positiveInteger(value: string | undefined, label: string): number {
	if (!value || !/^[1-9][0-9]*$/.test(value)) invalid(label);
	const number = Number(value);
	if (!Number.isSafeInteger(number)) invalid(label);
	return number;
}

interface Header {
	offset: number;
	width: number;
	height: number;
	channels: number;
	depth: number;
}

function readP7(bytes: Uint8Array): Header {
	let offset = 3;
	const fields = new Map<string, string>();
	for (;;) {
		const end = bytes.indexOf(10, offset);
		if (end < 0 || end >= MAX_HEADER_BYTES) invalid('missing ENDHDR');
		const lineEnd = end > offset && bytes[end - 1] === 13 ? end - 1 : end;
		const line = ascii(bytes, offset, lineEnd);
		offset = end + 1;
		if (line === 'ENDHDR') break;
		const match = /^(WIDTH|HEIGHT|DEPTH|MAXVAL|TUPLTYPE) ([A-Za-z0-9_]+)$/.exec(line);
		if (!match || fields.has(match[1])) invalid('unexpected or repeated field');
		fields.set(match[1], match[2]);
	}
	if (fields.size !== 5) invalid('missing field');
	const width = positiveInteger(fields.get('WIDTH'), 'WIDTH');
	const height = positiveInteger(fields.get('HEIGHT'), 'HEIGHT');
	const channels = positiveInteger(fields.get('DEPTH'), 'DEPTH');
	const tuple = fields.get('TUPLTYPE');
	if (tuple !== 'RGB' && tuple !== 'RGB_ALPHA' || channels !== (tuple === 'RGB' ? 3 : 4)) invalid('channel layout');
	const max = positiveInteger(fields.get('MAXVAL'), 'MAXVAL');
	if (max !== 255 && max !== 65535) invalid('MAXVAL');
	return { offset, width, height, channels, depth: max === 255 ? 1 : 2 };
}

function readP6(bytes: Uint8Array): Header {
	let offset = 2;
	function token(): string {
		while (bytes[offset] === 10 || bytes[offset] === 32 || bytes[offset] === 9) offset++;
		const start = offset;
		while (offset < bytes.length && bytes[offset] >= 33 && bytes[offset] <= 126) offset++;
		if (offset >= MAX_HEADER_BYTES) invalid('header too long');
		return ascii(bytes, start, offset);
	}
	const width = positiveInteger(token(), 'width');
	const height = positiveInteger(token(), 'height');
	const max = positiveInteger(token(), 'MAXVAL');
	if (max !== 255 && max !== 65535) invalid('MAXVAL');
	// P6 has one delimiter after MAXVAL. The next byte belongs to the first pixel,
	// even when it is whitespace, a hash or a newline.
	if (bytes[offset] !== 10 && bytes[offset] !== 32 && bytes[offset] !== 9) invalid('missing pixel delimiter');
	offset++;
	return { offset, width, height, channels: 3, depth: max === 255 ? 1 : 2 };
}

/** Parse PhotoCraft's uncompressed P7/P6 export into tightly packed RGBA8. */
export function readPam(bytes: Uint8Array, width: number, height: number): PixelSurface {
	if (!(bytes instanceof Uint8Array) || bytes.length < 4) invalid('empty output');
	let parsed: Header;
	const header = bytes.subarray(0, MAX_HEADER_BYTES);
	if (bytes[0] === 80 && bytes[1] === 55 && bytes[2] === 10) parsed = readP7(header);
	else if (bytes[0] === 80 && bytes[1] === 54 && bytes[2] === 10) parsed = readP6(header);
	else invalid('file signature');
	if (parsed.width !== width || parsed.height !== height) invalid('size differs from temporary PSD');
	const pixels = width * height;
	const expected = pixels * parsed.channels * parsed.depth;
	if (!Number.isSafeInteger(expected) || bytes.length - parsed.offset !== expected) invalid('pixel byte length');
	if (parsed.channels === 4 && parsed.depth === 1) {
		// The public renderer makes the independent copy after any cropping.
		return { width, height, data: new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + parsed.offset, expected) };
	}
	const data = new Uint8ClampedArray(pixels * 4);
	let input = parsed.offset;
	for (let output = 0; output < data.length; output += 4) {
		for (let channel = 0; channel < parsed.channels; channel++) {
			data[output + channel] = bytes[input];
			input += parsed.depth;
		}
		if (parsed.channels === 3) data[output + 3] = 255;
	}
	return { width, height, data };
}
