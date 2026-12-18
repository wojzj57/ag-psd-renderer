# ag-psd-renderer

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

**English** | [简体中文](README.zh-CN.md)

Render `ag-psd` documents, layers, masks and smart objects to PNG or raw RGBA with PhotoCraft.

## Overview

This package renders a public [ag-psd](https://github.com/Agamnentzar/ag-psd) document, layer, group, raster mask or smart object with PhotoCraft. The **only renderer method** is `renderer.render(target, options?)`. The renderer leaves the PSD's saved composite, thumbnail, layer bitmaps and masks untouched, so a subsequent `writePsd` still uses the bitmaps on the original object.

- **Targets:** documents, layers, groups, raster masks, real raster masks and placed smart objects.
- **Outputs:** a complete encoded PNG by default, or tightly packed RGBA8 pixels with `format: 'raw'`.
- **Adapters:** the PhotoCraft CLI in Node.js, a PhotoCraft Lite or full Web WASM module in Node.js or the browser, or your own engine through `createRenderer(callback)`.
- **Text edits:** edit text layers in memory and render again; each renderer tracks changes against the first render of every layer.
- **No fork:** uses only the public exports of `ag-psd`; no decoder patch, PhotoCraft source checkout or Rust toolchain is required.
- **Errors:** a typed `RenderError` with stable codes for invalid input, limits, CLI, WASM and pixel failures.

```mermaid
flowchart LR
    T["RenderTarget<br/>Psd · Layer · LayerMaskData · PlacedLayer"] --> R["renderer.render(target, options?)"]
    R --> A{Adapter}
    A --> CLI["PhotoCraft CLI"]
    A --> LITE["WASM Lite Engine v1"]
    A --> WEB["WASM full Web"]
    A --> CUSTOM["createRenderer(callback)"]
    CLI --> RES["RenderResult<br/>PNG or raw RGBA"]
    LITE --> RES
    WEB --> RES
    CUSTOM --> RES
```

![CLI example output: before and after editing the text layer](assets/quick-start.png)

*Output of the CLI example: the document is rendered, the text layer is edited from `OLD` to `NEW`, and the document is rendered again.*

## Contents

- [Overview](#overview)
- [Install locally](#install-locally)
- [Quick start with the CLI](#quick-start-with-the-cli)
- [Lite and full Web WASM](#lite-and-full-web-wasm)
- [Targets and options](#targets-and-options)
  - [Render result](#render-result)
  - [Render targets](#render-targets)
  - [When to pass the parent document](#when-to-pass-the-parent-document)
  - [Cropping and scaling](#cropping-and-scaling)
  - [Editing text and deleting layers](#editing-text-and-deleting-layers)
- [Errors and limits](#errors-and-limits)
- [Development and verification](#development-and-verification)
- [Provenance and license](#provenance-and-license)

## Install locally

This is a private development package. Build and pack it from this checkout with Node.js and npm.

```sh
npm ci
npm pack
```

Install the tarball in a consumer project next to the official peer dependency.

```sh
npm install ag-psd@34.2.6 /path/to/ag-psd-renderer-0.1.0.tgz
npm install canvas  # Node.js PNG pixel processing, scaling and raw fallback
```

The renderer uses the public exports of `ag-psd`; it needs no fork or decoder patch. Applications that only read PSDs can install just `ag-psd`. The tarball contains JavaScript, type declarations, documentation and attribution. Supply your own PhotoCraft executable or WASM module and any required fonts.

## Quick start with the CLI

```js
import { readFile, writeFile } from 'node:fs/promises';
import 'ag-psd/initialize-canvas.js';
import { readPsd } from 'ag-psd';
import { createPhotoCraftRenderer } from 'ag-psd-renderer/cli';

const renderer = createPhotoCraftRenderer({ executablePath: process.env.PHOTOCRAFT_CLI });
const psd = readPsd(await readFile('input.psd'), { useImageData: true, skipThumbnail: true });
const initial = await renderer.render(psd);
console.log(initial.width, initial.height, initial.format);
await writeFile('before.png', initial.data);

const title = psd.children?.find(layer => layer.text);
if (!title) throw new Error('Choose a PSD with a top-level text layer');
title.text.text = 'NEW';
const after = await renderer.render(psd);
const preview = await renderer.render(title, { crop: 'content', scale: 2 });
await writeFile('after.png', after.data);
await writeFile('title.png', preview.data);
```

The [runnable CLI example](examples/render-photocraft.mjs) creates its own PSD. Run `node examples/render-photocraft.mjs` after building. It writes the original, edited, isolated and scaled previews to `results/photocraft-example/`.

Set `executablePath`, or put `photocraft-cli` on `PATH`. An optional `tempDirectory` selects an existing parent directory. Each CLI step creates a separate temporary directory, writes a PSD snapshot, runs `info --detail` for text geometry or `convert` for PNG or uncompressed pixel output, and removes the directory on success or failure. Creating the renderer starts no process.

## Lite and full Web WASM

| Adapter | Runs in | You supply | Raw path |
| --- | --- | --- | --- |
| CLI (`ag-psd-renderer/cli`) | Node.js | PhotoCraft CLI executable | Uncompressed Netpbm (P7/P6); PNG path when the document does not qualify |
| WASM Lite (`ag-psd-renderer/wasm`) | Node.js or browser | Lite Engine v1 WASM and optional fonts | Uncompressed Netpbm with a recognized exporter; PNG decoding otherwise |
| WASM full Web (`ag-psd-renderer/wasm`) | Node.js or browser | Full PhotoCraft Web WASM and optional fonts | Uncompressed Netpbm through the same exporter |

The `ag-psd-renderer/wasm` factory is asynchronous. It accepts one trusted, uncompressed PhotoCraft Lite Engine v1 or full PhotoCraft Web WASM module (up to 256 MiB). Each optional font is a separate `Uint8Array` up to 64 MiB. Fonts are registered in order and scoped to this renderer. The WASM engines do not automatically see system or CSS fonts.

Pass either binary to the same factory. The TypeScript adapter detects the module from its exports and applies a Web Patch in memory. It leaves the supplied bytes and file untouched. No PhotoCraft source checkout, custom compilation, generated JavaScript glue or Rust toolchain is required.

```js
import { readPsd } from 'ag-psd';
import { createPhotoCraftRenderer } from 'ag-psd-renderer/wasm';

// Files selected in a bundled browser application
const renderer = await createPhotoCraftRenderer({
  wasm: new Uint8Array(await wasmFile.arrayBuffer()),
  fonts: [new Uint8Array(await fontFile.arrayBuffer())],
});
const psd = readPsd(await psdFile.arrayBuffer(), { useImageData: true, skipThumbnail: true });
const png = await renderer.render(psd);
const blob = new Blob([png.data], { type: 'image/png' });
```

Browser pixel processing uses `createImageBitmap` and Canvas 2D. Move the flow into a dedicated Worker for interactive applications. Call `initializeCanvas((w, h) => new OffscreenCanvas(w, h))` from `ag-psd` before decoding there. Read and edit the document in the same Worker.

Node.js supports ESM imports and CommonJS `require('ag-psd-renderer/wasm')`. Use `await readFile(path)` for the WASM and font byte arrays. Install `canvas` and import `ag-psd/initialize-canvas.js` for decoding and pixel operations. A whole-document PNG or an isolated `crop: 'bounds'` PNG at scale 1 can run without `canvas` when no clipping or pixel decoding is needed.

<details>
<summary><strong>How Web Patch selects a path</strong></summary>

- **Lite** uses the Engine v1 exports for PNG, text bounds and fonts. For a recognized exporter, the patch copies the PNG wrapper and any forwarding functions needed to select uncompressed output. It leaves the original functions intact. A disposable instance renders three test pixels at initialization to verify the format and low-alpha colors. If discovery or this check fails, the renderer uses the public PNG path for raw requests.
- **Full Web** exposes the module's existing PSD loader, exporter and default settings through additional exports. The same exporter accepts PNG and uncompressed output. An unrecognized full Web layout fails initialization with `WASM_INIT_FAILED`.

Each renderer reuses its compiled module. If an optional Lite patch fails WASM validation, the adapter compiles the original module instead. Each query or conversion gets an isolated WASM instance. A fork must retain compatible bindings and imports. Verify the specific binary you plan to use with the commands below.

</details>

## Targets and options

```ts
import type { Layer, LayerMaskData, PlacedLayer, Psd } from 'ag-psd';
import type { RenderWarning } from 'ag-psd-renderer';

type RenderTarget = Psd | Layer | LayerMaskData | PlacedLayer;

interface RenderOptions {
  document?: Psd;
  crop?: 'content' | 'bounds'
    | { left: number; top: number; right: number; bottom: number }
    | { x: number; y: number; width: number; height: number };
  clipDocument?: boolean;
  scale?: number;
  format?: 'png' | 'raw';
  onWarning?: (warning: RenderWarning) => void;
}

type RenderResult =
  | { width: number; height: number; format: 'png'; data: Uint8Array }
  | { width: number; height: number; format: 'raw'; data: Uint8ClampedArray };

interface PsdRenderer {
  render(target: RenderTarget, options?: RenderOptions): Promise<RenderResult>;
}
```

### Render result

Every target returns the **final pixel dimensions** after cropping, clipping and scaling. Each call owns its data buffer. For example, a 60×40 content crop at `scale: 2` returns `width: 120` and `height: 80`.

- `format: 'png'` (default) returns a complete encoded PNG file in `data`. Pass `result.data` to file writers that previously took the entire result.
- `format: 'raw'` returns tightly packed RGBA8 pixels with straight alpha. Rows start at the top left and run left to right, with four bytes per pixel and no padding. `data.length === width * height * 4`.

TypeScript infers the data type for a literal format. For a dynamic option, check `result.format` to narrow the type. The raw result also fits the `ag-psd` pixel data shape.

```ts
const { width, height, data } = await renderer.render(layer, {
  format: 'raw', crop: 'content', scale: 2,
});
const image = new ImageData(data, width, height);
```

For RGB documents with 8 or 16 bits per channel and no embedded ICC profile, the CLI, full Web and compatible Lite builds use PhotoCraft's uncompressed Netpbm export for `format: 'raw'`. This avoids PNG encoding and decoding. PhotoCraft writes RGBA (P7) or opaque RGB (P6). The renderer checks the header and byte count, adds opaque alpha when needed and takes the high byte of 16-bit samples. Unscaled raw exports can scan alpha and crop rows without loading `canvas` in Node.js.

Lite builds with a compatible public interface but an unrecognized internal exporter use PNG decoding for raw requests. All adapters keep the PNG path for documents with embedded ICC profiles, other color modes and floating-point inputs to preserve the existing profile and alpha handling. The renderer crops before scaling, so neighboring pixels outside the crop cannot bleed into its edges. Scaling uses Canvas 2D and reads back RGBA without encoding another PNG. Canvas decoding and scaling can round colors at partially transparent pixels. Install `canvas` for those operations in Node.js.

### Render targets

| Target | Example | Default output |
| --- | --- | --- |
| Document | `renderer.render(psd)` | Whole canvas, including transparent margins |
| Layer or group | `renderer.render(layer)` | Visible pixels of the isolated target |
| Raster mask | `renderer.render(layer.mask, { document: psd })` | Opaque grayscale preview of the stored mask pixels |
| Real raster mask | `renderer.render(layer.realMask, { document: psd })` | The separate real mask channel |
| Placed smart object | `renderer.render(layer.placedLayer, { document: psd })` | Current appearance of its owning layer |

Pass an existing object from the document tree. The renderer locates objects by identity, including after reordering. An isolated export shows the target even if hidden, removes its dependency on a clipping base, and preserves child visibility. A mask preview shows the stored coverage values without extending the mask's default color across the canvas. If you replace a mask's `imageData` or canvas on a layer read with `useRawData`, the renderer uses the new pixels in the document and the isolated layer too. Smart object exports use the placed appearance and available PSD data; they do not open an external file, edit embedded content or refresh a stale smart object preview.

### When to pass the parent document

Self-contained layers, groups and decoded masks can be rendered directly. Pass `{ document: psd }` when the target needs its parent, especially for `clipDocument`, a raw mask whose channels live on the owner, a `placedLayer` descriptor or linked resources.

Rendering a document also remembers its current objects for later calls on the same renderer. Pass the document explicitly for newly inserted or moved objects. A hand-built mask containing only coordinates and pixels has the same structure as an ordinary layer; pass its parent to identify it unambiguously.

### Cropping and scaling

Coordinates are unscaled, integer document pixels with the origin at the upper left. Negative positions are allowed. Right and bottom are exclusive.

- `crop: 'content'` trims to the smallest rectangle enclosing pixels with alpha greater than zero. This is the default for isolated layers, groups and placed objects. For a document it trims the rendered canvas.
- `crop: 'bounds'` keeps transparent margins inside the object's current ag-psd rectangle. For a document this is the full canvas. For a placed object the rectangle belongs to the owning layer. Missing or empty layer edges reject with `INVALID_LAYER_BOUNDS`.
- A rectangle intersects the default output window. Both forms below request the same 100 by 80 window. The output can be smaller where they overlap only part of the target.
- `clipDocument: true` also intersects an isolated export with the document canvas. It defaults to `false`. Empty intersections and fully transparent `'content'` crops reject with `EMPTY_RENDER`.
- `scale` defaults to 1. A finite positive value scales each final dimension once to `max(1, round(length * scale))`.

```js
await renderer.render(layer, { crop: { left: 10, top: 20, right: 110, bottom: 100 } });
await renderer.render(layer, { crop: { x: 10, y: 20, width: 100, height: 80 } });
```

For example, a 100×80 layer containing a centered 60×40 visible mark exports as 100×80 with `'bounds'` and 60×40 with `'content'`. For isolated targets, the renderer uses text queries to size temporary canvases and checks visible coverage and overlapping RGBA in successive expanded renders, with at most four conversions. It rejects uncertain coverage with `RENDER_EXTENT_UNCERTAIN`.

### Editing text and deleting layers

**Render once before editing text or removing all layers.** Each renderer remembers the text values of the layers in the rendered subtree on their first call. It also remembers whether the supplied document originally had layers. This state lives outside the PSD and is local to that renderer instance. The first call captures its inputs synchronously, so immediate edits affect the next render. There is no global renderer or read-time hook.

If a text layer already has a saved bitmap on its first render, PhotoCraft keeps it and reports `UNTRACKED_TEXT_BITMAP` through `onWarning` or `console.warn`. Changes made before that first call cannot be inferred. Later text, style, run and transform changes invalidate only the affected cached pixels on a temporary copy. Restoring the original text reuses its saved pixels. A new or cloned layer gets its own first-render baseline.

A document first seen with layers renders transparent after deleting all of them. A document first seen without layers uses its stored composite if available. To distinguish these cases, render the original document before emptying its tree.

## Errors and limits

The root entry exports `RenderError` with a stable `code` and optional `cause` and `diagnostics`. The root also exports the public types and `createRenderer(callback)` for custom engines. The callback receives a `RenderRequest` with the original target, resolved document and layer, mask channel, diagnostic path, normalized options and text changes. It must resolve to a `RenderResult` matching `request.options.format`. The renderer checks PNG framing and dimensions or raw RGBA length, then copies the data into a new buffer. PNG checks do not verify CRCs or decompress the image. Custom engines should snapshot any data they need before awaiting.

| Failure | Codes |
| --- | --- |
| Invalid input or geometry | `INVALID_TARGET`, `INVALID_OPTIONS`, `INVALID_LAYER_BOUNDS`, `UNSUPPORTED_GEOMETRY` |
| Output extent or size | `EMPTY_RENDER`, `RENDER_LIMIT`, `RENDER_EXTENT_UNCERTAIN` |
| Serialization and output | `PSD_WRITE_FAILED`, `INVALID_OUTPUT` |
| CLI and temporary files | `CLI_NOT_FOUND`, `CLI_FAILED`, `TEMP_IO_FAILED` |
| WASM and fonts | `WASM_INIT_FAILED`, `FONT_REGISTRATION_FAILED`, `WASM_EXECUTION_FAILED` |
| Pixel operations | `CANVAS_UNAVAILABLE`, `PIXEL_PROCESSING_FAILED` |

Temporary PSDs and outputs have a 30,000-pixel side limit and estimated surface budgets; peak process memory can be higher. The public decoder's read limits are separate. Text extent queries cover horizontal point text with translation-only transforms. Complex layouts, effects, smart filters, vector masks, color management and high bit depths depend on both the writer and engine. Pixel identity with Photoshop is not guaranteed.

## Development and verification

```sh
npm ci
npm run build
npm test
npm run test:package
npm run test:wasm -- /path/to/lite.wasm /path/to/web.wasm
npm run test:browser
npm run demo
```

- `npm test` type-checks the source and tests. Set `PHOTOCRAFT_CLI`, `PHOTOCRAFT_WASM_LITE` and `PHOTOCRAFT_WASM_WEB` to enable real engine cases. Without those paths the corresponding suites are skipped.
- `test:package` installs the tarball in a fresh directory, checks the official peer's integrity, compiles and runs CommonJS and ESM consumers, and builds a browser bundle. The engine paths enable real PNG checks and direct raw checks without `canvas` on compatible engines. The test then installs `canvas` and round-trips raw results from each engine through `ag-psd`.
- `test:wasm` accepts one or more distinct binaries. It checks direct raw export, low-alpha colors, 16-bit conversion, PNG preservation, text edits, masks, bounds and error recovery. Set `PHOTOCRAFT_VERIFY_DIR` to save PNGs and a JSON report.
- `test:browser` uses the configured WASM paths, preloads inputs on loopback and runs offline in Chromium and a Worker. Set `CHROME_PATH` for a local Chrome installation, `PHOTOCRAFT_FONT` for Lite and `PHOTOCRAFT_WEB_FONT` for Web. Otherwise use Playwright's installed Chromium.
- The engine tests expect direct raw export by default. To test a compatible Lite build that requires PNG decoding, set `PHOTOCRAFT_EXPECT_LITE_FALLBACK=1` for that run only. Run fallback builds separately from direct Lite builds.
- `npm run demo` builds `results/photocraft-web/PhotoCraft-WASM.html` for local use. Open the file and supply a WASM module and PSD, or run `node test/photocraft-web/demo-smoke.mjs /path/to/lite.wasm`.

## Provenance and license

See [NOTICE.md](NOTICE.md) for provenance and [LICENSE](LICENSE) for MIT terms.
