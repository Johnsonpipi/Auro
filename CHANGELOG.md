# Changelog

## Unreleased

- Added the read-only `audit_deck_copy` Studio Agent tool (available across Builtin API, Antigravity, Claude Code, and Codex CLI), visible-HTML copy extractor (stripping hidden DOM subtrees and preserving metric symbols), user custom banned-word auditing, read-only scope protection for pure copy-inspection prompts, and zero-noise high-signal passive guardrails on text-changing slide edits.
- Added configurable LLM Wiki compiler model selection in Settings (supporting custom API profiles and sandboxed Antigravity / Claude Code / Codex CLI engines), drag-and-drop visual feedback with inline compilation progress in the Raw Sources sheet, topbar breadcrumb overflow protection, editorial sheet close button drag-region fix, and isolated `Auro Dev` profile for unpackaged development runs.
- Upgraded Project Space, Templates, Meetings, Studio Detail, and Settings to the unified Calm Paper design system with matte plinth cards, grid/list view switching, monochrome focus states, and integer typography scale.
- Switched project Q&A to on-demand `search_wiki` retrieval with native CLI multi-turn session resume (including structured `isResumeError` fallback), opt-in CLI/API web search, project home model selector, and collapsible source trays.
- Optimized streaming runtime rendering performance and added meeting recording pause/resume/discard controls, mini-window pause sync, and early ASR API key reminders.
- Fixed review and E2E findings across web-search closure state, single-PPTX redesign forwarding, ASR key modal Esc handling, discard rollback, pause-adjusted slide timeline, 1-minute minimum talk duration, PowerPoint permission guidance, script empty-state clarity, initial QA practice count, and topbar split-button styling.
- Added Windows 10/11 (x64) support: compact custom window controls, Win32 `QueryDisplayConfig` mirror detection, PowerPoint COM bridge, cross-platform PDF/RTF/HTML/audio/SAPI5 TTS support, CLI `.cmd` launcher, and NSIS `Setup.exe` packaging (`npm run package:win`).
- Redesigned the Project Space into an editorial home layout with direct handoff to PPT Studio and deep-linked project memory items.
- Fixed data integrity and reliability issues across meeting retranscribe preservation, selective memory archival, per-fact commit tracking, project deletion rollback, atomic Studio sync, cross-project draft/chat isolation, and Windows API key clearing.
- Replaced example projects and screenshots with fictional material and rebuilt template previews.
- Documented local storage, cloud processing, recording permissions and private security reporting.
- Updated Vite and its build dependencies. The project now declares Node.js 22.12.0 as its minimum version.
- Switched inline script comparisons to jsdiff and removed remote font links from built-in layout files.
- Included runtime license texts in the macOS app and separated CI checks from manual packaging.
