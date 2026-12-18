#!/usr/bin/env node
// Self-check that the npm bundled with the setup-node Node 24 satisfies the
// Trusted Publishing minimum. No global install, no network, no npm ci.
import { execFileSync } from 'node:child_process';
import { compareVersions, MIN_NPM } from './release-state.mjs';

const current = execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim();
if (compareVersions(current, MIN_NPM) < 0) {
	throw new Error(`npm ${current} is too old; Trusted Publishing requires >= ${MIN_NPM} (use Node 24)`);
}
console.log(`npm ${current} satisfies Trusted Publishing (>= ${MIN_NPM})`);
