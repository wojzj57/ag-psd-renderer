import { strict as assert } from 'node:assert';
import { RenderError } from '../src/core';
import { readPam } from '../src/photocraft/pam';

const encode = (header: string, pixels: readonly number[]) =>
	Uint8Array.from([...new TextEncoder().encode(header), ...pixels]);

describe('PhotoCraft uncompressed PAM output', () => {
	it('preserves transparent RGB and leading pixel bytes that look like header syntax', () => {
		const header = 'P7\nWIDTH 2\nHEIGHT 1\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n';
		const result = readPam(encode(header, [10, 35, 32, 0, 13, 255, 5, 128]), 2, 1);
		assert.deepEqual([...result.data], [10, 35, 32, 0, 13, 255, 5, 128]);
	});

	it('expands opaque P6 RGB and keeps the first newline pixel byte', () => {
		assert.deepEqual([...readPam(encode('P6\n1 1\n255\n', [10, 35, 32]), 1, 1).data], [10, 35, 32, 255]);
	});

	it('accepts P7 RGB and reduces 16-bit samples by their high byte', () => {
		const header = 'P7\nWIDTH 1\nHEIGHT 1\nDEPTH 3\nMAXVAL 65535\nTUPLTYPE RGB\nENDHDR\n';
		assert.deepEqual([...readPam(encode(header, [0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc]), 1, 1).data],
			[0x12, 0x56, 0x9a, 255]);
	});

	it('rejects malformed headers, mismatched dimensions and missing or extra pixels', () => {
		const valid = 'P7\nWIDTH 1\nHEIGHT 1\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n';
		const failures = [
			[encode(valid, [1, 2, 3, 4]), 2, 1],
			[encode(valid, [1, 2, 3]), 1, 1],
			[encode(valid, [1, 2, 3, 4, 5]), 1, 1],
			[encode(valid.replace('DEPTH 4', 'DEPTH 3'), [1, 2, 3, 4]), 1, 1],
			[encode(valid.replace('MAXVAL 255', 'MAXVAL 300'), [1, 2, 3, 4]), 1, 1],
			[encode(valid.replace('ENDHDR\n', ''), [1, 2, 3, 4]), 1, 1],
			[encode('P6\n1 1\n255\n', [1, 2]), 1, 1],
			[encode('P6\n1 1\n255\n\n', [1, 2, 3]), 1, 1],
		] as const;
		for (const [bytes, width, height] of failures) {
			assert.throws(() => readPam(bytes, width, height),
				(error: unknown) => error instanceof RenderError && error.code === 'INVALID_OUTPUT');
		}
	});
});
