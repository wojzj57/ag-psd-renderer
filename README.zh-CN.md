# ag-psd-renderer

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

[English](README.md) | **简体中文**

> 本文件为 [README.md](README.md) 的中文译本；如有出入，以英文版为准。

使用 PhotoCraft 将 `ag-psd` 文档、图层、蒙版和智能对象渲染为 PNG 或 raw RGBA。

## 概览

本包使用 PhotoCraft 渲染公开的 [ag-psd](https://github.com/Agamnentzar/ag-psd) 文档、图层、组、栅格蒙版（raster mask）或智能对象（smart object）。**唯一的渲染器方法**是 `renderer.render(target, options?)`。渲染器不会改动 PSD 中已保存的合成图、缩略图、图层位图和蒙版，因此之后调用 `writePsd` 仍会使用原始对象上的位图。

- **渲染目标：** 文档、图层、组、栅格蒙版、真实栅格蒙版（real raster mask）以及置入的智能对象（placed smart object）。
- **输出：** 默认返回完整的编码 PNG；使用 `format: 'raw'` 时返回紧凑排列的 RGBA8 像素。
- **适配器：** Node.js 中的 PhotoCraft CLI，Node.js 或浏览器中的 PhotoCraft Lite / full Web WASM 模块，或通过 `createRenderer(callback)` 接入你自己的引擎。
- **文本编辑：** 在内存中修改文本图层后重新渲染；每个渲染器都会以各图层的首次渲染为基准跟踪变化。
- **无需 fork：** 只使用 `ag-psd` 的公开导出；不需要解码器补丁、PhotoCraft 源码检出或 Rust 工具链。
- **错误处理：** 带类型的 `RenderError` 与稳定错误码，覆盖非法输入、限制、CLI、WASM 和像素操作失败。

```mermaid
flowchart LR
    T["RenderTarget<br/>Psd · Layer · LayerMaskData · PlacedLayer"] --> R["renderer.render(target, options?)"]
    R --> A{适配器}
    A --> CLI["PhotoCraft CLI"]
    A --> LITE["WASM Lite 引擎 v1"]
    A --> WEB["WASM 完整 Web 版"]
    A --> CUSTOM["createRenderer(callback)"]
    CLI --> RES["RenderResult<br/>PNG 或 raw RGBA"]
    LITE --> RES
    WEB --> RES
    CUSTOM --> RES
```

![CLI 示例输出：编辑文本图层前后的对比](assets/quick-start.png)

*CLI 示例的输出：先渲染文档，再把文本图层从 `OLD` 改为 `NEW` 并重新渲染。*

## 目录

- [概览](#概览)
- [本地安装](#本地安装)
- [通过 CLI 快速上手](#通过-cli-快速上手)
- [Lite 与完整 Web WASM](#lite-与完整-web-wasm)
- [渲染目标与选项](#渲染目标与选项)
  - [渲染结果](#渲染结果)
  - [渲染目标](#渲染目标)
  - [何时传入父文档](#何时传入父文档)
  - [裁剪与缩放](#裁剪与缩放)
  - [编辑文本与删除图层](#编辑文本与删除图层)
- [错误与限制](#错误与限制)
- [开发与验证](#开发与验证)
- [来源与许可](#来源与许可)

## 本地安装

这是一个私有开发包。在本检出目录中使用 Node.js 和 npm 构建并打包。

```sh
npm ci
npm pack
```

在消费方项目中，将 tarball 与官方 peer 依赖一起安装。

```sh
npm install ag-psd@34.2.6 /path/to/ag-psd-renderer-0.1.0.tgz
npm install canvas  # Node.js 下的 PNG 像素处理、缩放与 raw 回退
```

渲染器只使用 `ag-psd` 的公开导出，无需 fork 或解码器补丁。只读取 PSD 的应用只需安装 `ag-psd`。tarball 包含 JavaScript、类型声明、文档与归属说明。请自行提供 PhotoCraft 可执行文件或 WASM 模块以及所需的字体。

## 通过 CLI 快速上手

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

[可运行的 CLI 示例](examples/render-photocraft.mjs)会自行创建 PSD。构建后运行 `node examples/render-photocraft.mjs`，它会把原始、编辑后、隔离以及缩放的预览图写入 `results/photocraft-example/`。

设置 `executablePath`，或将 `photocraft-cli` 放入 `PATH`。可选的 `tempDirectory` 用于指定一个已存在的父目录。每个 CLI 步骤都会单独创建一个临时目录，写入 PSD 快照，运行 `info --detail` 获取文本几何信息，或运行 `convert` 输出 PNG / 未压缩像素，并在成功或失败后删除该目录。创建渲染器时不会启动任何进程。

## Lite 与完整 Web WASM

| 适配器 | 运行环境 | 需要提供 | raw 路径 |
| --- | --- | --- | --- |
| CLI (`ag-psd-renderer/cli`) | Node.js | PhotoCraft CLI 可执行文件 | 未压缩 Netpbm (P7/P6)；文档不满足条件时走 PNG 路径 |
| WASM Lite (`ag-psd-renderer/wasm`) | Node.js 或浏览器 | Lite Engine v1 WASM 及可选字体 | 识别到导出器时使用未压缩 Netpbm；否则走 PNG 解码 |
| WASM 完整 Web (`ag-psd-renderer/wasm`) | Node.js 或浏览器 | 完整 PhotoCraft Web WASM 及可选字体 | 通过同一导出器输出未压缩 Netpbm |

`ag-psd-renderer/wasm` 工厂函数是异步的。它接受一个可信、未压缩的 PhotoCraft Lite Engine v1 或完整 PhotoCraft Web WASM 模块（上限 256 MiB）。每个可选字体是一个独立的 `Uint8Array`（上限 64 MiB）。字体会按顺序注册，并仅作用于当前渲染器。WASM 引擎不会自动获取系统字体或 CSS 字体。

两种二进制都可以传给同一个工厂函数。TypeScript 适配器会根据模块的导出自动识别类型，并在内存中应用 Web Patch。它不会修改传入的字节或文件。不需要 PhotoCraft 源码检出、自定义编译、生成的 JavaScript 胶水代码或 Rust 工具链。

```js
import { readPsd } from 'ag-psd';
import { createPhotoCraftRenderer } from 'ag-psd-renderer/wasm';

// 在打包后的浏览器应用中选择的文件
const renderer = await createPhotoCraftRenderer({
  wasm: new Uint8Array(await wasmFile.arrayBuffer()),
  fonts: [new Uint8Array(await fontFile.arrayBuffer())],
});
const psd = readPsd(await psdFile.arrayBuffer(), { useImageData: true, skipThumbnail: true });
const png = await renderer.render(psd);
const blob = new Blob([png.data], { type: 'image/png' });
```

浏览器中的像素处理使用 `createImageBitmap` 和 Canvas 2D。交互式应用建议将整个流程放进专用的 Worker 中。在那里解码之前，先通过 `ag-psd` 调用 `initializeCanvas((w, h) => new OffscreenCanvas(w, h))`，并在同一个 Worker 中读取和编辑文档。

Node.js 同时支持 ESM 导入和 CommonJS `require('ag-psd-renderer/wasm')`。使用 `await readFile(path)` 读取 WASM 和字体字节数组。进行解码和像素操作前，请安装 `canvas` 并导入 `ag-psd/initialize-canvas.js`。当不需要裁剪或像素解码时，整文档 PNG 或隔离的 `crop: 'bounds'` PNG（scale 为 1）可以在没有 `canvas` 的情况下运行。

<details>
<summary><strong>Web Patch 如何选择路径</strong></summary>

- **Lite** 使用 Engine v1 针对 PNG、文本边界和字体提供的导出。对于识别到的导出器，补丁会复制 PNG 包装函数，以及选择未压缩输出所需的转发函数，同时保留原始函数不变。初始化时会用一个一次性实例渲染三个测试像素，以验证格式和低 alpha 颜色。如果发现失败或检查不通过，渲染器会对 raw 请求改用公开的 PNG 路径。
- **完整 Web** 通过额外的导出暴露模块已有的 PSD 加载器、导出器和默认设置。同一个导出器同时接受 PNG 和未压缩输出。无法识别的完整 Web 布局会在初始化时抛出 `WASM_INIT_FAILED`。

每个渲染器都会复用已编译的模块。如果可选的 Lite 补丁未通过 WASM 校验，适配器会改为编译原始模块。每次查询或转换都会使用一个隔离的 WASM 实例。若基于其 fork，必须保留兼容的绑定和导入。请使用下面的命令验证你计划使用的具体二进制。

</details>

## 渲染目标与选项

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

### 渲染结果

每个渲染目标返回的都是经过裁剪、裁切（clip）和缩放后的**最终像素尺寸**。每次调用都拥有独立的数据缓冲区。例如，60×40 的内容裁剪在 `scale: 2` 下会返回 `width: 120`、`height: 80`。

- `format: 'png'`（默认）在 `data` 中返回完整的编码 PNG 文件。可以直接把 `result.data` 传给以前接收整个结果的写文件函数。
- `format: 'raw'` 返回紧凑排列、带直通 alpha（straight alpha）的 RGBA8 像素。行从左上角开始、从左到右排列，每像素 4 字节且无填充。`data.length === width * height * 4`。

当 `format` 是字面量时，TypeScript 会自动推断数据类型。若 `format` 为动态选项，请检查 `result.format` 以收窄类型。raw 结果也符合 `ag-psd` 的像素数据形状。

```ts
const { width, height, data } = await renderer.render(layer, {
  format: 'raw', crop: 'content', scale: 2,
});
const image = new ImageData(data, width, height);
```

对于每通道 8 位或 16 位、且没有嵌入 ICC 配置文件的 RGB 文档，CLI、完整 Web 以及兼容的 Lite 构建在处理 `format: 'raw'` 时会使用 PhotoCraft 的未压缩 Netpbm 导出，从而省去 PNG 编码和解码。PhotoCraft 会输出 RGBA（P7）或不透明 RGB（P6）。渲染器会校验文件头和字节数，按需补齐不透明 alpha，并取 16 位采样的高字节。在 Node.js 中，未缩放的 raw 导出可以扫描 alpha 并裁剪行数据，而无需加载 `canvas`。

公开接口兼容但内部导出器无法识别的 Lite 构建，在处理 raw 请求时会走 PNG 解码。对于嵌入 ICC 配置文件的文档、其他色彩模式以及浮点输入，所有适配器都会保留 PNG 路径，以维持原有的配置文件与 alpha 处理。渲染器先裁剪再缩放，因此裁剪范围外的相邻像素不会渗入边缘。缩放使用 Canvas 2D，并直接读回 RGBA，不会再次编码 PNG。Canvas 的解码和缩放可能会在部分透明像素处对颜色取整。在 Node.js 中进行这些操作需要安装 `canvas`。

### 渲染目标

| 目标 | 示例 | 默认输出 |
| --- | --- | --- |
| 文档 | `renderer.render(psd)` | 整个画布，包括透明边距 |
| 图层或组 | `renderer.render(layer)` | 隔离后的目标中的可见像素 |
| 栅格蒙版 | `renderer.render(layer.mask, { document: psd })` | 存储的蒙版像素的不透明灰度预览 |
| 真实栅格蒙版 | `renderer.render(layer.realMask, { document: psd })` | 独立的真实蒙版通道 |
| 置入的智能对象 | `renderer.render(layer.placedLayer, { document: psd })` | 其所属图层的当前外观 |

请传入文档树中现有的对象。渲染器通过对象标识（identity）定位目标，即使顺序发生变化也能找到。隔离导出即使目标隐藏也会显示它，解除它对剪贴基底（clipping base）的依赖，并保留子图层的可见性。蒙版预览显示存储的覆盖率数值，不会把蒙版的默认颜色扩展到整个画布。如果在以 `useRawData` 读取的图层上替换了蒙版的 `imageData` 或 canvas，文档渲染和隔离图层渲染都会使用这些新像素。智能对象导出使用置入后的外观和可用的 PSD 数据；它不会打开外部文件、修改嵌入内容，也不会刷新过期的智能对象预览。

### 何时传入父文档

自包含的图层、组和解码后的蒙版可以直接渲染。当目标需要父文档时，请传入 `{ document: psd }`，尤其是涉及 `clipDocument`、通道保存在所属图层上的 raw 蒙版、`placedLayer` 描述符或链接资源时。

渲染文档时，渲染器还会记住它当前包含的对象，供同一渲染器之后的调用使用。对于新插入或移动过的对象，请显式传入文档。只包含坐标和像素的手工蒙版与普通图层结构相同，请传入其父文档以免产生歧义。

### 裁剪与缩放

坐标是以左上角为原点、未缩放的整数文档像素。允许负坐标。右下边界为排他边界。

- `crop: 'content'` 裁剪到包含 alpha 大于 0 的像素的最小矩形。这是隔离图层、组和置入对象的默认值。对文档而言，它裁剪渲染后的画布。
- `crop: 'bounds'` 保留对象当前 ag-psd 矩形内的透明边距。对文档而言就是整个画布。对置入对象而言，该矩形属于其所属图层。缺失或空的图层边界会以 `INVALID_LAYER_BOUNDS` 拒绝。
- 矩形会与默认输出窗口求交集。下面两种写法请求的是同一个 100×80 窗口。如果矩形只覆盖目标的一部分，输出可能更小。
- `clipDocument: true` 还会把隔离导出与文档画布求交集。默认值为 `false`。交集为空或 `'content'` 裁剪完全透明时，会以 `EMPTY_RENDER` 拒绝。
- `scale` 默认值为 1。有限的正数会把每个最终维度按 `max(1, round(length * scale))` 缩放一次。

```js
await renderer.render(layer, { crop: { left: 10, top: 20, right: 110, bottom: 100 } });
await renderer.render(layer, { crop: { x: 10, y: 20, width: 100, height: 80 } });
```

例如，一个 100×80 的图层中间有一个 60×40 的可见图形，使用 `'bounds'` 时导出为 100×80，使用 `'content'` 时导出为 60×40。对于隔离目标，渲染器会使用文本查询来确定临时画布大小，并在逐次扩大的渲染中检查可见覆盖区域和重叠的 RGBA 像素，转换次数最多为四次。无法确认覆盖率时会以 `RENDER_EXTENT_UNCERTAIN` 拒绝。

### 编辑文本与删除图层

**在编辑文本或删除所有图层之前，请先渲染一次。** 每个渲染器会在首次调用时记住所渲染子树中各图层的文本值，同时记住传入的文档最初是否有图层。这份状态保存在 PSD 之外，仅属于该渲染器实例。首次调用会同步捕获输入，因此紧随其后的编辑会影响下一次渲染。不存在全局渲染器，也没有读取时钩子。

如果文本图层在首次渲染时已经带有保存的位图，PhotoCraft 会保留它，并通过 `onWarning` 或 `console.warn` 报告 `UNTRACKED_TEXT_BITMAP`。首次调用之前所做的修改无法被推断。之后的文本、样式、run 以及变换修改，只会在临时副本上使受影响的缓存像素失效。恢复原始文本则会复用其已保存的像素。新增或复制的图层会有自己的首次渲染基线。

首次渲染时包含图层的文档，在删除所有图层后渲染为透明。首次渲染时不含图层的文档，则使用已保存的合成图（如果存在）。为了区分这两种情况，请在清空图层树之前先渲染原始文档。

## 错误与限制

根入口导出 `RenderError`，其中包含稳定的 `code` 以及可选的 `cause` 和 `diagnostics`。根入口还会导出公共类型，以及用于自定义引擎的 `createRenderer(callback)`。回调会收到 `RenderRequest`，其中包含原始目标、解析后的文档与图层、蒙版通道、诊断路径、规范化后的选项以及文本变化。回调必须返回与 `request.options.format` 匹配的 `RenderResult`。渲染器会检查 PNG 框架与尺寸，或 raw RGBA 长度，然后把数据复制到新的缓冲区中。PNG 检查不会校验 CRC，也不会解压图像。自定义引擎应在 await 之前为需要的数据做快照。

| 失败类型 | 错误码 |
| --- | --- |
| 无效输入或几何 | `INVALID_TARGET`、`INVALID_OPTIONS`、`INVALID_LAYER_BOUNDS`、`UNSUPPORTED_GEOMETRY` |
| 输出范围或尺寸 | `EMPTY_RENDER`、`RENDER_LIMIT`、`RENDER_EXTENT_UNCERTAIN` |
| 序列化与输出 | `PSD_WRITE_FAILED`、`INVALID_OUTPUT` |
| CLI 与临时文件 | `CLI_NOT_FOUND`、`CLI_FAILED`、`TEMP_IO_FAILED` |
| WASM 与字体 | `WASM_INIT_FAILED`、`FONT_REGISTRATION_FAILED`、`WASM_EXECUTION_FAILED` |
| 像素操作 | `CANVAS_UNAVAILABLE`、`PIXEL_PROCESSING_FAILED` |

临时 PSD 和输出有 30,000 像素的单边限制，以及按估算的表面内存预算；进程峰值内存可能更高。公开解码器的读取限制是独立的。文本范围查询覆盖水平点文本（horizontal point text）且仅带平移变换的情况。复杂排版、效果、智能滤镜、矢量蒙版、色彩管理和高位深取决于写入器和引擎双方。不保证与 Photoshop 像素完全一致。

## 开发与验证

```sh
npm ci
npm run build
npm test
npm run test:package
npm run test:wasm -- /path/to/lite.wasm /path/to/web.wasm
npm run test:browser
npm run demo
```

- `npm test` 会对源码和测试进行类型检查。设置 `PHOTOCRAFT_CLI`、`PHOTOCRAFT_WASM_LITE` 和 `PHOTOCRAFT_WASM_WEB` 可启用真实引擎用例；未提供这些路径时，对应测试套件会被跳过。
- `test:package` 会在全新目录中安装 tarball，校验官方 peer 的完整性，编译并运行 CommonJS 与 ESM 消费方，同时构建浏览器 bundle。提供引擎路径后，它会在兼容引擎上启用无需 `canvas` 的真实 PNG 检查和直接 raw 检查。随后测试会安装 `canvas`，并把各引擎的 raw 结果经由 `ag-psd` 往返验证。
- `test:wasm` 接受一个或多个不同的二进制文件。它检查直接 raw 导出、低 alpha 颜色、16 位转换、PNG 保留、文本编辑、蒙版、边界以及错误恢复。设置 `PHOTOCRAFT_VERIFY_DIR` 可保存 PNG 和 JSON 报告。
- `test:browser` 使用已配置的 WASM 路径，在本地回环地址预加载输入，然后在 Chromium 和 Worker 中离线运行。本地 Chrome 安装可通过 `CHROME_PATH` 指定，Lite 字体用 `PHOTOCRAFT_FONT`，Web 字体用 `PHOTOCRAFT_WEB_FONT`；否则使用 Playwright 自带的 Chromium。
- 引擎测试默认要求直接 raw 导出。若要测试需要 PNG 解码的兼容 Lite 构建，请仅在当次运行中设置 `PHOTOCRAFT_EXPECT_LITE_FALLBACK=1`。回退构建应与直接 Lite 构建分开运行。
- `npm run demo` 会构建供本地使用的 `results/photocraft-web/PhotoCraft-WASM.html`。打开该文件并提供 WASM 模块和 PSD，或运行 `node test/photocraft-web/demo-smoke.mjs /path/to/lite.wasm`。

## 来源与许可

来源与归属见 [NOTICE.md](NOTICE.md)，MIT 条款见 [LICENSE](LICENSE)。
