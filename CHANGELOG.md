# Changelog

## [0.3.3](https://github.com/Johnsonpipi/Auro/releases/tag/v0.3.3) · 2027-01-02

### Added

- **Unified Design Assets hub** (`src/prep/DesignLibraryPage.tsx`): merged **Templates** and **Assets** into a single sidebar workspace (`设计资产 / Design Assets`) with instant topbar tab switching (`Templates | Assets`), smart cross-tab drag-and-drop routing (images/SVGs route to Assets; PDF/HTML/PPTX design docs route to Templates), and updated `⌘K` / `Ctrl+K` quick actions.
- **Redesigned full-screen Presenter view & 60fps synced live pointer** (`src/presenter/`, `electron/stage-pointer.ts`): full-screen dual-display console with Balance / Focus / Script layout presets, slide strip drawer, inline meeting recording controls, and 60fps live laser/cursor pointer synchronization onto the audience Stage.
- **Decoupled multi-display safety & automatic temporary extend** (`electron/window-visibility.ts`, `electron/displays.ts`, `electron/display-mirror-switch.ts`, `src/prep/shared/DisplayLayoutPicker.tsx`): independent Stage and notes display selection, screen identification overlays, per-display mirror safety detection, and fail-closed temporary mirror-to-extend switching with automatic restore and a crash-recovery journal.
- **Deep Knowledge Base engine & deck fact-checking** (`electron/wiki-fact-check.ts`, `electron/wiki-fact-ledger.ts`, `src/prep/studio/FactCheckPanel.tsx`, `electron/brief-reader.ts`): native `.xlsx` parsing, structured `.docx` table/heading extraction and PDF page markers; structured fact ledger, change-impact alerts, wiki page history snapshots, source versioning/purge, batch inbox categorization with AI cluster preview, and provenance-backed deck fact-checking with reference backflow in Studio and Deck Workbench.

### Changed

- Adopted a macOS optical typography scale across the workspace, scaled up shared, overview and workbench topbars with calibrated anti-squeeze reflow thresholds, and pinned the overview toolbar view-mode switcher to Row 1 right when wrapped across Projects, Templates and Assets.
- Updated repository and website documentation with dedicated English and Chinese screenshots (`assets/screenshots/` and `assets/screenshots/zh/`, mirrored to `site/assets/screenshots/`), including the new Design Assets gallery view.
- Improved startup, rendering, export, and Knowledge Base performance: parallelized boot with lazy HUD/Mini creation and lazy English locale/Studio workspace loading, reduced GPU tile memory and cached `studio://` cover frames, offloaded PPTX export and Wiki fact-checking to worker threads (`pptx-export-worker`, `wiki-fact-check-worker`), pooled PDF/inspector windows, and added inverted-index BM25 retrieval with LRU caching and headless CLI compilation.

### Fixed

- Eagerly styled the settings modal backdrop to prevent first-open homepage layout shift.
- Hardened IPC, window pool, worker lifecycle, Wiki locale/BM25/ASR, Presenter 1 Hz PDF rendering, CSS split, and packaging runtime dependency pruning (`*.map`, `*.d.ts`, `types/`).

## [0.3.2](https://github.com/Johnsonpipi/Auro/releases/tag/v0.3.2) · 2027-01-01

### Added

- **Full English UI & live language switching** (`electron/i18n.ts`, `electron/locales/`, `src/shared/useUiLocale.ts`): choose **System**, **English**, or **简体中文** in **Settings → Appearance → Language**. Defaults to English on English operating systems and Simplified Chinese otherwise, updating every window (Prep, Prompter HUD, Mini Controller, Presenter Console, Full-screen Stage, and embedded deck controls) immediately without losing edits, scroll positions, or active recordings.
- **English authoring, charts, showcase, playbooks & template previews**: localized all 8 built-in design systems (including English `style.en.md` guides and `preview-en.jpg` covers), all 8 built-in Deck Playbooks with English `/` slash commands (`/solution`, `/product`, `/manual`, `/bp`, `/review`, `/research`, `/keynote`, `/tech`, `/auto`), English Point-and-Edit chart commands and currency/unit formatting, English word-count pacing (`pace.ts`), bilingual Wiki placeholders and `[Source: ...]` citations, and localized macOS/Windows system TTS voices.
- **Platform installer & permission localization**: added macOS `en.lproj` / `en_GB.lproj` `InfoPlist.strings` with deterministic `CFBundleDevelopmentRegion` fallback and bilingual Simplified Chinese / English metadata in the Windows `.exe` and NSIS Setup installer.

### Changed

- Preserved deck content language across chart generation, showcase compilation, and PPTX speaker-notes export independently of the active UI language.
- Updated English documentation, `site/` guides, `404.html` base-path handling, `llms.txt` / `llms-full.txt`, and removed unreferenced static site icon assets.

