#!/usr/bin/env node
// Ensure the packed artifacts are exactly one tarball, then record its digest.
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { releaseTag } from './conventional.mjs';
import { sha256 } from './release-state.mjs';

const dir = process.argv[2];
if (!dir) {
	console.error('Usage: verify-artifacts.mjs <artifact-dir>');
	process.exit(2);
}
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const tarball = `ag-psd-renderer-${version}.tgz`;
const files = (await readdir(dir)).sort();
assert.deepEqual(files, [tarball], `Unexpected pack output: ${files.join(', ')} (expected exactly one .tgz)`);
const bytes = await readFile(join(dir, tarball));
const digest = sha256(bytes);
await writeFile(join(dir, 'SHA256SUMS'), `${digest}  ${tarball}\n`);
console.log(`${releaseTag(version)}: ${tarball} ${bytes.length} bytes, SHA256 ${digest}`);
