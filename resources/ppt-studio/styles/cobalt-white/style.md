# 钴蓝极白 · 科技白皮书 — 设计系统规范

## 1. 风格定位与视觉气质
本模板源自国际顶级 IT 咨询与工业软件白皮书视觉语言，核心气质为**「锐利现代、高对比克制、理性工程美学」**。
- **白底内容页**：以极致纯净的 `#FFFFFF` 为底，利用高饱和电光钴蓝 `#1B1AB4` 与极粗曜石黑 `#111114` 形成强视觉锚点；模块载体使用无边框、大圆角（20px）的浅薰衣草蓝 `#EAEBF9` 色块，拒绝多余描边与厚重阴影。
- **暗夜高潮页**：封面下半部、章节过渡页、总结行动页与封底切换为深午夜蓝 `#040A68` 或纯曜石黑 `#05050A`，配合亮电光蓝 `#5262FF` 线框与微光蓝玻璃 3D 视觉，形成极具节奏感的明暗呼吸感。
- **适用场景**：技术白皮书、工业互联网/云平台方案、数字化转型架构汇报、B2B 解决方案售前讲解与高管决策报告。

## 2. 精确色板与用色比例
| 语义角色 | Hex 色值 | 典型用途 | 页面占比参考 |
|---|---|---|---|
| **主画布纯白** | `#FFFFFF` | 正文页底色、封面文字区、反白文字 | 65%～75% |
| **电光钴蓝（主色）** | `#1B1AB4` | 双色大标题强调段、H2 小标题、圆形序号徽标、实心底部结论横条、关键 KPI 数字 | 10%～15% |
| **深午夜蓝（辅深色）** | `#040A68` → `#020538` | 章节页全屏底色、总结行动页底色、深色对比主卡 | 暗页主导（75%） |
| **浅薰衣草蓝（面色）** | `#EAEBF9` | 无边框圆角内容卡、序号条块底、跨部门摘要容器、浅色表头 | 15%～25% |
| **亮电光蓝（微光点缀）** | `#5262FF` | 暗夜页 CTA 胶囊按钮、暗夜页描边线框、进度高亮 | 2%～5% |
| **极夜曜石黑** | `#05050A` | 封面视觉区底色、封底页全屏底色、3D 科技图底色 | 封面/封底主导 |
| **极粗标题黑** | `#111114` | H1 主标题、卡片主标题、页脚品牌名与页码 | 文字主色 |
| **正文深灰** | `#262938` | 正文段落、列表说明文字 | 文字次主色 |
| **辅助中灰** | `#5A5E75` | 副标题、页脚项目名、注释与次要维度标签 | 辅助信息 |
| **极浅页脚底 / 分割线** | `#F5F6FA` / `#E4E6F4` | 页脚微灰底带、极细横向分隔线 | 结构辅助 |

## 3. 字体与字号层级（1920×1080 严格底线 ≥20px）
- **字体栈**：`'PingFang SC', 'Microsoft YaHei', 'Helvetica Neue', Arial, sans-serif`（数字/英文指标配合 `font-variant-numeric: tabular-nums`）。
- **封面主标题**：`64px～72px`，`font-weight: 900`，`line-height: 1.12`，`letter-spacing: -0.025em`。标志性双色写法：前半核心断言用 `#1B1AB4`，后半主题补充用 `#111114`。
- **章节页大标题**：`58px～64px`，`font-weight: 900`，纯白 `#FFFFFF`；章节编号 `96px～112px`，`font-weight: 900`，`#5262FF` 或半透白。
- **正文页主标题（H1）**：`42px～46px`，`font-weight: 900`，`#111114`，`line-height: 1.18`。
- **模块小标题 / 钴蓝小标题（H2）**：`26px～30px`，`font-weight: 800`，优先使用 `#1B1AB4`（图文双栏、卡片主标）或 `#111114`。
- **卡片正文 / 列表说明**：`20px～22px`，`font-weight: 400～500`，`#262938`，`line-height: 1.55`。
- **结论横条 / 强调短句**：`22px`，`font-weight: 700`，纯白 `#FFFFFF` 置于 `#1B1AB4` 实心横条内。
- **KPI 超大数字**：`52px～64px`，`font-weight: 900`，`#1B1AB4`（白底）或 `#FFFFFF`（深蓝底）。
- **页眉章节眉标 / 页脚文字**：`20px`（绝不低于 20px），保持大屏投影清晰可读。

