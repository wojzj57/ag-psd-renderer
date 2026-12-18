## Summary

<!-- What does this PR change, and why? -->

## Changes

<!-- List the notable changes. Link related issues or PRs where relevant. -->

## Test checklist

- [ ] `npm ci`
- [ ] `npm test` (includes typecheck)
- [ ] `npm run build`
- [ ] `npm run test:package`
- [ ] `node node_modules/mocha/bin/mocha.js --timeout 60000 "test/release/*.spec.mjs"`
- [ ] `node test/release/integration.mjs`
- [ ] External PhotoCraft CLI / WASM Lite / WASM Web / Chromium checks, if this
      change affects rendering (state which were run and which were skipped)

## Breaking changes

<!-- Does this change public API, types, package layout or engine behaviour?
     If so, use a `!` in the Conventional Commit PR title and explain here. -->

## Notes

<!-- Anything maintainers should know: skipped external engines, follow-ups,
     release or version implications. Do not change `package.json` version or
     `package-lock.json` version fields in an ordinary PR. -->
