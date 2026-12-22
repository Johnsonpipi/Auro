# Changelog

## Unreleased

- Added Windows 10/11 (x64) support: compact custom window controls, Win32 `QueryDisplayConfig` mirror detection, PowerPoint COM bridge, cross-platform PDF/RTF/HTML/audio/SAPI5 TTS support, CLI `.cmd` launcher, and NSIS `Setup.exe` packaging (`npm run package:win`).
- Redesigned the Project Space into an editorial home layout with direct handoff to PPT Studio and deep-linked project memory items.
- Fixed data integrity and reliability issues across meeting retranscribe preservation, selective memory archival, per-fact commit tracking, project deletion rollback, atomic Studio sync, cross-project draft/chat isolation, and Windows API key clearing.
- Replaced example projects and screenshots with fictional material and rebuilt template previews.
- Documented local storage, cloud processing, recording permissions and private security reporting.
- Updated Vite and its build dependencies. The project now declares Node.js 22.12.0 as its minimum version.
- Switched inline script comparisons to jsdiff and removed remote font links from built-in layout files.
- Included runtime license texts in the macOS app and separated CI checks from manual packaging.