## 4. 1920×1080 页面框架与安全边距
- **画布尺寸**：固定 `1920px × 1080px`，`overflow: hidden`，采用 `display: flex; flex-direction: column;` 纵向稳态布局。
- **左右安全边距**：统一 `80px`（有效内容宽 `1760px`）。
- **顶部页眉区**：`padding: 44px 80px 0 80px`，由 10px 钴蓝圆点 + 20px 章节眉标（`#1B1AB4`）与 44px 极粗 H1 组成。
- **中部内容区**：`flex: 1; min-height: 0; padding: 28px 80px 22px 80px;`。
- **底部结论横条**：`margin: 0 80px 20px 80px; border-radius: 18px; background: #1B1AB4;`（标志性设计资产，适合提炼全页唯一核心结论）。
- **底部极简白皮书页脚**：高 `64px`，浅灰底 `#F5F6FA` + 顶部 `1px solid #E4E6F4`；左侧为品牌标识方块 + 加粗品牌名 + 竖线 `|` + 项目名称；右侧为加粗页码与总页数。

## 5. 核心组件写法规范
1. **浅紫蓝大圆角无边框卡片（核心容器）**：
   - `background: #EAEBF9; border-radius: 20px; padding: 28px 32px; border: none; box-shadow: none;`
   - 严禁叠加厚重投影或深灰粗边框，保持国际白皮书的扁平通透感。
2. **钴蓝圆形序号徽标（标志性视觉锚点）**：
   - `width: 48px; height: 48px; border-radius: 50%; background: #1B1AB4; color: #FFFFFF; font-size: 24px; font-weight: 900; display: flex; align-items: center; justify-content: center; flex-shrink: 0;`
   - 用法 A：置于浅紫蓝圆角条块左侧（横向列表/洞察条目）。
   - 用法 B：用 `2px solid #1B1AB4` 细线串联多个圆形徽标，构成垂直导航轨或横向步骤链路。
3. **实心钴蓝结论横条**：
   - `background: #1B1AB4; border-radius: 18px; padding: 18px 32px; color: #FFFFFF;`
   - 可在左侧放半透明圆点或感叹号圆标，单行或最多两行精炼结论（≤45 字）。
4. **暗夜页电光蓝描边行动框**：
   - 仅用于 `#040A68` 深午夜蓝页面：`background: rgba(27,26,180,0.22); border: 1.5px solid #5262FF; border-radius: 22px; padding: 28px 36px;`，右侧可配 `#5262FF` 实心圆角胶囊按钮（`border-radius: 999px`）。
5. **步骤连接箭头（严格合规范式）**：
   - N 个步骤必须配 N-1 个独立 Flex/Grid 子项箭头（使用简洁 SVG 细线箭头或钴蓝实心三角，严禁把箭头写死在卡片内部或使用 Emoji）。
6. **表格与对比矩阵**：
   - 整表外层 `border-radius: 20px; overflow: hidden;`；表头使用 `#1B1AB4` 白字或 `#EAEBF9` 深蓝字；行间仅用 `1px solid #E4E6F4` 细横线，零竖线或极弱竖线。

## 6. 配图语言与 AI 生图提示词规范
- **统一视觉画风**：暗夜曜石黑 `#05050A` 背景下的**「发光电光钴蓝玻璃几何 / 全息工业蓝图 / 深蓝光学数据流」** 3D 渲染风格。所有内容页配图容器均采用 `border-radius: 20px～24px; overflow: hidden;`。
- **典型画面主题**：半透明发光蓝宝石玻璃立方体（数据与多维模型）、深蓝全息线框机械臂/工厂建筑、暗蓝服务器机房光柱、抽象蓝光二进制与节点图谱。
- **AI 生图统一风格后缀**：
  `futuristic enterprise tech 3D render, deep obsidian black background (#05050A), luminous electric cobalt blue (#1B1AB4) and glowing cyan-periwinkle (#5262FF) translucent glass geometry, crisp volumetric light trails, ultra-clean minimalist corporate whitepaper aesthetic, octane render, no text, no watermark`

## 7. 严格禁忌
- **禁止**使用小于 `20px` 的正文、标签、表格或页脚字号。
- **禁止**引入无关暖色（橙、红、黄、棕）破坏冷峻纯净的钴蓝极白秩序。
- **禁止**在浅紫蓝卡片外叠加厚重黑色投影、花哨渐变描边或毛玻璃噪点。
- **禁止**使用任何 Emoji 表情符号；所有图标采用简洁单色 SVG 或纯几何圆形序号徽标。
- **禁止**在模板中保留任何源文档品牌名、客户名、作者名或真实产品名。
- **禁止**使用 `<script>` 脚本、外链 CDN 字体或复杂 CSS 滤镜，确保 HTML 与导出 PPTX 高保真可编辑。
