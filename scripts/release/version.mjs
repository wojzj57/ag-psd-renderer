#!/usr/bin/env node
// Version computation CLI used by workflow steps and local verification.
// Reads a JSON plan description from stdin, emits `next` (or empty) on stdout.
import { computePlan } from './plan.mjs';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const plan = computePlan(JSON.parse(input));
if (plan.next) process.stdout.write(plan.next);
