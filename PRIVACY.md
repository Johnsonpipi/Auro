# How Auro handles data

[简体中文](PRIVACY.zh-CN.md) · [Back to the README](README.md)

Auro stores projects locally. The features you use and the providers you select determine what leaves your Mac. Start with fictional material when trying a new configuration.

## Before using sensitive material

1. Check the endpoints for model services, Studio agents, image generation, speech recognition and speech synthesis separately. Confirm you may send the material to each service.
2. To process content locally, select trusted local endpoints for each feature and disable unused cloud features. An installed CLI may call remote models. Imported web templates can request external fonts. For strict offline use, verify the whole workflow in an isolated environment.
3. Explain the scope, purpose and transcription method to participants and obtain necessary consent before recording. Share only the presentation window. Verify the audience view first because some capture tools can include the prompter.

## Data flows

| Activity | Potential input | Destination |
| --- | --- | --- |
| Editing, viewing rehearsal history and navigating slides | Slides, scripts and timings | Local storage |
| AI writing, project Q&A or knowledge compilation | Instructions, chat history, attached files, images, video keyframes and retrieved project context | Selected model service or CLI and its providers |
| Preparing a presentation with Gemini | Full PDF and filename, including PDFs exported from PowerPoint | [Gemini Files API](https://ai.google.dev/gemini-api/docs/files) |
| Online meeting | Microphone, system audio, transcription hints and recent text | Local recording, with chunks sent to the selected transcriber in real time |
| In-person meeting or imported recording | Microphone recording or imported audio | Local storage, then the configured transcriber after recording stops or the file is imported |
| Minutes and memory suggestions | Transcript and relevant project context | Selected model or CLI. Approval controls what enters the knowledge base. Processing can occur before approval |
| Image generation, narration and export | Image instructions, references, scripts or a deck with media and notes | Configured image and speech services. Exported files go to your selected location. Review their contents before sharing |
| Optional Design Assets AI auto-tagging | Downsampled asset image or sanitized SVG markup and intrinsic format metadata (no project names or private notes) | Configured model service when enabled in **Settings → Model Services → PPT Asset Library** |

Google documents automatic deletion of Files API uploads after 48 hours. For some requests Auro also asks Gemini to cache reusable context, requesting a 30-minute lifetime by default. Cache lifetime is separate from any other provider retention. Custom endpoints, models and CLIs follow their own policies on logging, retention and training.

## Storage and deletion

- Under `~/Library/Application Support/` on macOS or `%APPDATA%` on Windows, installed builds use `stealth-prompter-copilot` and source builds use `auro-dev`. The data management panel in Settings shows disk usage and cleanup options for the current profile.
- The `decks/`, `studio/`, `wikis/` and `meetings/` folders contain presentations, project material, knowledge, recordings and transcripts. Reusable visual assets use `assets/`, custom styles use `ppt-styles/`, custom playbooks use `studio-playbooks/`, and speech audio uses `tts-cache/`.
- Auro encrypts new API keys entered through Settings with Electron `safeStorage` before persisting them in `settings.json`. When encryption is unavailable, newly entered keys stay in memory for the current run. Treat other settings, documents and recordings as unencrypted. Manage environment variables and third-party CLI credentials separately.
- Source builds may briefly write launch variables to `build/launch-env.json` and attempt to remove that file on launch. Keep build folders, user data, configuration files, recordings and raw logs private.
- Local deletion does not retract requests or remove exports, shared copies, external backups or provider sessions. Review and remove those separately where necessary.

## macOS permissions

The microphone captures speech. System audio or screen recording access is used for online meeting audio. PowerPoint integration requests Automation access. Review or revoke permissions in **System Settings → Privacy & Security**. Revocation can disable the corresponding feature.

If a credential was exposed, revoke or rotate it with the provider and follow the [security reporting guide](SECURITY.md).
