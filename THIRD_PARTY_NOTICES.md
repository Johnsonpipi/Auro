# Third-party notices

The [MIT license](LICENSE) applies to Auro's original code. Dependencies, external components, brand marks and artwork retain their own terms. The MIT notice does not grant rights in third-party names or logos.

## Runtime and application libraries

| Component | License or source of terms |
| --- | --- |
| Electron | [MIT](https://github.com/electron/electron/blob/main/LICENSE) |
| Chromium and bundled components | See the Electron distribution's LICENSES.chromium.html |
| React, React DOM, Ant Design and parse5 | MIT |
| [react-dropzone](https://github.com/react-dropzone/react-dropzone) | MIT |
| [Floating UI](https://github.com/floating-ui/floating-ui) and [NumberFlow](https://github.com/barvian/number-flow) | MIT |
| [cmdk](https://github.com/pacocoursey/cmdk) and [dnd kit](https://github.com/clauderic/dnd-kit) | MIT |
| [Apache ECharts](https://github.com/apache/echarts) | Apache License 2.0. See the package's `LICENSE` and `NOTICE` files. |
| [ZRender](https://github.com/ecomfe/zrender) | BSD-3-Clause |
| JSZip | MIT option under its dual license |
| PDF.js (pdfjs-dist) | [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| diff (jsdiff) | BSD-3-Clause |
| Remix Icon for React | [Remix Icon License 1.0](licenses/RemixIcon.txt) |

Exact versions and transitive dependencies are recorded in [package-lock.json](package-lock.json). After `npm ci`, the installed packages under `node_modules/` contain their respective license and notice files. The [macOS](scripts/package-mac.mjs) and [Windows](scripts/package-win.mjs) packaging scripts list the main-process dependencies included on each platform. The [license collection script](scripts/third-party-licenses.mjs) writes these notices, Electron and Chromium notices, and runtime license texts to `Contents/Resources/licenses/` on macOS and `resources/licenses/` on Windows.

Apache ECharts is copyright 2017–2026 The Apache Software Foundation. This product includes software developed at [The Apache Software Foundation](https://www.apache.org/). ZRender is copyright © 2017 Baidu Inc.

The [PDF asset build](vite.config.mts) copies PDF.js character maps and standard fonts into `build/renderer/pdfjs/` with their accompanying notices. See `cmaps/LICENSE` for Adobe character maps and `standard_fonts/LICENSE_FOXIT` and `standard_fonts/LICENSE_LIBERATION` for the font files.

## Writing analysis

Parts of the presentation text checks in [studio-copy-rules.ts](electron/studio-copy-rules.ts) reference and adapt [lieflat-less-ai-tone](https://lieflat.work/skills/less-ai-tone/), © 2026 shiujan. The identified material is licensed under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). See the [upstream license notice](licenses/lieflat-less-ai-tone.txt). Auro adapts word groups and writing checks for slide outlines and spoken scripts. The MIT license for Auro's original code does not override the noncommercial restriction. No commercial redistribution permission for that material is asserted.

## Studio resources

The offline bundled icon subset in [remix-subset.json](resources/ppt-studio/builtin-icons/remix-subset.json) is derived from Remix Icon under the [Remix Icon License 1.0](licenses/RemixIcon.txt).

The presentation runtime includes starter components identified in the source headers of [deck-stage.js](resources/ppt-studio/runtime/deck-stage.js) and [image-slot.js](resources/ppt-studio/runtime/image-slot.js). HTML export embeds these components. The editable PPTX and template conversion code also records its upstream sources. These components, bundled layouts, images and logos require separate provenance and redistribution checks before wider distribution. No additional permissions for them are implied here.

CLI integrations use separately installed programs. Their service terms apply when you connect an account. Vendor names and logos identify the supported providers and do not imply endorsement.


## Auro website

- [GSAP and ScrollTrigger](site/scripts/vendor/) are distributed with the [GreenSock standard license](https://gsap.com/standard-license/) notices in the source files.
- [DM Sans](site/assets/fonts/dm-sans-LICENSE.txt), [Gilda Display](site/assets/fonts/gilda-display-LICENSE.txt) and the Auro Serif subset of [Source Han Serif](site/assets/fonts/source-han-serif-LICENSE.txt) include their SIL Open Font License texts.
- The GitHub mark in [ui.svg](site/assets/icon/ui.svg) comes from Ant Design Icons. The file includes its MIT notice.
- The globe reflection uses [Alps Field by Andreas Mischok](https://polyhaven.com/a/alps_field) from [Poly Haven](https://polyhaven.com/license) under CC0.
