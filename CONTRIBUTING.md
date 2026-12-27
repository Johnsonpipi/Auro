# Contributing to Auro

English and Chinese reports are welcome. For sensitive findings, follow [SECURITY.md](SECURITY.md).

## Local development

On macOS 13+ or 64-bit Windows 10/11, install Node.js 22.12.0 or newer and npm. We recommend the latest patch of Node.js 22. Check the active version with `node -v`.

```sh
npm ci
npm run dev
```

The first Electron launch may download its runtime. Both `npm run dev` and `npm start` use a separate Auro Dev profile. The installed app keeps its existing `stealth-prompter-copilot` directory. Startup never copies data between them. External files and third-party CLI accounts can still be shared. Keep external services disconnected while trying synthetic examples.

| Platform | Auro Dev profile | Packaging |
| --- | --- | --- |
| macOS | `~/Library/Application Support/auro-dev/` | Run `npm run package:mac` for a native-architecture app and DMG. |
| Windows x64 | `%APPDATA%\auro-dev\` | Install NSIS and run `npm run package:win` to build the app and installer. For the app folder alone, run `npm run package:win -- --no-installer`. |

On macOS, the development bundle ID is `local.prompter.app.dev`. The installed app uses `local.prompter.app`, so macOS may ask for permissions separately. Both packaging commands write to `release/`. For Windows builds from macOS, see [Build from source](README.md#build-from-source).

## Project layout

| Path | Responsibility |
| --- | --- |
| `electron/` | Electron main process, IPC wiring, Studio agent/service/export pipelines, and Node unit tests (`*.test.ts`). |
| `electron/studio-playbooks/` | Deck Playbook registry, routing, copy/delivery policies, archive import/export and reference extraction. |
| `electron/studio-showcase/` | Editable showcase primitives (`window-frame`, `ui-callout`, `step-rail`, `bento-showcase`), `autoFocus` geometry and Point-and-Edit reflow. |
| `electron/studio-charts/` | Managed ECharts routing, data parsing, snapshot validation and Point-and-Edit updates. |
| `resources/ppt-studio/` | Built-in `playbooks/` (8 deck playbooks), `styles/` templates and `runtime/` scripts (`deck-stage.js`, `image-slot.js`, `deck_checks.js`, `deck_export.js`). |
| `src/` | React renderer for the prep workspace (`src/prep/`), stealth teleprompter HUD (`src/hud/`) and shared components (`src/shared/`). |

## Before submitting a change

```sh
npm run typecheck
npm test
npm run build
npm run test:showcase
npm run test:startup
```

The startup suite needs an interactive desktop. It uses temporary profiles to check cold starts, workspace controls, Chinese PDF import and PPTX export. Run `npm run test:showcase` for showcase/manual-callout or PPTX export changes, and `npm run test:charts` to run all Electron chart and showcase suites (`column`, `business`, `finance`, `edit` and `showcase`). For packaging changes, inspect the output for each affected platform, including runtime assets and notices. Check dependency updates with `npm audit`.

For Windows document changes, record which checks ran on Windows and which used the cross-platform code path on another OS. Use fictional documents for these checks.

- **PDF import**. Try a text PDF as a Studio reference and a design PDF as a template. Check that a failed import keeps the draft. Use files with the same name in two folders to check that both references remain available.
- **PPTX export**. Open the exported file in desktop PowerPoint when available. Compare labels, list numbers, charts and speaker notes with the source. Check the message shown when the destination file is locked.

- Describe the problem, the change and the checks you ran. Include a regression test for a bug when practical.
- Use fictional examples. Keep meeting data, client decks, personal paths, settings and authentication material out of source, fixtures, screenshots and logs.
- Document new permissions, remote services or retention changes in both privacy guides. Keep both READMEs in sync.
- Supply the origin, copyright and license for new dependencies, art and templates. Only contribute material you can share under its stated terms.

## 参与贡献

欢迎用中文提交问题和改进建议。请说明 Auro 版本、安装方式、操作系统版本、复现步骤、预期与实际结果。反馈 PDF 问题时请注明导入入口、文件大小和页数。反馈 PPTX 问题时请说明是保存失败、打不开，还是打开后内容异常，并附上所用软件的版本。

提交前运行上方检查。`npm run test:startup` 需要桌面环境；涉及图表、展示原语或 PPTX 导出改动时请运行 `npm run test:showcase` 或完整的 `npm run test:charts`。Windows 打包需要 NSIS，只生成应用目录可运行 `npm run package:win -- --no-installer`。请区分 Windows 真机验证和在其他系统上运行的跨平台检查。

请用虚构数据制作示例，确认没有个人路径、密钥、客户文稿和录音。引入素材或第三方代码时，请注明来源和授权。改变数据流向或系统权限时，请同步更新中英文隐私说明。
