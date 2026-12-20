# Third-party notices

The [MIT license](LICENSE) applies to Auro's original code. Dependencies, external components, brand marks and artwork retain their own terms. The MIT notice does not grant rights in third-party names or logos.

## Runtime and application libraries

| Component | License or source of terms |
| --- | --- |
| Electron | [MIT](https://github.com/electron/electron/blob/main/LICENSE) |
| Chromium and bundled components | See the Electron distribution's LICENSES.chromium.html |
| React, React DOM, Ant Design and parse5 | MIT |
| JSZip | MIT option under its dual license |
| PDF.js (pdfjs-dist) | [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| diff (jsdiff) | BSD-3-Clause |
| Remix Icon for React | [Remix Icon License 1.0](licenses/RemixIcon.txt) |

Exact versions and transitive dependencies are recorded in [package-lock.json](package-lock.json).
The macOS packaging script writes these notices, Electron and Chromium notices, and license texts from installed runtime dependencies into the app's <code>Contents/Resources/licenses/</code> directory. See [the collection script](scripts/third-party-licenses.mjs).

## Writing analysis

Parts of the presentation text checks in [studio-copy-rules.ts](electron/studio-copy-rules.ts) reference and adapt [lieflat-less-ai-tone](https://lieflat.work/skills/less-ai-tone/), © 2026 shiujan. The identified material is licensed under [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/). See the [upstream license notice](licenses/lieflat-less-ai-tone.txt). Auro adapts word groups and writing checks for slide outlines and spoken scripts. The MIT license for Auro's original code does not override the noncommercial restriction. No commercial redistribution permission for that material is asserted.

## Studio resources

The presentation runtime includes starter components identified in the source headers of [deck-stage.js](resources/ppt-studio/runtime/deck-stage.js) and [image-slot.js](resources/ppt-studio/runtime/image-slot.js). HTML export embeds these components. The editable PPTX and template conversion code also records its upstream sources. These components, bundled layouts, images and logos require separate provenance and redistribution checks before wider distribution. No additional permissions for them are implied here.

CLI integrations use separately installed programs. Their service terms apply when you connect an account. Vendor names and logos identify the supported providers and do not imply endorsement.