### Fixed

- Fixed English Q&A badge truncation (raising the cap from 10 to 28 characters) and canonicalized built-in badge filters across live language switches so objection Q&As stay intact and mixed-locale filters never empty or duplicate.
- Fixed English Studio Agent `explicitRebuild()` recognition, multi-slide `Only edit slide 2 and slide 3` / negated `Don't just edit this slide` / `to N%` scope parsing, and natural English `linkedEditRequest()` sync authorization.
- Fixed Ant Design `Segmented`/`Select`/`AutoComplete` option arrays, `CardView`, `ErrorBoundary`, `InlineAttachmentEditor`, and memoized hooks that previously retained stale labels after a live language switch, plus main-process window-title and HUD/Live snapshot refresh.
- Fixed unescaped `\npm` in the Windows Codex path placeholder, lazy FFmpeg missing-binary error localization, English template `<title>` sample-residue detection, English currency prefix formatting on chart growth annotations and donut totals, and cross-language Windows Start Menu uninstall shortcut cleanup on upgrade.

## [0.3.1](https://github.com/Johnsonpipi/Auro/releases/tag/v0.3.1) · 2026-12-31

### Added

- **Cross-session PPT Asset Library** (`src/prep/assets/`, `electron/asset-*.ts`): local content-addressed storage (`assets/`) with global and project scopes, automatic hash deduplication, light/dark brand default logos, Copy-on-Use isolation per deck, `studio://assets` SVG hardening, and global search (`⌘K` / `Ctrl+K`) coverage for assets.
- **293 built-in offline icons** (`resources/ppt-studio/builtin-icons/remix-subset.json`): monochrome SVG icon subset (RemixIcon) with offline BM25 search, automatic slide theme tinting, and dual-track OOXML `asvg:svgBlip` vector + 3× PNG fallback PPTX export.
- **Studio asset reuse & AI workflows**: `@` mentions and asset picker across Studio Hub, Composer and Point-and-Edit, canvas drag-and-drop onto `<image-slot>`, zero-LLM quick icon/image swapping, read-only agent/MCP asset lookup tools (`search_asset_library`, `inspect_library_assets`), optional background AI tagging with manual field locks and cross-project cache isolation, batch operations, `.zip` pack import/export, and in-place file replacement with undoable outdated-asset sync.
- **Separate Slide vs. Script model configuration**: independent model, engine and thinking-effort memory for the PPT Slides (`deck`) channel and the Script (`script`) channel across Studio chat, one-click script generation/polishing, external `.pptx`/`.pdf` deck script generation and rewrites, and **Settings → Studio Engine**.

### Changed

- Migrated **Deck Playbooks** management from the Templates modal into **Settings → Deck Playbooks**, persisting the dual template + playbook extraction toggle, localizing delivery/chrome labels, showing `/` slash commands inline, and adding an inline specification reader with one-click copy.
- Refined the Asset Library gallery UI, empty states, picker footer layout, compact card selection checkboxes, and Studio Hub bottom toolbar spacing.

### Fixed

- Fixed a Settings modal crash triggered when clicking the topbar **Configure Model** chip (`ApiKeyChip` / `openEngineSettings` event argument guard).
- Enforced unsaved-edit leave confirmation (`wikiEditDirty` and `deckEditing`) before launching sample-document playbook extraction from Settings.
- Routed external deck script generation, single-slide rewrites, and timing rewrites through the dedicated `script` channel model and readiness checks instead of falling back to the global default model.
- Hardened asset AI semantic caching (`schemaVersion: 2` cross-project isolation), per-record non-shareable `aiMeta` persistence across restarts, coalesced Vision queue replacement races, pending-status recovery on startup, Showcase sync signature recompilation, video-slot binding protection, mixed upload retention, 500-item ZIP archive limits, and per-asset mandatory vs. style-reference role inference (preventing reference logos from overriding brand defaults).

## [0.3.0](https://github.com/Johnsonpipi/Auro/releases/tag/v0.3.0) · 2026-12-29

### Added

- Dual-screen Presenter Console (`src/presenter/`) for extended displays during live talks: shows the active slide preview, next-slide preview, synchronized cue cards or verbatim script, elapsed/budget pacing clock, blackout toggle, screen swap, and theme swatches (Dark / Light / High Contrast).
- Spoken term aliases (`spokenAliases`) in **Settings → Script & Timing** so code identifiers, abbreviations, and long terms follow consistent spoken wording across generated scripts.
- Gemini 3.8 TTS upgrade (`gemini-3.8-flash-tts` / `gemini-3.8-flash-lite-tts`) using the Interactions API (`/v1beta/interactions`), automatic Mandarin (`cmn-CN`) language locking for Chinese-dominant scripts, consistent baseline delivery metadata, native RIFF WAV passthrough, and paginated Gemini Voices API (`/v1beta/voices`) integration for native Chinese and custom `voice_...` profiles.

