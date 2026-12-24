# Contributing to Auro

English and Chinese reports are welcome. For sensitive findings, follow [SECURITY.md](SECURITY.md).

## Local development

Use macOS 13 or later, Node.js 22.12.0 or newer and npm. With nvm installed, run `nvm use` first.

```sh
npm ci
npm run dev
```

The first Electron launch may download its runtime. Both `npm run dev` and `npm start` run Auro Dev with a separate `auro-dev` data directory. On macOS the development bundle ID is `local.prompter.app.dev`, so macOS may ask for permissions again. The installed app keeps `local.prompter.app` and its existing `stealth-prompter-copilot` directory. Startup never copies data between them. External files and third-party CLI accounts can still be shared. Keep external services disconnected while trying synthetic examples.

## Before submitting a change

```sh
npm run typecheck
npm test
npm run build
npm run test:startup
```

The startup smoke test needs an interactive macOS desktop. It uses temporary profiles. For a packaging change, also run `npm run package:mac` and inspect the app and its license files. Check dependency updates with `npm audit`.

- Describe the problem, the change and the checks you ran. Include a regression test for a bug when practical.
- Use fictional examples. Keep meeting data, client decks, personal paths, settings and authentication material out of source, fixtures, screenshots and logs.
- Document new permissions, remote services or retention changes in both privacy guides. Keep both READMEs in sync.
- Supply the origin, copyright and license for new dependencies, art and templates. Only contribute material you can share under its stated terms.

## 参与贡献

欢迎用中文提交问题和改进建议。请说明复现步骤、系统版本、预期与实际结果。提交前运行上方检查，用虚构数据制作示例，确认没有个人路径、密钥、客户文稿和录音。引入素材或第三方代码时，请注明来源和授权。改变数据流向或系统权限时，请同步更新中英文隐私说明。
