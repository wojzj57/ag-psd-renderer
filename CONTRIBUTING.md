# Contributing

Thanks for contributing to `ag-psd-renderer`. This is a single npm package; all
changes go through a pull request against `main`.

## Setup

- Node.js 22 or 24 and npm 11 (or the npm bundled with those Node versions).
- `npm ci` installs exactly the locked dependencies.

```sh
npm ci
npm test          # typecheck + unit tests
npm run build     # tsc -> dist/
npm run test:package   # pack, install in a temporary consumer, check ESM/CJS/types/browser
node node_modules/mocha/bin/mocha.js --timeout 60000 "test/release/*.spec.mjs"
node test/release/integration.mjs
```

The last two commands run the release-automation unit tests (including a mock
GitHub API for the PR validator) and the CI workflow behavior checks. They are
invoked directly rather than through an npm script so the package manifest
stays identical to the published 0.1.0 baseline.

`npm test` includes `npm run typecheck`. The release scripts under
`scripts/release/` are plain Node.js `.mjs` files with no extra runtime
dependencies; `test/release/` contains their tests.

## External engines

The renderer delegates rasterization to **externally supplied** PhotoCraft CLI
or WASM builds, plus fonts. They are not downloaded, patched, bundled or
uploaded by CI. To run the optional acceptance suites locally, set:

| Variable | Meaning |
| --- | --- |
| `PHOTOCRAFT_CLI` | Path to a PhotoCraft CLI executable |
| `PHOTOCRAFT_WASM_LITE` | Path to the Lite WASM module |
| `PHOTOCRAFT_WASM_WEB` | Path to the full Web WASM module |

Then run `npm run test:wasm`, `npm run test:browser` and `npm run demo` (the
browser suite needs Playwright Chromium). CI on GitHub-hosted runners does not
have these engines: those checks are reported as skipped, never claimed as
passing. `canvas` is an optional peer dependency used for Node.js pixel work.

## Forks and pull requests

1. Fork the repository and create a branch from `main`.
2. Make the change, add tests, and run the commands above.
3. Open a PR to `main` and fill in the PR template. PRs from forks run in a
   read-only context with no secrets.
4. The `CI` workflow validates the PR title and version fields, then runs the
   Ubuntu/Windows × Node 22/24 matrix. `CI / Required` is the branch
   protection check; every matrix job must pass.
5. A maintainer merges with **Squash Merge**. Do not push directly to `main`.

## PR title and version rules

The **squashed merge commit title is the PR title**, so the PR title must be a
[Conventional Commit](https://www.conventionalcommits.org/en/v1.0.0/):

```
<type>[optional scope][!]: <description>
```

Examples: `feat: add a target`, `fix(wasm): reject empty crop`,
`feat!: change the engine ABI`.

- `feat` → minor bump; `fix`, `perf`, `refactor`, `revert` → patch bump.
- `docs`, `test`, `ci`, `chore`, `style` → no release.
- A breaking change (`!`) takes priority: before 1.0.0 it bumps minor, from
  1.0.0 it bumps major. Only a maintainer-triggered
  `Prepare Release` → `First stable release` dispatch from `main` can produce
  1.0.0, and that too goes through a version PR.

Versions are computed **from merged PR titles since the last actual release**,
not from individual development commits. Ordinary PRs must not change
`package.json` `version`, or `package-lock.json` `version` /
`packages[""].version`; normal dependency changes are fine. After a merge,
`Prepare Release` maintains a single `automation/release` PR with the computed
version and changelog. Only that strictly validated PR is auto-merged. The
resulting tag, npm publish (Trusted Publishing / OIDC with provenance) and
GitHub Release are produced from one and the same tested tarball.

Do not create tags, releases or version bumps by hand, and do not add
Release Please, Changesets, ESLint or Prettier: versioning and changelog
generation are implemented by the in-repository scripts.

## Maintainer operations

- **Ordinary PRs:** the maintainer chooses the **Squash Merge**, or ticks
  auto-merge manually once the required checks pass. Ordinary PRs are never
  auto-merged by automation. A strictly validated `automation/release` PR is
  the only one for which automation enables auto-merge.
- **First stable release:** the maintainer triggers `Prepare Release` →
  `First stable release` explicitly from `main`. That authorization is bound
  to the exact `main` SHA of the run (its `head_sha`, which is also the release
  PR's base). If `main` advances while waiting, re-trigger explicitly from the
  new `main`; do not reuse the old run.
- **Publish recovery:** if the original push-triggered `Publish` run already
  uploaded its artifact, dispatch `Publish` from `main` within the 30-day
  artifact retention with `release_sha` set to the full 40-character SHA of the
  original release merge. Recovery reuses that run's already-tested artifact;
  it does not rebuild, repack or publish a second version. If the original run
  failed before creating the tag or uploading the artifact, re-run the failed
  jobs of that original run instead of dispatching a recovery. Any mismatch in
  the package, tag, release, checksum or registry integrity stops the workflow
  for manual verification.

## License

By contributing you agree that your contribution is licensed under the MIT
License in [LICENSE](LICENSE), and that your commits are signed off under the
Developer Certificate of Origin (`git commit -s`). See
[NOTICE.md](NOTICE.md) for the adapted source attribution.
