# Electric Violet · Strategy

## Visual direction
Use black and white planes, straight edges and fine Swiss rules for a technology strategy report. Reserve violet for decisions, figures, chapter numbers and the brand mark. Break up the white pages with a pale gallery cover, a 30/70 chapter split, a 50/50 chart spread, a black timeline and a black closing page.

## Palette
- **White** — `#FFFFFF` for 65%. Use for the contents, main slides, tables and action columns.
- **Black** — `#000000` for 20%. Use for chapter columns, split charts, the timeline and the close.
- **Electric violet** — `#A100FF` for 7%. Use on the chevron, bars, primary KPIs and future timeline.
- **Royal purple** — `#7500C0` for 4%. Use for headings on white. Use `#6B00B8` for the second chart series.
- **Lavender** — `#B455FF` for 2%. Use for years, chapter numbers, titles and links on black.
- **Gallery gray** — `#F4F4F5` for 2%. Place artwork against `#F2F2F4`.
- **Text and rules** — use `#18181B` and `#52525B` on white, `#B8B8C2` on black. Use `#111111` or `#E4E4E7` for light-page dividers and `#3F3F46` or `#27272A` on dark pages.

## Type
Use Helvetica Neue or Arial with PingFang SC, HarmonyOS Sans SC, Noto Sans SC and Microsoft YaHei fallbacks. Use tabular numbers for dates, percentages and tables.

- **Cover** — 76–88 px, weight 800, 1.08 line height, −0.03 em tracking.
- **Chapter** — 60–68 px, weight 800, 1.1 line height.
- **Slide title** — 44–48 px, weight 800, 1.15 line height, −0.025 em tracking.
- **Module and section headings** — 26–30 px at 1.25 line height and 22–24 px at 1.3. Use weight 700.
- **Body** — 20–22 px, weight 400, 1.55 line height. Use weight 600 for takeaways and metric labels.
- **KPI** — 64–84 px, weight 800, violet or black.
- **Running text and notes** — 18 px. Keep even short source notes at 16 px or larger.

## Page frame
Use a clipped 1920 × 1080 border box with 88 px side margins and 1744 px of usable width. Set the header 36 px from the top. On the left, place the brand and report title. On the right, allow 28 px between the chapter and the page count.

Use one bold `page-fraction` element for `{{PAGE_NUM}} / {{PAGE_TOTAL}}`. A separate `page-num` beside it will duplicate the number after syncing.

Place the takeaway 34 px from the bottom, flush with the grid. Use `#F4F4F5` on white or `#18181B` with a 1 px `#27272A` outline on black. Place a sharp 20 × 20 px violet chevron inside the bar, 14 px from the text. Keep the chevron at the same left and bottom margins on pages without a bar.

## Components
- **Editorial columns** — purple heading, 1 px black rule, bold introduction and body.
- **Cards** — flat gray panels or white panels with a 1 px outline. Keep all corners square.
- **Split charts** — put analysis on white at left. On black at right, use a lavender title, horizontal violet bars and bold white percentages. Add `#C084FC` or `#3B0764` for extra categories.
- **Timeline** — use a 1.5 px line and 16 px downward ticks. Start in white, mark future dates in lavender and finish with a violet arrow.
- **Tables** — a 2 px black rule below the heading and 1 px light gray rules between rows. Align important figures right in bold purple.
- **Steps** — place one independent SVG chevron between adjacent cards.

## Imagery
Use diagonal sculptures, spheres or layered ripples. Reserve a pale area for the cover text and a sharp dividing edge for the chapter panel.

**Prompt example** — Floating electric violet and magenta (`#E040FB`) glass sculpture with liquid chrome, subtle refraction and fine grain, clean pale gray studio, sharp editorial lighting, no text or watermark.

## Final checks
Keep the geometry sharp. Avoid thick accent bars, rounded panels, colored shadows, gradients, unrelated colors and emoji. Keep body copy at least 20 px. Remove scripts, remote images and source names.
