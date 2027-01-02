<div align="center">

<img src="assets/icon/auro.png" width="72" height="72" alt="Auro app icon">

# Auro

### Open-source AI presentation studio and stealth teleprompter for macOS & Windows

**Generate editable PPTX decks with AI, rehearse to a time budget, and present with a capture-protected teleprompter.**<br>
Auro is a local-first desktop app that brings meeting notes, project knowledge, AI slide creation (built-in agent or Claude Code, Codex & Antigravity CLI), rehearsal, and live presenting into one workspace.<br>
Projects are stored locally. Cloud features send relevant content to the services you select. Read the [privacy guide](PRIVACY.md) before importing sensitive material.

![macOS](https://img.shields.io/badge/macOS-000000?logo=apple&logoColor=white) ![Windows](https://img.shields.io/badge/Windows-0078D4?logo=windows&logoColor=white) ![Electron](https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white) ![React](https://img.shields.io/badge/React-20232A?logo=react&logoColor=61DAFB) [![Licenses](https://img.shields.io/badge/licenses-see_notices-111111)](THIRD_PARTY_NOTICES.md)

**[Website](https://johnsonpipi.github.io/Auro/)** &nbsp;·&nbsp; **[Quick start](#quick-start)** &nbsp;·&nbsp; **[Features](#what-it-does)** &nbsp;·&nbsp; **[Compare](#how-auro-compares)** &nbsp;·&nbsp; **[FAQ](#faq)** &nbsp;·&nbsp; [Windows FAQ](#windows-faq) &nbsp;·&nbsp; [Contributing](CONTRIBUTING.md) &nbsp;·&nbsp; [LINUX DO](https://linux.do/) &nbsp;·&nbsp; **English** · [简体中文](README.zh-CN.md)

<br>

<img src="assets/screenshots/studio.png" width="900" alt="Auro's PPT Studio: describe the talk, drop in reference files, pick a model, and let the agent build the deck">

</div>

<br>

## Is Auro for you?

A big presentation is usually spread across five tools: one to record the kickoff meeting, one to take notes, one to build slides, one for speaker notes and one to keep time. And when you share your screen, your notes can go out with it. Auro puts all of that into one local app:

- **Turn meetings into memory**: record online or offline meetings, or import a recording. Auro writes the minutes and suggests facts for the project's knowledge base. You confirm each one before it's saved.
- **Build the deck with an agent**: describe the talk, drop in documents or an old `.pptx`, and get a 1920×1080 deck page by page. Use the built-in agent, or the **Codex**, **Claude Code** or **Antigravity** CLI you're already signed in to.
- **Rehearse to a time budget**: say how long you have, and Auro splits the time across pages, writes cue cards and a script, and tells you what to skip when you fall behind.
- **Screen sharing**. Capture protection is on by default for the prompter and mini controller. Some sharing tools can still capture them. Share only the presentation window and check the audience view before you begin.

It's for you if you give important talks, pitches or project reviews and want the prep and the delivery in one place. If you only need a plain teleprompter, it's probably more than you need.

Requires **macOS 13 or later** (Apple Silicon recommended) or **Windows 10/11 (64-bit)**.

## How Auro compares

Most tools handle only one half of presenting: either generating slides or scrolling a script. Auro connects meeting memory, editable PPTX generation, time-budgeted rehearsal, and capture-protected delivery in one local desktop app.

| Dimension | Auro | Cloud AI slide tools (e.g. Gamma) | Open-source slide generators (e.g. Presenton) | Standalone teleprompters (e.g. QPrompt) |
| :-- | :-- | :-- | :-- | :-- |
| **Deployment & storage** | Local-first desktop app (macOS & Windows), projects saved on disk | Cloud web app | Web / Docker / desktop | Local desktop app |
| **Models & BYOK** | Built-in agent (Gemini, OpenAI-compatible, DeepSeek, Ollama) + local **Claude Code**, **Codex** & **Antigravity CLI** | Vendor-managed subscription | Cloud API keys & local Ollama | No slide generation |
| **Editable PPTX export** | Native editable text, supported ECharts charts, showcase groups, `asvg:svgBlip` vector icons & speaker notes | PPTX export (layout fidelity varies) | Editable PPTX & PDF | None |
| **Meeting memory & wiki** | Record/import meetings → confirmed project wiki & Q&A bank reused by the slide agent | None | None | None |
| **Rehearsal & pacing** | Per-slide time budget, cue cards, live pacing alerts & skip suggestions | None | None | Manual or speed-based scrolling |
| **Live delivery & stealth** | Capture-protected prompter window, screen-mirroring kill switch & PowerPoint slide sync | Browser presentation | Slide export / web view | Dedicated teleprompter without AI prep or PowerPoint sync |
| **Best fit** | End-to-end prep and delivery for pitches, reviews, and live talks | Quick browser-hosted decks and online link sharing | API-driven or standalone prompt-to-deck generation | Video recording or reading a finished script |

## Quick start

**1 · Install Auro**. Get the [latest release](https://github.com/Johnsonpipi/Auro/releases/latest). Choose the arm64 DMG for Apple silicon or the x64 EXE for Windows. The Mac app is ad hoc signed and has not been notarized. The Windows installer is unsigned. Check the release notes and SHA-256 checksums before installing.

To run from source, install Node.js 22.12.0 or later. In the project root, run `npm ci` and then `npm start`. Electron may download its runtime on the first launch. See [Build from source](#build-from-source).

**Choose a language** in **Settings → Appearance → Language** (设置 → 外观 → 界面语言). Auro opens in English on English systems and Simplified Chinese otherwise. Switching languages takes effect immediately and keeps your slides, scripts and transcription settings intact.

**2 · Select a provider**. Configure an API key or local endpoint in **Settings → Model services**. Studio can also use a signed-in Codex, Claude Code or Antigravity CLI. An installed CLI may send requests to a remote provider.

**3 · Make your first deck.** Click **New deck**, describe your talk, attach your material and send. When the deck is ready, click **Sync** to start rehearsing.

## How it fits together

```mermaid
flowchart LR
  A["Meeting Assistant<br/>record · transcribe"] --> B["Project Memory<br/>confirmed facts & Q&A"]
  B --> C["PPT Studio<br/>agent builds the deck"]
  C --> D["Prep Desk<br/>time budget · cue cards"]
  D --> E["Stage<br/>native full-screen or PowerPoint"]
  E -. "separate prompter<br/>record with consent" .-> A
```

Each step reads what the previous one produced. The studio agent already knows what came up in last week's meeting, and the prep desk already knows how long each page should take.

## What it does

### PPT Studio

A tool-calling agent that turns rough material into a finished 16:9 deck.

- **Any engine, any model — with separate slide and script models**: use the built-in agent (Gemini or any OpenAI-compatible API) or your local **Codex CLI**, **Claude Code CLI** or **Antigravity CLI** (`agy acp`). Star favorite models to switch quickly from the chat bar, and keep an independent model for the **Script** channel (including external deck script generation and rewrites) so switching between **Slides** and **Script** automatically switches models without toggling back and forth.
- **Eight built-in playbooks & delivery modes**: tailor deck structure, pacing and copy rules with *Solution Pitch* (`/solution`), *Product Showcase* (`/product`), *User Manual & Training* (`/manual`), *Business Plan & Pitch* (`/bp`), *Work Review & Ops Retro* (`/review`), *Industry Research* (`/research`, defaults to `handout`), *Keynote Speech* (`/keynote`) and *Technical Review* (`/tech`) (Chinese aliases such as `/解决方案` also work). Type `/` in Studio Hub, the composer or PPTX import to pin or switch a playbook (`/auto` / `/自动` restores auto-detection). Manage playbooks, import/export `.zip` packages, extract custom playbooks from sample files or toggle dual template + playbook extraction in **Settings → Deck Playbooks**. Delivery adapts across `live-talk`, `training` and self-contained `handout` modes.
- **Add references & Design Assets**. Drop in or pick PDFs, DOCX, XLSX, Markdown, CSV, JSON, HTML, images and videos (MP4 / MOV / WebM), paste screenshots with `⌘V` / `Ctrl+V`, or pick and `@`-mention reusable logos, icons and visuals from **Design Assets** (distinguishing mandatory assets from style references). Uploaded screenshots and short screen recordings support keyframe inspection so UI walkthroughs align with real visible controls. Drop in a single `.pptx` to redesign an existing deck using its images and speaker notes as references.
- **Keep files with the same name**. Import two copies of `Report.pdf` from different folders and the second appears as `Report (2).pdf`. Reimporting from the same path updates that reference. When you start a new deck, Studio keeps your draft and skips generation if every attachment fails to import.
- **Edit and reorder the outline**. Click to edit text or drag a slide by its handle. To use the keyboard, focus the handle, press Space to pick up the slide, move it with the arrow keys and press Space to drop it. Once you confirm the outline, you can give more instructions or insert slides as the deck takes shape.
- **Editable showcase & screenshot auto-focus**: structured showcase blocks (`window-frame`, `ui-callout` with `autoFocus` numbered callouts and magnified detail panels, `step-rail` and `bento-showcase`) stay editable via Point-and-Edit and export as native PowerPoint groups with `<a:srcRect>` cropped images.
- **Edit a selection**. Select an element on a slide and tell the agent what to change, or swap an icon or image slot straight from the asset library without calling a model. For example, on a supported ECharts chart, select the Q4 bar and enter `Set Q4 to 192 and update related figures` to update Q4 and synchronize the related metrics on that slide. You can also restore an earlier version of a single slide.
- **Guided image completion & delivery**: once a deck is built, a delivery card tracks remaining AI illustrations and user-uploaded screenshot slots, displays live generation progress, and switches to export-first actions (with optional reading notes) for `handout` decks.
- **Slash commands**: `/new` · `/template` · `/publish` · `/check` · `/source` (plus `/` playbook pickers, `/auto` / `/自动`, and `@` asset mentions)
- **Export** a PDF, editable PPTX with speaker notes or self-contained HTML file, or sync the deck to the prep desk. Supported charts and showcase blocks become editable text, vector shapes and natively cropped images in PowerPoint, and sanitized SVG logos and icons embed as dual-track `asvg:svgBlip` vectors alongside 3× PNG fallbacks. Some complex effects are preserved as images.
- **Prompt caching everywhere** (Gemini, OpenAI, Anthropic and CLI session reuse), with live hit rate and usage stats.

<img src="assets/screenshots/engines.png" width="760" alt="Choose between the built-in agent and installed CLIs in Studio settings">

### Design Assets (Templates & Assets)

Templates and visual assets live together under **Design Assets** in the sidebar with instant topbar switching (`Templates | Assets`) and smart cross-tab drag-and-drop: dropping images or SVGs routes straight to **Assets**, while dropping PDF, HTML or PPTX design files routes to **Templates** for layout extraction.

#### Templates

- **Eight built-in design systems**: *Cobalt White · Tech Whitepaper*, *Obsidian · Swiss Editorial*, *Teal Paper · Research Editorial*, *Ink Grid · Swiss Minimal*, *Violet Pioneer · Editorial*, *Vitality Green · Tech Report*, *Soft Glow · Annual Insights* and *Cobalt Risograph · Warm Grid*. For each page, Auro picks the layout that fits the content.
- **Extract a template from PDF or HTML**. Choose **Extract template** (or drop a file into Design Assets), including HTML exported by Claude Design. AI extracts the palette, type scale, header and footer rules, a `style.md` and a full set of 1920×1080 layouts.
- **Inspect and refine**: browse one page at a time, see every page at once, or read the design spec. Tweak a template by chatting with the AI, or duplicate one as a starting point.
- **Share as `.zip`**: export a custom style template archive (or export/import custom playbooks from **Settings → Deck Playbooks**) and import it on another computer. Imports are checked for unsafe paths, and their HTML is cleaned before use.

<table>
<tr>
<td width="50%"><img src="assets/screenshots/template-library.png" alt="Design Assets — Templates tab with eight built-in design systems"></td>
<td width="50%"><img src="assets/screenshots/template-detail.png" alt="Template detail view: page-by-page preview of every layout"></td>
</tr>
</table>

#### Assets

A local, reusable visual library for logos, icons, product screenshots, photos and illustrations shared across every PPT session.

- **Global & project scopes**: organize assets in the global library or scope them to a specific project, with automatic content-hash deduplication and copy-on-use isolation so each deck stays self-contained. Set light- and dark-background brand default logos to wire into new decks automatically.
- **293 built-in offline icons**: a bundled monochrome SVG icon set (RemixIcon subset) that searches offline, adapts automatically to slide theme colors and exports cleanly to PowerPoint.
- **Seamless Studio reuse**: pick or `@`-mention assets in Studio Hub, chat or Point-and-Edit, drag library assets onto slide image slots, swap managed icons or images with zero LLM calls, or let the Studio agent search and materialize matching assets on its own.
- **Optional AI tagging & archive management**: background AI tagging generates descriptions and search tags (with locked manual fields, cross-project cache isolation and a toggle in **Settings → Model Services**). Batch-manage assets, share collections as `.zip` packs, or replace an asset file in place and sync updates across decks with one-click undo.

<img src="assets/screenshots/asset-library.png" width="760" alt="Design Assets — Assets tab showing dark and light default brand logos, product UI, cover artwork and monochrome icons">

### Projects & knowledge base

- **Global search**. Click the search button in the sidebar or press `⌘K` / `Ctrl+K` in the main window to find projects, decks, Design Assets (`Templates` / `Assets`), meetings, wiki content, settings and commands.
- **Multi-session project AI chat**: each project puts a wide AI chat front and center, paired with a collapsible session history rail and an on-demand knowledge drawer. Answers retrieve across project files and wiki pages with clickable inline source locators, and useful takeaways can be promoted straight to the Q&A bank.
- **Structured project wiki & history**: four dedicated pages—**positions & red lines**, **key data & facts**, **product & architecture**, and **competitors & objections**—plus a **Q&A bank**, page history snapshots with restore, source version tracking and clean purge.
- **Auto-filing, fact ledger & deck fact-checking**: import `md`, `docx` (with tables and headings), `xlsx`, `pdf` (with page markers), `pptx`, `csv`, `html` and more, or batch-categorize inbox files with AI cluster previews. A structured fact ledger tracks key claims, flags change impacts when sources update, and powers provenance-backed fact-checking and reference backflow right inside PPT Studio and the Script Workbench.

### Script workbench & live pacing

- **Track script generation**. The sidebar marks only the deck being processed, even when two projects contain decks with the same name.
- **Unified script storyboard & dedicated script model**: decks built in PPT Studio and imported `.pptx` / `.pdf` files share the same script storyboard workbench, with a dedicated script-chat channel and an independent script model configuration (also adjustable in **Settings → Studio Engine**) for generating, rewriting and polishing talk tracks without changing your slide-building model.
- **Time-budgeted cue cards**: set your talk and Q&A length, and Auro gives each page its share of seconds based on its content (240 characters/min by default). Each card has a one-line framing, three talking points, the numbers and names you must get right, and a transition line. The full script is one keypress away.
- **Script editor**: `⌘B` / `Ctrl+B` marks words to stress, `/` inserts a breath pause, and you get full undo, plus a running word count and time estimate.
- **Incremental sync**: update the source `.pptx` or `.pdf`, and only the changed pages are rewritten. Your manual edits and rehearsal history are kept.
- **Live pacing**: a timer with progress ticks. When you fall behind, Auro suggests what to cut based on each page's priority (must-say, normal or skippable).
- **Full-script teleprompter**: displays the entire page's oral script at once (either in stepped breath beats or continuous paragraphs) so you can scan the whole slide without voice-follow jumping.
- **Rehearsal review**: every rehearsal longer than 30 seconds records planned vs. actual time per page. One click rebalances the time budget based on your real pace.

### Stage, presenter view & stealth

- **Native full-screen stage & PowerPoint sync**. Auro can present PDFs, Studio HTML decks with embedded video and external PPTX files already prepared in the prep desk. Preparing an external PPTX for the first time requires desktop PowerPoint to render the slides. You can also present in **Microsoft PowerPoint** and Auro will follow along via AppleScript on macOS or PowerPoint COM on Windows.
- **Full-screen Presenter view & live pointer**. On dual extended displays, Auro opens a dedicated **Presenter view** on your screen while the audience sees only clean slides: switch between Balance, Focus and Script split ratios, jump slides via the slide strip drawer, control meeting recording inline, and project a 60fps synced laser dot or classic cursor from your preview directly onto the audience Stage.
- **Decoupled multi-display safety & auto temporary extend**. Pick which display runs the Stage and which shows your notes with one-click screen identification overlays. Auro checks mirroring per display (`system_profiler` on macOS, Win32 `QueryDisplayConfig` on Windows) so private notes automatically hide on mirrored screens; when all displays are mirrored, Auro can optionally switch temporarily to extended mode for presenting and restore mirroring automatically when you finish (with a crash-recovery journal).
- **Capture protection & mini controller**: the floating prompter and mini controller enable OS-level capture protection on both macOS and Windows. On newer macOS (`ScreenCaptureKit`) and some sharing tools, full-screen capture can still include protected windows, so in online meetings share **only the presentation window** (not the entire screen). Tell participants and obtain consent before starting a recording.

### Meeting assistant & memory

- **Three ways to capture**, saved as `.m4a` (or `.wav` on Windows when `ffmpeg` is not installed):
  - **Online**: captures system audio (`[Them]`) and your mic (`[Me]`), removes speaker echo and transcribes live.
  - **In person**. Audio from the microphone is written to disk in chunks. Transcription runs after recording stops. A cloud transcriber receives the audio.
  - **Import**: `.m4a / .mp3 / .wav / .aac / .mp4 / .flac` files from a phone or voice recorder (non-WAV formats on Windows use `ffmpeg` when installed).
- **Slide anchors**: if you're presenting while recording, each page turn is logged as `[P#]`, and the deck's terms are passed to the transcriber so it spells them right. You can also star important moments.
- **Minutes and memory cards**: Auro writes the conclusions, decisions and to-dos from both sides, plus suggested facts for the knowledge base, and warns when something contradicts what's already in it. Click any timestamp to jump to that moment in the audio. Review the suggestions, then click **Confirm** to add them to the project wiki.

### Appearance

Light, dark (true black) or follow the system, six color themes and several prompter styles (glass, paper, high contrast and subtitle). All settings are searchable.

## Models & services

| Capability | Backends | Notes |
| :-- | :-- | :-- |
| **LLM / vision** | Google Gemini · OpenAI-compatible | Presets for Alibaba Bailian, DeepSeek, SiliconFlow, OpenAI and local **Ollama**. Reasoning models' `<think>` blocks are stripped automatically |
| **Studio engine** | Built-in agent · Codex CLI · Claude Code CLI · Antigravity CLI | CLIs connect through their official protocols and reuse your sessions |
| **Image generation** | Codex CLI · Gemini · OpenAI-compatible | Generate an image for any slot, or use a local or pasted image instead |
| **Speech-to-text** | Gemini Audio · Bailian Qwen3-ASR · OpenAI-compatible | Works with Whisper, Groq, SenseVoice, or local faster-whisper through `/audio/transcriptions` |

Keys can also come from the environment: `GEMINI_API_KEY`, `OPENAI_API_KEY`, `DASHSCOPE_API_KEY`, `DEEPSEEK_API_KEY`.

## Shortcuts

| macOS | Windows | Action |
| :-- | :-- | :-- |
| `⌘K` | `Ctrl+K` | Open global search in the main Auro window |
| `⌥⌘1` / `⌥⌘2` | `Ctrl+Alt+1` / `Ctrl+Alt+2` | Prompter: cue card / script |
| `⌥⌘L` | `Ctrl+Alt+L` | Start / stop meeting recording |
| `⌥⌘H` | `Ctrl+Alt+H` | Hide / show the prompter |
| `⌥⌘M` | `Ctrl+Alt+M` | Unlock / lock prompter dragging (snaps to the nearest screen edge) |
| `⌥⌘T` | `Ctrl+Alt+T` | Start / pause the timer |

The search shortcut works in the main window. You can rebind the system-wide shortcuts in **Settings → Shortcuts**, which also warns you about conflicts with other apps.

## FAQ

**Is Auro an open-source alternative to Gamma or Beautiful.ai?**<br>
Yes, for local-first desktop workflows where you want to bring your own API keys (Gemini, OpenAI-compatible, DeepSeek, local Ollama) or local coding CLIs, export editable `.pptx` files, and rehearse/present from the same app. If you mainly need quick browser-hosted decks and online link sharing, a cloud web tool like Gamma is simpler.

**Can I build PowerPoint decks with Claude Code, Codex CLI, or Antigravity CLI?**<br>
Yes. In **Settings → Model Services / Studio Engine**, Auro connects to your signed-in **Claude Code CLI**, **Codex CLI**, or **Antigravity CLI** (`agy acp`) through their official protocols and reuses sessions. You can drop in PDFs, DOCX, Markdown, screenshots, or an old `.pptx` and export an editable 16:9 `.pptx` with speaker notes—without a separate AI slide subscription.

**Can Auro run offline or with local models like Ollama?**<br>
Projects, templates, assets, recordings, and rehearsal logs are stored locally on disk. You can configure a local **Ollama** (or OpenAI-compatible) endpoint for text generation and a local `/audio/transcriptions` server such as `faster-whisper` for speech-to-text. Optional features—cloud image generation, Gemini PDF prep, AI asset tagging, or remote CLI providers—still send data to the services you choose. See [PRIVACY.md](PRIVACY.md).

**Are exported PPTX files editable in Microsoft PowerPoint?**<br>
Yes. Studio exports 16:9 `.pptx` decks with editable text and speaker notes. Supported ECharts charts and showcase blocks (`window-frame`, `ui-callout` with `<a:srcRect>` cropped screenshots, `step-rail`, `bento-showcase`) export as native editable PowerPoint elements, and sanitized SVG logos/icons embed as dual-track `asvg:svgBlip` vectors with 3× PNG fallbacks. Complex visual effects fall back to images.

**How does the stealth teleprompter avoid showing up during screen sharing in Zoom, Teams, or Google Meet?**<br>
The prompter and mini controller turn on OS-level capture protection on both macOS and Windows, and Auro automatically hides the prompter if screen mirroring is detected. Because newer macOS (`ScreenCaptureKit`) and some meeting clients can still capture protected windows during full-screen sharing, share **only the presentation window** (or present on an external display) and check the audience view before starting.

**Can I use Auro with an existing PowerPoint or PDF deck?**<br>
Yes. Import any `.pptx` or `.pdf` into the prep desk to generate time-budgeted cue cards and oral scripts, with incremental sync when the source deck changes. You can present in Auro's native full-screen stage or directly in Microsoft PowerPoint, where Auro tracks slide changes automatically via AppleScript (macOS) or PowerPoint COM (Windows).

### Windows FAQ

| Question | What to try |
| :-- | :-- |
| What if Antigravity cannot find agy or reports missing Studio MCP tools? | In Settings → Studio engine → Antigravity, enter the agy folder (for example, `D:\Tools\agy`) or the full path to `agy.exe`, then check the connection. If account verification is required, run `agy models` in a terminal and follow the instructions. |
| Why can't Studio read my PDF reference? | Each file can be up to **50 MB**. Try selecting and copying text from the PDF. For a scan, run optical character recognition (OCR) first or paste the relevant text into the prompt. |
| Why won't my PDF load as a template? | On Windows, a PDF design source can be up to **80 MB** and **300 pages**. If it exceeds either limit, compress it or extract a few representative pages. |
| Why can't I save a PPTX? | Close the destination file if it's open in PowerPoint, or save a copy with a shorter name in a folder you can write to. |
| Why does Auro ask me to check certain slides after export? | Review images, labels and list numbers on the slides listed in the warning. If an image is missing, check that the original loads in Studio before exporting again. |
| What can I do without PowerPoint? | Studio can export PPTX directly. To prepare a script for an external deck, save it as a PDF in your slide editor and import that PDF into the prep desk. |

## Privacy

- Installed builds store presentations, templates, assets, project knowledge, recordings and rehearsal history in `stealth-prompter-copilot` under `~/Library/Application Support/` (macOS) or `%APPDATA%` (Windows). Source builds (`npm run dev` and `npm start`) use a separate `auro-dev` folder in the same parent directory. The two profiles do not sync.
- Auro uses Electron `safeStorage` to encrypt API keys entered in the app before writing them to its settings file. If encryption is unavailable, newly entered keys stay in memory for the current session.
- Gemini preparation can upload the full PDF. Optional AI asset tagging sends downsampled images or sanitized SVG markup to your configured model when enabled (can be turned off in Settings). Transcription, images, speech synthesis and CLIs can each use a different provider. A local text model alone does not make these services offline.
- Review the [data flows, permissions and deletion guide](PRIVACY.md). Use fictional examples when sharing logs or screenshots.

## Responsible use

Follow applicable laws and organizational policies. Use material you have permission to process. Explain the purpose of recording and any use of third-party services to participants and obtain necessary consent first.

## Build from source

Use macOS 13+ or Windows 10/11 (64-bit) and Node.js ≥ 22.12.0. The latest patch of Node.js 22 is recommended. Check your installed version with `node -v`.

```bash
npm ci
npm start          # build and launch Auro Dev
npm run dev        # dev mode with hot reload
```

```bash
npm run typecheck         # TypeScript checks
npm test                  # unit tests
npm run test:startup      # desktop checks for startup, controls, PDF import and PPTX export
npm run test:charts       # chart generation, point editing and export checks
npm run test:showcase     # showcase primitives, auto-focus and native PPTX export checks
npm run build             # production build
npm run package:mac       # create a native-architecture .app and .dmg in release/
npm run package:win       # build Windows x64 app and NSIS Setup.exe installer in release/
npm run start:no-stealth  # launch without capture protection (for screenshots)
```

`npm run package:win` builds `release/Auro-<version>-Setup-x64.exe` (with Start Menu / Desktop shortcuts and uninstaller) via [NSIS](https://nsis.sourceforge.io/) (`makensis`). It runs natively on Windows and can also cross-package from macOS (`brew install makensis`, with the matching `electron-v<ver>-win32-x64.zip` in `~/Library/Caches/electron/` or `ELECTRON_WIN_ZIP`). On Windows, installing `ffmpeg` in `PATH` is optional and enables `.m4a` recording and non-WAV audio imports.

Local macOS builds use ad-hoc signing and are not notarized by Apple; local Windows installers are unsigned and may trigger a Windows Defender SmartScreen warning on first run. Only run builds whose origin you can verify. Stop if macOS reports damage or malware and follow [Apple’s guidance](https://support.apple.com/en-us/102445).

<details>
<summary>Project layout</summary>

```text
electron/      Main process: windows, stealth, multi-display, stage, prep, meetings, LLM & CLI bridges, studio, assets, wiki
src/
├── prep/      Main window: projects, prep desk, card editor, PPT Studio & Design Assets (templates & assets)
├── presenter/ Dual-screen Presenter view console
├── hud/       Hidden prompter overlay
├── mini/      Mini controller
├── stage/     Full-screen stage renderer
└── listen/    System audio capture
resources/     PPT Studio runtime, built-in design systems, deck playbooks and offline icons
```

</details>

## Community

Read the [contribution guide](CONTRIBUTING.md) before filing an issue or opening a pull request. Use fictional examples. Report suspected vulnerabilities privately through the [security policy](SECURITY.md).

See the [changelog](CHANGELOG.md) for recent changes.

## License

Auro’s original code uses the [MIT license](LICENSE). Some writing analysis material carries a [CC BY-NC 4.0 notice](licenses/lieflat-less-ai-tone.txt) restricting commercial use. Check the [third-party notices](THIRD_PARTY_NOTICES.md) for component, image and template terms before redistribution or commercial use.