### Changed

- Unified presentation controls across single-screen HUD, dual-screen Presenter Console, mini controller, and fullscreen stage, with hardened window-visibility and capture-protection state handling.
- Scoped **Settings → Prompter & Show** controls to the active preview tab (Single-screen Floating Bar vs Dual-screen Presenter Console) so switching themes or layout options stays on the selected surface.
- Upgraded oral script generation prompts and 0 ms deterministic speakability checks (catching semicolon run-ons, breathless clauses, meta back-references, raw math symbols, timestamp dumps, and cross-slide dangling answer openers), trimmed the default banned-word list to 3 items with a one-click clear action, and replaced storyboard "Smooth all" with full "Regenerate" (with overwrite confirmation when manually edited slides exist).

### Fixed

- Unified `spokenAliases` resolution between Settings UI and prompt generation so edits and explicit clears take effect even when a custom speaking style is active.
- Scoped Gemini voice loading to model capability (preventing legacy 2.5/3.1 models from selecting incompatible custom voices), isolated per-category voice caching against partial API failures, and prevented English talks containing occasional Chinese place names from locking `cmn-CN`.
- Passed real preceding-slide context to cross-slide dangling-answer checks (supporting partial ranges and 2-slide decks) and attached read-only reference slides to external PPT cross-slide deduplication polish.

## [0.2.1](https://github.com/Johnsonpipi/Auro/releases/tag/v0.2.1) · 2026-12-28

### Fixed

- Windows now accepts an Antigravity CLI installation folder or executable path on any drive. Auro reports invalid custom paths and checks the registered Windows PATH when detecting agy automatically.
- Antigravity connection checks now require available models and a successful Studio MCP handshake and tool listing. Sign-in and account verification failures show separate guidance.
- Studio retries a missing Antigravity MCP connection once with a fresh session before any tool has run. This avoids repeating edits.

## [0.2.0](https://github.com/Johnsonpipi/Auro/releases/tag/v0.2.0) · 2026-12-27

### Added

- Deck Playbook engine with 8 built-in playbooks (`solution-pitch`, `product-showcase`, `user-manual`, `business-plan`, `work-review`, `industry-research`, `keynote-speech`, `tech-review`), custom playbook extraction from reference documents, `live-talk` / `training` / `handout` delivery modes, and `/` slash commands to pin or switch playbooks across Studio Hub, Composer and PPTX import.
- Editable showcase primitives (`window-frame`, `ui-callout`, `step-rail`, `bento-showcase`) with manual screenshot `autoFocus` framing, magnified detail callouts, uploaded screenshot and video keyframe inspection, Point-and-Edit preservation, and native grouped PowerPoint export with `<a:srcRect>` cropped images.
- Archive import and export for custom style template packages and custom playbooks, plus Electron showcase PPTX export regression coverage (`npm run test:showcase`).

### Changed

- Reused persistent `withAgyJsonSession` sessions across contiguous 2–3 slide micro-batches during Antigravity CLI deck builds, raised the initial outline chunk size to 8 slides, gated media-inspection tools on uploaded assets and adapted post-deck delivery cards for `handout` exports with live `X / Y` serial image-generation progress.
- Enforced per-playbook title length budgets (`titleMaxChars`) in outline copy checks and broadened `studio-charts` parsing to cover donut aliases, trailing annotation columns and unordered categorical series summaries without cross-category deltas.

### Fixed

- Restored the post-deck image-completion delivery card across partial-failure slide recoveries (`promoteDeckReadyIfCompleted`), preserved fixed-frame cover and closing AI image slots when inner slides use screenshots, kept Step 3 script completion strict until every slide has a script and stopped `write_slide` recovery prompts from drafting unnecessary full scripts.
- Degraded missing chart data gracefully to HTML slides during multi-slide builds, fixed `studio-charts` prose ratio misreads and parenthetical qualifier unit parsing, caught rotated and absolutely positioned text overlaps in `deck_checks.js`, and fixed split-span `page-total` numbering, low-contrast template footers, stale empty-slot warnings and unreferenced `tpl-*` scaffold cleanup.
- Hardened Studio agent tool calls against JSON-stringified arguments, double-escaped markdown newlines, empty `patch_outline` calls and missing `projectName` fields, and prevented `editableFrame` from wiping AI `<image-slot>` `data-prompt` values.

## [0.1.5](https://github.com/Johnsonpipi/Auro/releases/tag/v0.1.5) · 2026-12-26

### Added

- Open global search with `⌘K` or `Ctrl+K` to find projects, decks, meetings, wiki content, settings and commands.
- Reorder slides in the outline by dragging the handle or using Space and the arrow keys.
- Select slide elements for targeted edits, update supported ECharts data points and export chart labels and shapes as editable PowerPoint objects.

