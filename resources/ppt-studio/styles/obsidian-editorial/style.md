# 曜石黑 · 瑞士编辑极简（Design System）

## 1. 风格定位
提取自前沿 AI 科技白皮书与高端战略洞察报告的**极简无彩色瑞士编辑风（Swiss Editorial Monochrome）**。整套模板以纯白画布为底、浅暖灰块面构建结构、纯黑实体块锚定核心结论与关键数据，摒弃廉价装饰与多色混乱，依靠精准的网格秩序、留白节奏、黑白反转层级与锐利排版建立极强的专业权威感与现代科技感。仅在封面、章节过渡与尾页通过「虹彩颗粒感抽象渐变视觉」注入克制的艺术呼吸感。

## 2. 色板与用色比例
| 角色 | Hex | 用途 | 占比建议 |
| --- | --- | --- | --- |
| 纯白画布底色 | `#FFFFFF` | 内容页主底色、白底描边卡、内嵌白卡片与胶囊 | 55%～65% |
| 浅暖灰面色 | `#F4F4F3` | 核心卡片底色、分组浅灰通栏条、流程图画布框 | 20%～25% |
| 曜石黑主强调色 | `#0A0A0A` | 主标题、纯黑汇总通栏条、Hero KPI 黑卡、重点编号条、主数据柱 | 8%～12% |
| 深炭灰次强调 | `#262626` | 行动按钮、二级黑块、深色图表次级柱 | 3%～5% |
| 柔和正文灰 | `#595959` | 导语结论、卡片说明正文、双色金句后半句（`#6E6E6E`） | 文字主次分层 |
| 极细边框与分割线 | `#E5E5E3` / `#D4D4D2` | 页眉贯穿线、卡片内分割线、表格横线（`#EFEFED`）、白底卡片描边 | 极细线条（1px～1.5px） |
| 数据灰度阶梯 | `#0A0A0A` / `#666666` / `#B5B5B0` | 堆叠柱状图、进度条与多维度数据区分 | 仅数据可视化区 |

## 3. 字体与字号层级（1920×1080 标准）
- **字体栈**：`'Inter', 'PingFang SC', 'HarmonyOS Sans SC', 'Microsoft YaHei', sans-serif`
- **数字排版**：所有数据、金额、百分比与页码必须设置 `font-variant-numeric: tabular-nums;`
- **封面类别眉标**：20px，全大写或中文宽字距（`letter-spacing: 0.18em`），`#737373`
- **封面大标题**：72px～80px，font-weight `600`，line-height `1.12`，letter-spacing `-0.03em`，`#0A0A0A`
- **内容页主标题（H1）**：44px～46px，font-weight `600`，line-height `1.18`，letter-spacing `-0.025em`，`#0A0A0A`
- **导语 / 结论摘要**：22px，font-weight `400`，line-height `1.48`，`#595959`
- **超大 Hero KPI**：68px～76px，font-weight `500`～`600`，letter-spacing `-0.03em`
- **次级 KPI / 模块大标题**：32px～40px（数字）、26px～28px（卡片标题），font-weight `600`
- **正文 / 卡片说明 / 表格内容**：20px～22px，font-weight `400`，line-height `1.52`，`#525252`（阅读正文严格不低于 20px）
- **极简编号 / 页脚注脚 / 图例**：18px（仅限短标注与页码，不用于正文段落）

## 4. 页面框架与留白规范
- **画布尺寸**：严格 `1920px × 1080px`，`overflow: hidden`，`box-sizing: border-box`
- **安全边距**：左右 `80px`，顶部 `44px`，底部 `40px`
- **页眉**：左置极简双竖条几何标 + 品牌名 + 细竖线 + 章节名，右置等宽两位灰字页码，底部 `1px solid #E5E5E3` 通栏细线
- **标题区**：页眉下 `30px` 放置主标题，主标题下 `12px` 放置 1～2 行导语结论，不做花哨色块底栏
- **留白原则**：每页保持 25% 以上纯白呼吸空间；卡片间距 `20px～24px`，卡片内边距 `24px～32px`

## 5. 核心组件写法
1. **双态卡片对比语法**：
   - **A 态（浅灰无边实卡）**：`background: #F4F4F3; border-radius: 16px; padding: 26px 28px;`（用于主力方案、核心能力组）
   - **B 态（纯白细边描边卡）**：`background: #FFFFFF; border: 1.5px solid #D4D4D2; border-radius: 16px; padding: 26px 28px;`（用于扩展方案、对比组、图表与公式拆解外框）
2. **纯黑通栏汇总条（Solid Black Bar）**：`background: #0A0A0A; color: #FFFFFF; border-radius: 14px; padding: 16px 28px; display: flex; justify-content: space-between; align-items: center;`，左侧白字标题（22px～24px 粗体），右侧浅灰解释短语（20px `#A3A3A3`）。
3. **浅灰分组通栏条**：`background: #F2F2F0; color: #0A0A0A; border-radius: 14px; padding: 14px 28px;`。
4. **黑白胶囊标签**：核心项采用纯黑圆角条（`#0A0A0A` 底白字，`border-radius: 10px`），次级能力项采用白底细边胶囊（`#FFFFFF` 底，`1px solid #E2E2DF`，`#525252` 字）。
5. **双色思想领导力金句**：40px～52px 大字，前半句 `#0A0A0A`，后半句 `#737373`，一气呵成、无需外框。
6. **步骤与流转箭头**：必须使用独立 flex/grid 子项承载极简细线 SVG 箭头（`#737373` 或 `#0A0A0A`，stroke-width `1.6`），严格满足 N 步配 N-1 个箭头。

## 6. 配图语言与 AI 生图提示词规范
- **艺术风格**：仅在封面、章节过渡页与尾页使用「**虹彩颗粒感抽象渐变球体 / 胶片噪点弥散光影**」（Swiss Editorial Risograph / Grainy Iridescent Gradient Orb），以柔和暖橙红（`#F25C2A`）、冰雾蓝（`#B8CFE0`）、暮光紫（`#7A85D6`）交融并附细腻胶片颗粒质感，作为黑白画布中唯一的高级色彩锚点。
- **产品截图位**：在图文展示页使用 `<image-slot data-source="user">` 预留真实界面/系统截图位，配浅灰外框与圆角。
- **AI 生图英文 Prompt 参考**：`Minimalist editorial abstract artwork, luminous sphere with grainy risograph gradient texture blending warm vermilion orange, icy powder blue, and muted periwinkle violet, fine film grain, Swiss graphic design aesthetic, ultra clean composition, no text, no watermark`

## 7. 绝对禁忌
- **禁止彩色污染正文**：正文页面的卡片、表格、标签、图标严禁出现高饱和蓝/绿/红/黄装饰色；保持纯粹的曜石黑、浅暖灰与纯白层级。
- **禁止重阴影与立体拟物**：不用 `box-shadow` 浮夸阴影，完全依赖浅灰面色与 `1px～1.5px` 极细边框界定边界。
- **禁止 Emoji 与杂乱图标**：图标仅用 `1.5px` 极简黑色/深灰线性 SVG。
- **禁止信息过载与溢出**：单卡正文控制在 2～4 行内，杜绝小字堆砌与内容撑破 `1920×1080` 容器。
