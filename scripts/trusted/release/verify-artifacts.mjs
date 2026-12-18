#!/usr/bin/env node
// Ensure the packed artifacts are exactly one tarball + SHA256SUMS.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { releaseTag } from './conventional.mjs';

const dir = process.argv[2];
assert.ok(dir, 'Usage: verify-artifacts.mjs <dir>');
const version = JSON.parse(await readFile('package.json', 'utf8')).version;
const tarball = `ag-psd-renderer-${version}.tgz`;
const files = (await readdir(dir)).sort();
assert.deepEqual(files, [tarball], `Unexpected pack output: ${files.join(', ')}`);
const bytes = await readFile(join(dir, tarball));
const digest = createHash('sha256').update(bytes).digest('hex');
await writeFile(join(dir, 'SHA256SUMS'), `${digest}  ${tarball}\n`);
console.log(`${releaseTag(version)}: ${tarball} ${bytes.length} bytes, SHA256 ${digest}`);