### Changed

- Unified file drops across the main workspace. Floating controls adjust to available space, and numeric indicators animate as values change.
- Bundled PDF.js character maps and standard fonts for offline PDF rendering. Windows now checks the 80 MB template PDF limit before copying the file.
- Expanded desktop smoke tests to cover search, file drops, outline sorting, Chinese PDF import and editable PPTX export.

### Fixed

- Isolated script progress and sidebar selection for decks that share a title.
- Kept references with identical filenames from different folders separate. Reimporting the same path updates the existing reference.
- Preserved the Studio draft when all attachments fail to import. Damaged PDFs now produce a distinct error from scans without readable text.
- Fixed clipped labels, hidden text appearing in PPTX files and false warnings for empty layout elements. Export now identifies slides that need review.
- Handled literal percent signs in image filenames and improved save errors for long paths, locked files and unwritable folders on Windows.

### Other changes since 0.1.1

- Updated Electron to 45.8.2 and fixed quitting the macOS app with a single press of `⌘Q`.
- Hardened HTML/CSS/SVG sanitization and standalone HTML export against fixed-point, CSS quote-parity, and SVG namespace bypasses, upgraded Studio static cover previews to sandboxed iframes with AST-level `<head>` sanitization and project-scoped CSP, and hardened Windows CLI `.cmd`/`.bat` argument validation and process-tree cleanup.
- Fixed backend reliability and isolation issues across keychain negative-caching and atomic writes, HTTPS-only provider key matching, cross-platform shortcuts and display handling, streaming LLM/TTS timeouts and multi-profile isolation, Wiki compiler model gating and citation provenance, meeting read-only peek and stereo echo deduplication, PDF/PPTX media handling, NSIS `$` escaping, and tag-version validation in the manual macOS build workflow.
- Hardened Studio, Workbench, Live, Wiki, and Project UI flows against async race conditions, asset URL leakage, Esc/portal overlay conflicts, Windows shortcut conflicts, large-transcript rendering bottlenecks, and copy-audit guardrails.
- Added the read-only `audit_deck_copy` Studio Agent tool (available across Builtin API, Antigravity, Claude Code, and Codex CLI), visible-HTML copy extractor (stripping hidden DOM subtrees and preserving metric symbols), user custom banned-word auditing, read-only scope protection for pure copy-inspection prompts, and zero-noise high-signal passive guardrails on text-changing slide edits.
- Added configurable LLM Wiki compiler model selection in Settings (supporting custom API profiles and sandboxed Antigravity / Claude Code / Codex CLI engines), drag-and-drop visual feedback with inline compilation progress in the Raw Sources sheet, topbar breadcrumb overflow protection, editorial sheet close button drag-region fix, and isolated `Auro Dev` profile for unpackaged development runs.
- Upgraded Project Space, Templates, Meetings, Studio Detail, and Settings to the unified Calm Paper design system with matte plinth cards, grid/list view switching, monochrome focus states, and integer typography scale.
- Switched project Q&A to on-demand `search_wiki` retrieval with native CLI multi-turn session resume (including structured `isResumeError` fallback), opt-in CLI/API web search, project home model selector, and collapsible source trays.
- Optimized streaming runtime rendering performance and added meeting recording pause/resume/discard controls, mini-window pause sync, and early ASR API key reminders.
- Fixed review and E2E findings across web-search closure state, single-PPTX redesign forwarding, ASR key modal Esc handling, discard rollback, pause-adjusted slide timeline, 1-minute minimum talk duration, PowerPoint permission guidance, script empty-state clarity, initial QA practice count, and topbar split-button styling.
- Added Windows 10/11 (x64) support: compact custom window controls, Win32 `QueryDisplayConfig` mirror detection, PowerPoint COM bridge, cross-platform PDF/RTF/HTML/audio/SAPI5 TTS support, CLI `.cmd` launcher, and NSIS `Setup.exe` packaging (`npm run package:win`).
- Redesigned the Project Space into an editorial home layout with direct handoff to PPT Studio and deep-linked project memory items.
- Fixed data integrity and reliability issues across meeting retranscribe preservation, selective memory archival, per-fact commit tracking, project deletion rollback, atomic Studio sync, cross-project draft/chat isolation, and Windows API key clearing.

## [0.1.1](https://github.com/Johnsonpipi/Auro/releases/tag/v0.1.1)

- Replaced example projects and screenshots with fictional material and rebuilt template previews.
- Documented local storage, cloud processing, recording permissions and private security reporting.
- Updated Vite and its build dependencies. The project now declares Node.js 22.12.0 as its minimum version.
- Switched inline script comparisons to jsdiff and removed remote font links from built-in layout files.
- Included runtime license texts in the macOS app and separated CI checks from manual packaging.
