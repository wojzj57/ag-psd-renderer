#!/usr/bin/env node
// Changelog generation CLI. Takes {version, date, changes, repo, mode}
// on stdin and writes the section (or release notes) to stdout.
import { changelogSection, releaseNotes } from './changelog-lib.mjs';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const data = JSON.parse(input);
process.stdout.write(data.mode === 'notes'
	? releaseNotes(data)
	: changelogSection(data));
