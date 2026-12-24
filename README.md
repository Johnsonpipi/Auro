<div align="center">

<img src="assets/icon/auro.png" width="72" height="72" alt="Auro app icon">

# Auro

### Presentation studio and teleprompter for macOS & Windows

**Draft slides with AI, rehearse to a time budget and follow your notes in a separate window.**<br>
Auro brings meeting notes, project files, slide creation, rehearsal and presenting into one desktop app.<br>
Projects are stored locally. Cloud features send relevant content to the services you select. Read the [privacy guide](PRIVACY.md) before importing sensitive material.

![macOS](https://img.shields.io/badge/macOS-000000?logo=apple&logoColor=white) ![Windows](https://img.shields.io/badge/Windows-0078D4?logo=windows&logoColor=white) ![Electron](https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white) ![React](https://img.shields.io/badge/React-20232A?logo=react&logoColor=61DAFB) [![Licenses](https://img.shields.io/badge/licenses-see_notices-111111)](THIRD_PARTY_NOTICES.md)

**[Quick start](#quick-start)** &nbsp;·&nbsp; **[Features](#what-it-does)** &nbsp;·&nbsp; [Contributing](CONTRIBUTING.md) &nbsp;·&nbsp; [LINUX DO](https://linux.do/) &nbsp;·&nbsp; **English** · [简体中文](README.zh-CN.md)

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

## Quick start

**1 · Run from source**. Install Node.js 22.12.0 or later and run `npm ci && npm start` in the project root. Electron may download its runtime on the first launch. See [Build from source](#build-from-source).

**2 · Select a provider**. Configure an API key or local endpoint in **Settings → Model Services**. Studio can also use a signed-in Codex, Claude Code or Antigravity CLI. An installed CLI may send requests to a remote provider.

**3 · Make your first deck.** Click **New PPT**, describe your talk, attach your material and send. When the deck is done, publish it to the prep desk and start rehearsing.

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

- **Any engine, any model**: the built-in agent (Gemini or any OpenAI-compatible API), or your local **Codex CLI**, **Claude Code CLI** or **Antigravity CLI** (`agy acp`). Star your favorite models and switch between them from the chat bar.
- **Bring anything**: drag, pick or paste (`⌘V` / `Ctrl+V`) PDFs, DOCX, Markdown, CSV, JSON, HTML, images, logos, **videos** (MP4 / MOV / WebM) and old **`.pptx`** files. Images and speaker notes inside old decks are extracted too.
- **Document-first outline, then page by page**: review the storyline in a clean reading layout with click-to-edit sections, then watch slides stream in one at a time. Interrupt and redirect at any point, insert new slides in place, click any element to tweak it, or roll a page back to an earlier version.
- **Slash commands**: `/new` · `/template` · `/publish` · `/check` · `/source`
- **Export** a PDF, editable PPTX or self-contained HTML file, or sync the deck to the prep desk.
- **Prompt caching everywhere** (Gemini, OpenAI, Anthropic and CLI session reuse), with live hit rate and usage stats.

<img src="assets/screenshots/engines.png" width="760" alt="Choose between the built-in agent and installed CLIs in Studio settings">

### Template library

- **Eight built-in design systems**: *Cobalt White · Tech Whitepaper*, *Obsidian · Swiss Editorial*, *Teal Paper · Research Editorial*, *Ink Grid · Swiss Minimal*, *Violet Pioneer · Editorial*, *Vitality Green · Tech Report*, *Soft Glow · Annual Insights* and *Cobalt Risograph · Warm Grid*. For each page, Auro picks the layout that fits the content.
- **Extract a template from anything**: drop in a PDF or HTML page (including Claude Design exports), and AI extracts the palette, type scale, header and footer rules, a `style.md` and a full set of 1920×1080 layouts.
- **Inspect and refine**: browse one page at a time, see every page at once, or read the design spec. Tweak a template by chatting with the AI, or duplicate one as a starting point.
- **Share as `.zip`**: export a template and import it on another computer. Imports are checked for unsafe paths, and their HTML is cleaned before use.

<table>
<tr>
<td width="50%"><img src="assets/screenshots/template-library.png" alt="Browse eight built-in templates"></td>
<td width="50%"><img src="assets/screenshots/template-detail.png" alt="Template detail view: page-by-page preview of every layout"></td>
</tr>
</table>

### Projects & knowledge base

- **Multi-session project AI chat**: each project puts a wide AI chat front and center, paired with a collapsible session history rail and an on-demand knowledge drawer. Answers retrieve across project files and wiki pages with clickable inline citations, and useful takeaways can be promoted straight to the Q&A bank.
- **Structured project wiki**: four dedicated pages—**positions & red lines**, **key data & facts**, **product & architecture**, and **competitors & objections**—plus a **Q&A bank**.
- **Auto-filing & conflict alerts**: import `md`, `docx`, `pdf`, `pptx`, `csv`, `html` and more. AI files the content into the right pages and flags anything that contradicts existing facts. Both the studio and project chat look things up in milliseconds.

### Script workbench & live pacing

- **Unified script storyboard**: decks built in PPT Studio and imported `.pptx` / `.pdf` files share the same script storyboard workbench, with a dedicated script-chat channel for polishing talk tracks per slide or across the whole deck.
- **Time-budgeted cue cards**: set your talk and Q&A length, and Auro gives each page its share of seconds based on its content (240 characters/min by default). Each card has a one-line framing, three talking points, the numbers and names you must get right, and a transition line. The full script is one keypress away.
- **Script editor**: `⌘B` / `Ctrl+B` marks words to stress, `/` inserts a breath pause, and you get full undo, plus a running word count and time estimate.
- **Incremental sync**: update the source `.pptx` or `.pdf`, and only the changed pages are rewritten. Your manual edits and rehearsal history are kept.
- **Live pacing**: a timer with progress ticks. When you fall behind, Auro suggests what to cut based on each page's priority (must-say, normal or skippable).
- **Full-script teleprompter**: displays the entire page's oral script at once (either in stepped breath beats or continuous paragraphs) so you can scan the whole slide without voice-follow jumping.
- **Rehearsal review**: every rehearsal longer than 30 seconds records planned vs. actual time per page. One click rebalances the time budget based on your real pace.

### Stage & stealth

- **Native full-screen stage** for `.pdf`, `.pptx` and studio HTML decks, with embedded videos that play with sound, all without PowerPoint. You can also switch back to **Microsoft PowerPoint** and Auro will follow along (via AppleScript on macOS and PowerPoint COM on Windows).
- **Capture protection**: the prompter and mini controller enable OS-level capture protection on both macOS and Windows. On newer macOS (`ScreenCaptureKit`) and some sharing tools, full-screen capture can still include protected windows, so in online meetings share **only the presentation window** (not the entire screen). On an external display, the audience sees only the clean slides.
- **Mirroring kill switch**: if Auro detects screen mirroring (`system_profiler` on macOS, Win32 `QueryDisplayConfig` on Windows), the prompter hides itself.
- **Mini controller**. Switch between cue cards and the full script or toggle the prompter. Tell participants and obtain consent before starting a recording.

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
| `⌥⌘1` / `⌥⌘2` | `Ctrl+Alt+1` / `Ctrl+Alt+2` | Prompter: cue card / script |
| `⌥⌘L` | `Ctrl+Alt+L` | Start / stop meeting recording |
| `⌥⌘H` | `Ctrl+Alt+H` | Hide / show the prompter |
| `⌥⌘M` | `Ctrl+Alt+M` | Unlock / lock prompter dragging (snaps to the nearest screen edge) |
| `⌥⌘T` | `Ctrl+Alt+T` | Start / pause the timer |

All global shortcuts can be rebound in **Settings → Shortcuts**, which also warns you about conflicts with other apps.

## Privacy

- Installed builds store presentations, templates, project knowledge, recordings and rehearsal history in `stealth-prompter-copilot` under `~/Library/Application Support/` (macOS) or `%APPDATA%` (Windows). Source builds (`npm run dev` and `npm start`) use a separate `auro-dev` folder in the same parent directory. The two profiles do not sync.
- Auro uses Electron `safeStorage` to encrypt API keys entered in the app before writing them to its settings file. If encryption is unavailable, newly entered keys stay in memory for the current session.
- Gemini preparation can upload the full PDF. Transcription, images, speech synthesis and CLIs can each use a different provider. A local text model alone does not make these services offline.
- Review the [data flows, permissions and deletion guide](PRIVACY.md). Use fictional examples when sharing logs or screenshots.

## Responsible use

Follow applicable laws and organizational policies. Use material you have permission to process. Explain the purpose of recording and any use of third-party services to participants and obtain necessary consent first.

## Build from source

Use macOS 13+ or Windows 10/11 (64-bit) and Node.js ≥ 22.12.0. The latest patch of Node.js 22 is recommended. With nvm installed, run `nvm use` in the project root.

```bash
npm ci
npm start          # build and launch as the standalone "Auro" app
npm run dev        # dev mode with hot reload
```

```bash
npm run typecheck         # TypeScript checks
npm test                  # unit tests
npm run test:startup      # startup smoke test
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
electron/      Main process: windows, stealth, stage, prep, meetings, LLM & CLI bridges, studio, wiki
src/
├── prep/      Main window: projects, prep desk, card editor, PPT Studio & template library
├── hud/       Hidden prompter overlay
├── mini/      Mini controller
├── stage/     Full-screen stage renderer
└── listen/    System audio capture
resources/     PPT Studio runtime and built-in design systems
```

</details>

## Community

Read the [contribution guide](CONTRIBUTING.md) before filing an issue or opening a pull request. Use fictional examples. Report suspected vulnerabilities privately through the [security policy](SECURITY.md).

See the [changelog](CHANGELOG.md) for recent changes.

## License

Auro’s original code uses the [MIT license](LICENSE). Some writing analysis material carries a [CC BY-NC 4.0 notice](licenses/lieflat-less-ai-tone.txt) restricting commercial use. Check the [third-party notices](THIRD_PARTY_NOTICES.md) for component, image and template terms before redistribution or commercial use.
