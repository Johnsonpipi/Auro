<div align="center">

<img src="assets/icon/auro.png" width="72" height="72" alt="Auro 应用图标">

# Auro

### 开源 AI PPT 制作与防录屏演讲提词助手（macOS & Windows）

**用 AI 生成原生可编辑 PPTX，按目标时长排练，放映时在防录屏提词浮窗里查看讲稿。**<br>
Auro 是一款本地优先的开源桌面应用，把会议记录、项目知识库、AI Agent 制图（内置 Agent 或本机 Claude Code / Codex / Antigravity CLI）、按时长排练和放映提词放进同一个工作台。<br>
项目保存在本机。启用云端模型或转写服务时，相关内容会发送给服务商。请在导入敏感资料前阅读[隐私说明](PRIVACY.zh-CN.md)。

![macOS](https://img.shields.io/badge/macOS-000000?logo=apple&logoColor=white) ![Windows](https://img.shields.io/badge/Windows-0078D4?logo=windows&logoColor=white) ![Electron](https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white) ![React](https://img.shields.io/badge/React-20232A?logo=react&logoColor=61DAFB) [![Licenses](https://img.shields.io/badge/licenses-see_notices-111111)](THIRD_PARTY_NOTICES.md)

**[项目主页](https://johnsonpipi.github.io/Auro/zh/)** &nbsp;·&nbsp; **[快速开始](#快速开始)** &nbsp;·&nbsp; **[功能](#功能一览)** &nbsp;·&nbsp; **[对比](#与常见工具的差异)** &nbsp;·&nbsp; **[常见问题](#常见问题)** &nbsp;·&nbsp; [Windows 常见问题](#windows-常见问题) &nbsp;·&nbsp; [参与贡献](CONTRIBUTING.md) &nbsp;·&nbsp; [LINUX DO](https://linux.do/) &nbsp;·&nbsp; [English](README.md) · **简体中文**

<br>

<img src="assets/screenshots/studio.png" width="900" alt="Auro 的 PPT 创作坊：描述汇报主题、拖入参考资料、选择模型，Agent 就开始做 PPT">

</div>

<br>

## Auro 适合你吗？

准备一场重要汇报，往往要用到五个工具：一个录会议，一个记笔记，一个做 PPT，一个写讲稿，还有一个计时。一共享屏幕，讲稿还可能被对方看到。Auro 把这些装进了一个本地应用：

- **会议沉淀为项目记忆**：线上、线下会议都能录，也能导入录音。Auro 自动写纪要，并提出可以存进项目知识库的内容，由你逐条确认后才入库。
- **用 Agent 做 PPT**：说清楚汇报主题，拖入文档或旧 `.pptx`，Agent 就逐页生成 1920×1080 的幻灯片。可以用内置 Agent，也可以直接调用你本机已登录的 **Codex**、**Claude Code** 或 **Antigravity** CLI。
- **按时长备战**：告诉它你有多少时间，Auro 把时间分到每一页，生成指导卡和口播稿；讲得慢了，还会告诉你哪页可以略过。
- **放映与共享**。提词浮窗和放映小窗默认开启防录屏保护。部分共享工具仍可能捕获浮窗，请只共享放映窗口，正式演示前在接收端检查一次。

如果你经常要做汇报、售前方案讲解或项目答辩，希望准备和开讲都在一个地方完成，那它适合你。如果只需要一个简单的提词器，它可能功能太多了。

支持 **macOS 13 或更新版本**（推荐 Apple Silicon）以及 **Windows 10/11（64 位）**。

## 与常见工具的差异

常见工具通常只覆盖汇报流程的一端：要么只做幻灯片生成，要么只做纯文本提词。Auro 把会议知识沉淀、原生可编辑 PPTX 制作、按时长排练和防录屏演讲提词放进同一个本地桌面应用里。

| 维度 | Auro | 云端 AI PPT 工具（如 Gamma） | 开源 AI PPT 生成器（如 Presenton） | 独立演讲提词器（如 QPrompt） |
| :-- | :-- | :-- | :-- | :-- |
| **形态与数据** | 本地优先桌面应用（macOS & Windows），项目保存在本机 | 云端网页服务 | Web / Docker / 桌面端 | 本地桌面应用 |
| **模型与 CLI 接入** | 内置 Agent（Gemini、OpenAI 兼容、DeepSeek、百炼、Ollama）+ 本机 **Claude Code** / **Codex** / **Antigravity CLI** | 平台内置订阅制模型 | 自带 API Key 或本机 Ollama | 不涉及 PPT 生成 |
| **可编辑 PPTX 导出** | 原生可编辑文本、支持的 ECharts 图表、展示原语、`asvg:svgBlip` 矢量图标与演讲者备注 | 支持导出 PPTX（版式还原视模板而定） | 可编辑 PPTX / PDF | 无 |
| **会议记忆与知识库** | 录会议或导入录音 → 人工确认入库项目 Wiki 与问答库，制图和对话直接检索 | 无 | 无 | 无 |
| **排练与配速** | 按总时长分配每页秒数，生成指导卡与口播稿，超时提示可略过页 | 无 | 无 | 仅支持滚屏配速 |
| **现场放映与隐身提词** | 防录屏提词浮窗、屏幕镜像自动隐藏（熔断）与 PowerPoint 翻页联动 | 浏览器演示 | 导出或网页查看 | 专注提词滚屏，不含 AI 备稿与 PPT 联动 |
| **适合场景** | 重要汇报、售前方案、项目答辩的完整准备与现场开讲 | 快速做网页演示并在线分享链接 | 通过 API 或简单提示词批量生成幻灯片 | 录口播视频或照稿朗读 |

## 快速开始

**1 · 安装 Auro**。在[最新发布页](https://github.com/Johnsonpipi/Auro/releases/latest)下载适用于 Apple 芯片的 arm64 DMG 或 Windows x64 EXE。macOS 版使用临时签名，未经 Apple 公证。Windows 安装包未签名。安装前请查看发布说明和 SHA-256 校验值。

从源码启动时，先安装 Node.js 22.12.0 或更新版本，在项目根目录依次运行 `npm ci` 和 `npm start`。首次启动可能需要下载 Electron。详见[构建步骤](#从源码构建)。

在「设置 → 外观 → 界面语言」（Settings → Appearance → Language）中可以切换简体中文和 English。默认跟随系统，英文系统显示英文，其他系统显示简体中文。切换后立即生效，已有文稿、讲稿和语音转写设置保持不变。

**2 · 选择服务**。在「设置 → 模型服务」配置 API Key 或本地服务。创作坊还支持已登录的 Codex、Claude Code 和 Antigravity CLI。使用本机 CLI 时，模型请求仍可能发往云端。

**3 · 做第一份 PPT。** 点 **新建 PPT**，描述汇报内容，附上资料后发送。做完后同步到备战台，就可以开始排练了。

## 整体流程

```mermaid
flowchart LR
  A["会议助手<br/>录音 · 转写"] --> B["项目 Memory<br/>确认后的事实与问答"]
  B --> C["PPT 创作坊<br/>Agent 生成幻灯片"]
  C --> D["提词备战台<br/>时长预算 · 指导卡"]
  D --> E["放映<br/>原生全屏或 PowerPoint"]
  E -. "独立提词浮窗<br/>经同意后录音" .-> A
```

每一步都会用上前一步的结果：创作坊的 Agent 知道上周会议里聊过什么，备战台知道每页该讲多久。

## 功能一览

### PPT 创作坊

一个会调用工具的 Agent，把零散材料做成完整的 16:9 PPT。

- **引擎和模型随意换，页面与讲稿模型独立记忆**：支持内置 Agent（Gemini 和任意 OpenAI 兼容接口）以及本机的 **Codex CLI**、**Claude Code CLI**、**Antigravity CLI**（`agy acp`）。常用模型可以收藏并在对话栏一键切换；**页面（大纲/幻灯片）**与**讲稿**通道各自记忆独立引擎、模型与思考强度（含外部文稿的讲稿生成与改写），切标签自动切换，不用反复手调。
- **八套内置文稿体裁与交付模式**：内置商业与政企解决方案（`/解决方案`）、产品介绍与特性发布（`/产品介绍`）、操作手册与实操培训（`/操作手册`）、商业计划书与融资路演（`/商业计划书`）、工作汇报与经营复盘（`/工作汇报`）、行业研究与调研报告（`/行业研究`，默认外发阅读 `handout`）、主题演讲与大会 Keynote（`/主题演讲`）和技术方案与架构评审（`/技术方案`）。在创作坊首页、对话栏或 PPTX 导入处输入 `/` 可指定或切换体裁（`/自动` 恢复自动识别）。全部体裁管理、`.zip` 导入导出、从样稿提取自定义体裁以及「导入样稿时同步双提模板+体裁」开关集中在 **设置 → 叙事体裁**；交付流程支持现场汇报（`live-talk`）、实操培训（`training`）和外发独立阅读（`handout`）三种模式。
- **添加参考资料与资源库素材**。拖入或选择 PDF、DOCX、Markdown、CSV、JSON、HTML、图片和视频（MP4 / MOV / WebM），截图可用 `⌘V` / `Ctrl+V` 直接粘贴，也可从**资源库**挑选或输入 `@` 提及复用的 Logo、图标与产品素材（自动区分必用素材与风格参考）。上传的界面截图和短录屏支持抽帧识别，让操作手册标注对齐真实界面控件。单独拖入一份旧 `.pptx` 可以翻新文稿，保留原图和演讲者备注作为参考。
- **管理同名资料**。从不同文件夹导入两份 `汇报.pdf`，第二份会显示为 `汇报 (2).pdf`。重新导入同一路径的文件会更新对应资料。新建 PPT 时，若所有附件都导入失败，草稿会保留，生成不会启动。
- **编辑大纲和排序**。点选文字直接修改，拖动页码旁的手柄调整顺序。也可以让手柄获得焦点，按空格键拿起，用方向键移动，再按空格键放下。确认后逐页生成，过程中可以补充要求或插页。
- **可编辑展示原语与截图自动聚焦**：内置窗口框（`window-frame`）、带 `autoFocus` 编号标框与细节放大面板的 UI 标注（`ui-callout`）、步骤条（`step-rail`）和 Bento 展示卡（`bento-showcase`），支持「点选修改」，导出 PPTX 时保留原生可编辑分组与 `<a:srcRect>` 裁切原图。
- **点选修改**。选中幻灯片里的元素，告诉 Agent 要改什么，也可以不调模型直接从资源库替换页面图标或图片槽位。例如，在支持点选、以万元为单位的 ECharts 柱状图中，选中第四季度的柱子，输入「把 Q4 改为 192 万元，并同步本页关联指标」。也可以把单页恢复到历史版本。
- **配图补齐与交付引导**：文稿生成完成后通过交付卡统一跟进待补的 AI 配图与实拍/截图槽位，实时显示生成进度；外发阅读（`handout`）模式优先引导导出，并可按需生成阅读批注。
- **斜杠命令**：`/new` · `/template` · `/publish` · `/check` · `/source`（另支持 `/` 体裁快捷命令、`/自动` 与 `@` 资源库素材提及）
- **导出**。支持 PDF、含演讲者备注的可编辑 PPTX 和单文件 HTML，也可以同步到备战台。支持的图表与展示原语会导出为可编辑的文字、矢量图形和原生裁切图片，经净化处理的 SVG Logo 与图标会以 `asvg:svgBlip` 矢量 + 3× PNG 双轨嵌入 PPTX，部分复杂效果会保留为图片。
- **全链路 Prompt 缓存**（Gemini、OpenAI、Anthropic 以及 CLI 会话复用），实时显示缓存命中率和用量。

<img src="assets/screenshots/engines.png" width="760" alt="在创作坊引擎设置中选择内置 Agent 或本机 CLI">

### 模板库

- **八套内置设计体系**：`钴蓝极白 · 科技白皮书`、`曜石黑 · 瑞士编辑极简`、`青黛纸白 · 智研编辑`、`墨黑极简 · 瑞士网格`、`电光紫 · 黑白先锋咨询`、`锐黑生机绿 · 科技趋势报告`、`柔光编辑 · 年度趋势洞察`、`电光蓝 · 暖米纸编辑网格`，按每页内容自动选择最合适的版式。
- **从 PDF 或 HTML 提取模板**。选择「制作模板」，拖入设计稿（支持 Claude Design 导出的 HTML），AI 会提炼出色板、字号层级、页眉页脚规范、`style.md` 和整套 1920×1080 版式。
- **查看与微调**：可以单页精看、全景总览或查看设计规范；通过对话微调模板，或者复制一份作为起点。
- **用 `.zip` 分享**：导出自定义模板包后可在另一台电脑上直接导入（自定义体裁包可在 **设置 → 叙事体裁** 中导入导出）。导入时会检查路径安全，并清理其中的 HTML。

<table>
<tr>
<td width="50%"><img src="assets/screenshots/template-library.png" alt="查看内置模板库中的八套设计"></td>
<td width="50%"><img src="assets/screenshots/template-detail.png" alt="模板详情：逐页预览所有版式"></td>
</tr>
</table>

### 资源库

跨 PPT 会话复用的本地视觉素材库，集中管理品牌 Logo、图标、产品配图、实拍照片与插画。

- **全局与项目双作用域**：支持按全局通用或所属项目空间归类，本地内容哈希去重，引用到文稿时按需拷贝隔离；可设置浅底 / 深底默认品牌 Logo，新建 PPT 时按需自动装配。
- **内置 293 枚离线图标**：随应用内置一套单色矢量 SVG 图标（RemixIcon 子集），离线秒搜、自动随幻灯片主题变色，导出 PPTX 依然清晰锐利。
- **创作坊全链路复用**：在新建 PPT、对话栏与点选修改中均可弹窗挑选或输入 `@` 提及素材，也支持将素材直接拖拽到幻灯片图片槽位、零 LLM 快速替换图标/图片，或由 Agent 自动检索并置入。
- **可选 AI 自动打标与批量同步**：开启后自动在后台识别素材摘要与建议标签（支持手动锁定字段、跨项目缓存隔离，可在 **设置 → 模型服务** 随时开关）；支持批量管理、`.zip` 素材包导入导出，以及原地替换素材文件后一键同步更新已引用文稿（支持撤销）。

### 项目空间与知识库

- **全局搜索**。点击侧边栏的搜索按钮，或在主窗口按 `⌘K` / `Ctrl+K`，查找项目、演示文稿、素材、会议、知识库内容、设置和命令。
- **主舞台多会话 AI 对话**：每个项目都配有一块宽幅 AI 对话工作区，带可折叠的历史会话栏和按需展开的知识抽屉。提问自动检索项目资料与知识库，回复附带可点选的引用溯源，并支持一键把问答沉淀进高频问答库。
- **结构化项目知识库**：包含四个固定维度页面——**立场与底线红线**、**核心数据与事实**、**产品与技术架构**、**竞品与异议拆解**，以及一份**高频问答库**。
- **资料自动归档与冲突提醒**：支持导入 `md`、`docx`、`pdf`、`pptx`、`csv`、`html` 等文件，AI 自动归档到对应页面并在发现与已有内容矛盾时给出提醒。创作坊和项目对话都能毫秒级检索。

### 讲稿工作台与现场配速

- **查看生成进度**。生成讲稿时，侧边栏只在当前任务对应的文稿旁显示「处理中」。即使两个项目的 PPT 同名，也能看出正在处理哪一份。
- **一体化讲稿分镜与独立讲稿模型**：无论是创作坊生成的文稿，还是外部导入的 `.pptx` / `.pdf`，都统一在讲稿分镜工作台里备课，配有独立的讲稿 AI 对话通道和独立讲稿模型配置（也可在 **设置 → 创作坊引擎** 中指定或重置），批量生成、单页改写与对话润色均不干扰 PPT 制图模型。
- **按时长生成指导卡**：设定陈述和答辩时长，Auro 按每页内容分配秒数（默认每分钟 240 字）。每张卡包含一句话定调、三步推进脉络、容易讲错的数字和名称，以及翻页过渡语；按一下键就能切换到完整口播稿。
- **口播稿编辑**：`⌘B` / `Ctrl+B` 标记重读，`/` 插入换气停顿，支持完整的撤销与重做，底部实时显示字数和预计时长。
- **增量同步**：原 `.pptx` 或 `.pdf` 更新后，只重写有变化的页面，手动改过的内容和排练记录都会保留。
- **现场配速**：计时器显示进度。讲慢了，Auro 会根据每页的优先级（必讲、常规、可略过）建议跳过哪些。
- **全量口播提词**：口播稿在浮窗中直接完整展示（支持阶梯气口短句或整段排版），无需跟读滚动，一眼扫全页。
- **排练复盘**：超过 30 秒的排练都会记录每页的计划用时和实际用时，一键按真实语速重新分配时长。

### 放映与隐身

- **原生全屏放映**。Auro 可以直接放映 PDF、创作坊 HTML 和已在备战台准备好的外部 PPTX。创作坊 HTML 支持播放内嵌视频。首次为外部 PPTX 备稿时，需要桌面版 PowerPoint 导出页面画面。也可以切回 **Microsoft PowerPoint** 放映，Auro 会自动跟上页码（macOS 通过 AppleScript，Windows 通过 PowerPoint COM 联动）。
- **防录屏保护**：提词浮窗和放映小窗在 macOS 与 Windows 上均默认开启系统级防录屏保护；在较新 macOS（ScreenCaptureKit）或部分共享工具下，整屏共享仍可能拍到浮窗，线上会议请**只共享放映窗口**（不要共享整个屏幕）。接外接屏放映时，外接屏只显示干净的幻灯片画面。
- **镜像熔断**：一旦检测到屏幕镜像（macOS 通过 `system_profiler`，Windows 通过 Win32 `QueryDisplayConfig`），提词浮窗会自动隐藏。
- **放映小窗**。演示时可切换提词浮窗、指导卡和口播稿。录音前请先告知参会者并征得同意。

### 会议助手与项目 Memory

- **三种录音方式**，默认保存为 `.m4a` 原声（Windows 未安装 `ffmpeg` 时自动降级保存为 `.wav`）：
  - **线上会议**：同时录电脑系统声音（`[对方]`）和麦克风（`[我方]`），去除公放回声，实时转写。
  - **线下会议**。只录麦克风，音频分段写入本机。停止后会调用所选的转写服务，使用云端服务时音频会离开本机。
  - **导入录音**：支持手机或录音笔的 `.m4a / .mp3 / .wav / .aac / .mp4 / .flac` 文件（Windows 上导入非 WAV 音频需本机可用 `ffmpeg`）。
- **放映锚点**：如果录音时正在放映，每次翻页都会记成 `[P几]`，PPT 里的专有名词也会传给转写服务，帮它写对；会议中还能给重要时刻打星标。
- **纪要与 Memory 卡**：自动整理结论、拍板事项和双方待办，并提出可以存进知识库的内容；和已有内容矛盾时会提醒你。点任意时间戳就能跳回那段原声复听。确认无误后点 **确认入库**，内容就会加进项目知识库。

### 外观

支持浅色、深色（纯黑）或跟随系统，提供 6 套主题配色和多款提词浮窗样式（玻璃、纸面、高对比、字幕）。所有设置都能搜索。

## 模型与服务

| 能力 | 支持的后端 | 说明 |
| :-- | :-- | :-- |
| **大语言 / 视觉模型** | Google Gemini · OpenAI 兼容接口 | 内置阿里云百炼、DeepSeek、硅基流动、OpenAI、本机 **Ollama** 预设；推理模型的 `<think>` 内容会自动去掉 |
| **创作坊引擎** | 内置 Agent · Codex CLI · Claude Code CLI · Antigravity CLI | 通过各 CLI 的官方协议接入，并复用你的会话 |
| **AI 配图** | Codex CLI · Gemini · OpenAI 兼容生图 | 可以给任意图片位置生成配图，也可以换成本地图片或粘贴的图 |
| **语音转写** | Gemini Audio · 百炼 Qwen3-ASR · OpenAI 兼容 | 通过 `/audio/transcriptions` 接入 Whisper、Groq、SenseVoice 或本机 faster-whisper |

API Key 也可以通过环境变量提供：`GEMINI_API_KEY`、`OPENAI_API_KEY`、`DASHSCOPE_API_KEY`、`DEEPSEEK_API_KEY`。

## 快捷键

| macOS | Windows | 作用 |
| :-- | :-- | :-- |
| `⌘K` | `Ctrl+K` | 在 Auro 主窗口打开全局搜索 |
| `⌥⌘1` / `⌥⌘2` | `Ctrl+Alt+1` / `Ctrl+Alt+2` | 提词浮窗：指导卡 / 口播稿 |
| `⌥⌘L` | `Ctrl+Alt+L` | 开始 / 停止会议录音 |
| `⌥⌘H` | `Ctrl+Alt+H` | 隐藏 / 显示提词浮窗 |
| `⌥⌘M` | `Ctrl+Alt+M` | 解锁 / 锁定浮窗拖动（松手后吸附到最近的屏幕边缘） |
| `⌥⌘T` | `Ctrl+Alt+T` | 开始 / 暂停计时 |

搜索快捷键在主窗口内使用。其余系统级快捷键可在 **设置 → 快捷键** 中修改，和其他应用冲突时会提醒你。

## 常见问题

**Auro 可以作为 Gamma 或其他云端 AI PPT 工具的开源替代吗？**<br>
可以。如果你的核心诉求是本地保存资料、自带模型 Key（Gemini、DeepSeek、阿里云百炼、硅基流动、本机 Ollama）或复用已登录的编程 CLI、导出可编辑 `.pptx`，并且顺带完成讲稿排练和现场提词，Auro 很合适。如果只需要快速做网页演示并分享在线链接，Gamma 这类云端工具会更轻量。

**可以直接用 Claude Code、Codex CLI 或 Antigravity CLI 来做 PPT 吗？**<br>
可以。在 **设置 → 模型服务 / 创作坊引擎** 中，Auro 通过官方协议接入本机已登录的 **Claude Code CLI**、**Codex CLI** 或 **Antigravity CLI**（`agy acp`）并复用会话。拖入 PDF、Word、Markdown、截图或旧 `.pptx`，就能直接生成 16:9 幻灯片并导出含演讲者备注的可编辑 `.pptx`，不需要额外买一份 AI PPT 会员。

**可以离线或接本机 Ollama 运行吗？**<br>
文稿、模板、素材库、录音和排练记录默认都存在本机磁盘。大语言模型可以指向本机 **Ollama** 或兼容 OpenAI 接口的本地服务，语音转写可以通过 `/audio/transcriptions` 接入本机 `faster-whisper`。如果开启了云端配图、Gemini PDF 解析、资源库 AI 自动打标或云端 CLI，对应请求仍会发往所选服务商，详见[隐私说明](PRIVACY.zh-CN.md)。

**导出的 PPTX 在 PowerPoint / WPS 里真的可编辑吗？**<br>
是的。创作坊导出 16:9 `.pptx` 并保留演讲者备注：正文文字、支持的 ECharts 图表、展示原语（`window-frame`、带 `<a:srcRect>` 裁切原图的 `ui-callout`、`step-rail`、`bento-showcase`）都会导出为原生可编辑对象；SVG Logo 与图标以 `asvg:svgBlip` 矢量 + 3× PNG 双轨嵌入。仅部分复杂视觉效果会保留为图片。

**线上开会（腾讯会议 / 飞书 / Zoom / Teams）共享屏幕时，防录屏提词浮窗怎么避免被对方看到？**<br>
提词浮窗和放映小窗在 macOS 与 Windows 上均默认开启系统级防录屏保护，检测到屏幕镜像时会自动隐藏浮窗。由于较新 macOS（`ScreenCaptureKit`）及部分会议软件在「共享整个屏幕」时仍可能拍到受保护浮窗，线上会议请**只共享放映窗口**（或接外接屏放映），开讲前先确认一次接收端画面。

**我已经做好了现成的 PPTX 或 PDF，还能用 Auro 做演讲提词和排练吗？**<br>
可以。把现有 `.pptx` 或 `.pdf` 导入备战台即可按目标时长生成指导卡和口播稿；原稿改动后支持增量同步，保留你手改的内容和排练记录。放映时既可以用 Auro 原生全屏放映，也可以继续用 **Microsoft PowerPoint** 放映，Auro 会自动跟上翻页（macOS 通过 AppleScript，Windows 通过 PowerPoint COM）。

### Windows 常见问题

| 遇到的问题 | 可以怎么做 |
| :-- | :-- |
| Antigravity 找不到 agy 或提示未挂载 studio MCP | 在「设置 → 创作坊引擎 → Antigravity」填写 agy 的安装目录（如 `D:\Tools\agy`）或完整路径（如 `D:\Tools\agy\agy.exe`），然后点击「检查连接」。若提示账号需要验证，请在终端运行 `agy models` 并按提示操作。 |
| 创作坊读不出 PDF 参考资料 | 每份上限 **50 MB**。先试试能否选中并复制文字。纯扫描件可先做文字识别（OCR），或把需要的文字粘贴到输入框。 |
| 「制作模板」导入 PDF 失败 | Windows 上每份设计源 PDF 最多 **80 MB、300 页**。超过任一上限，请压缩文件或拆出有代表性的页面。 |
| 导出 PPTX 时无法保存 | 关闭 PowerPoint 中打开的同名目标文件，或用较短的文件名另存到有写入权限的文件夹。 |
| 导出后提示某些页面需要核对 | 按提示的页码检查图片、标签和列表编号。若图片缺失，请先在创作坊确认原图能正常显示，再重新导出。 |
| 没安装 PowerPoint，能做哪些操作？ | 创作坊可直接导出 PPTX。为外部文稿生成讲稿时，可以先把原稿另存为 PDF，再导入备战台。 |

## 隐私

- 文稿、模板、素材、知识库、录音和排练记录保存在本机。macOS 的数据根目录是 `~/Library/Application Support/`，Windows 为 `%APPDATA%`。安装版使用其中的 `stealth-prompter-copilot`，源码版（`npm run dev` 和 `npm start`）使用独立的 `auro-dev`，两者不会自动同步。
- 在应用内填写的 API Key 通过 Electron `safeStorage` 加密后写入设置文件。系统加密不可用时，新输入的密钥仅在当前会话保留。
- 使用 Gemini 准备演示时可能上传完整 PDF。若开启资源库 AI 自动打标，系统会将降采样后的图片或净化后的 SVG 源码发往所选模型（可在设置中关闭）。语音转写、生图、朗读和 CLI 可以各自访问不同的服务商。仅配置本地文本模型不能保证其他功能离线运行。
- 请查看[数据流向、权限与删除说明](PRIVACY.zh-CN.md)。演示和反馈时使用虚构材料，避免在日志、录音或截图中暴露个人信息。

## 合规使用

请遵守适用法律和所在机构的规定。仅处理有权使用的资料。录制他人声音或将会议内容发给第三方服务前，应向参会者说明用途并取得必要同意。

## 从源码构建

需要 macOS 13+ 或 Windows 10/11（64 位）以及 Node.js ≥ 22.12.0。项目使用 npm 锁文件，推荐 Node.js 22 的最新补丁版。用 `node -v` 检查当前版本。

```bash
npm ci
npm start          # 构建并启动 Auro Dev
npm run dev        # 开发模式，支持热更新
```

```bash
npm run typecheck         # TypeScript 类型检查
npm test                  # 单元测试
npm run test:startup      # 桌面测试，覆盖启动、交互、PDF 导入和 PPTX 导出
npm run test:charts       # 图表生成、点选修改和导出测试
npm run test:showcase     # 展示原语、截图自动聚焦和原生 PPTX 导出测试
npm run build             # 生产构建
npm run package:mac       # 在 release/ 下生成本机架构的 .app 和 .dmg
npm run package:win       # 在 release/ 下生成 Windows x64 程序与 NSIS 安装包（Setup.exe）
npm run start:no-stealth  # 关闭防录屏启动（方便截图）
```

`npm run package:win` 会通过 [NSIS](https://nsis.sourceforge.io/)（`makensis`）生成带安装向导、开始菜单/桌面快捷方式与卸载程序的 `release/Auro-<version>-Setup-x64.exe`。可在 Windows 原生执行，也支持在 macOS 交叉打包（需安装 `brew install makensis`，并将对应版本的 `electron-v<ver>-win32-x64.zip` 放到 `~/Library/Caches/electron/` 或通过 `ELECTRON_WIN_ZIP` 指定）。Windows 上可选将 `ffmpeg` 加入 `PATH`，以支持 `.m4a` 录音和导入非 WAV 音频。

本地 macOS 安装包使用临时签名，未经 Apple 公证；本地 Windows 安装包未做代码签名，首次安装时可能弹出 Windows Defender SmartScreen 提示。只运行你能核实来源的构建。遇到 macOS 完整性或恶意软件警告时，请停止安装并参考 [Apple 的安全说明](https://support.apple.com/zh-cn/102445)。

<details>
<summary>项目结构</summary>

```text
electron/      主进程：窗口、隐身、放映、备战台、会议、大模型与 CLI 桥接、创作坊、资源库、知识库
src/
├── prep/      主窗口：项目空间、备战台、卡片编辑器、PPT 创作坊、模板库与资源库
├── hud/       隐身提词浮窗
├── mini/      放映小窗
├── stage/     全屏放映渲染端
└── listen/    系统音频采集
resources/     PPT 创作坊运行时、内置设计体系、内置文稿体裁与内置离线图标
```

</details>

## 社区

欢迎提交问题和改进建议。请先阅读[贡献指南](CONTRIBUTING.md)，并使用虚构数据演示问题。安全问题请按照[安全报告指引](SECURITY.md)私下反馈。

查看[更新记录](CHANGELOG.md)了解当前源码的变化。

## 许可证

Auro 原创代码采用 [MIT 许可证](LICENSE)。部分文案检查材料标注为 [CC BY-NC 4.0](licenses/lieflat-less-ai-tone.txt)，含非商业限制。分发或商用前请先查阅[第三方声明](THIRD_PARTY_NOTICES.md)，核对相关组件、模板与图像的适用条款。
