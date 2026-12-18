# Source and attribution

The rendering core, PhotoCraft adapters, tests, examples and documentation are
adapted from the MIT-licensed [wojzj57/ag-psd renderer work](https://github.com/wojzj57/ag-psd/tree/28abc4eda40322866b55efbfd4f17d4e26c61f5e/src/renderer)
by wojzj57 at commit `28abc4eda40322866b55efbfd4f17d4e26c61f5e`.
The comparison base is [Agamnentzar/ag-psd 34.2.6](https://github.com/Agamnentzar/ag-psd/tree/78f9bf6379f85463d0ff0ef8533ae86ba077b205).
The original copyright notice and MIT terms are in [LICENSE](LICENSE).

This package uses the public API of the separately installed ag-psd package.
It contains no ag-psd reader or writer implementation, image or brush assets
from that repository, PhotoCraft binaries or fonts. The licenses of the
separately supplied engine and font files apply to those files.

PhotoCraft CLI and WASM builds are supplied by the caller. This project
does not fetch, patch or compile PhotoCraft source code.
