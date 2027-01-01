import type { BuiltinPlaybookId, BuiltinPptStyleId } from '../types';
import { english } from './en';

// These descriptions belong to bundled resources. IDs, media, template source
// and the instructions used to generate the actual slides are kept separately.
type StyleCopy = {
  name: string;
  vibe: string;
  suitableFor: string;
  dnaSummary: string;
  typography: string;
  layout: string;
  imagery: string;
};

export const styles: Record<BuiltinPptStyleId, StyleCopy> = {
  'cobalt-white': {
    name: english['钴蓝极白 · 科技白皮书'],
    vibe: 'Bright cobalt, crisp white and deep midnight blue',
    suitableFor: 'White papers, cloud platforms, industrial software and executive briefings',
    dnaSummary: 'Set bold, two-tone headings on white. Use cobalt (#1B1AB4) for key figures and midnight blue (#040A68) or black (#05050A) for section breaks.',
    typography: 'Use a heavy sans serif at 64–72 px on covers and 42–46 px for slide titles. Keep the leading tight and use dark ink (#111114) for body headings.',
    layout: 'Group related ideas in pale periwinkle cards (#EAEBF9) with 20 px corners and no outline. Number items in cobalt circles. Use a solid cobalt strip for the takeaway.',
    imagery: 'Use dark panoramic images with blue light, luminous glass and restrained 3D geometry. Keep labels and headlines outside the image.',
  },
  'obsidian-editorial': {
    name: english['曜石黑 · 瑞士编辑极简'],
    vibe: 'High-contrast black and white with Swiss typography',
    suitableFor: 'AI research, strategy, business models, ROI and B2B product launches',
    dnaSummary: 'Contrast white space with solid black (#0A0A0A), warm gray cards (#F4F4F3) and fine outlines (#D4D4D2). Save color for the cover and section artwork.',
    typography: 'Set slide titles in a 44–46 px semibold sans serif with tight leading. Use contrasting weights and shades for short statements.',
    layout: 'On a 1920 × 1080 slide, allow 80 px on each side, 44 px above and 40 px below. Place the title 30 px below the header. Give the one- or two-line introduction 12 px of space.',
    imagery: 'Use a grainy, iridescent sphere in orange and ice blue on the cover or chapter divider. Keep charts, labels and content pages monochrome.',
  },
  'teal-paper': {
    name: english['青黛纸白 · 智研编辑'],
    vibe: 'Warm paper, serif titles and muted teal accents',
    suitableFor: 'Research reports, AI and IT strategy, consulting and data briefs',
    dnaSummary: 'Pair warm white paper (#FBFBF8) with deep teal (#20808D). Use dark teal (#13343B) for reversed section pages and warm gray (#F3F2EC) for summaries.',
    typography: 'Use 46 px semibold serif titles in teal with a line height of 1.22. Set the cover, secondary headings and key figures in near-black (#181A1B).',
    layout: 'Nest charts and data in cards with even, thin outlines (#DCDAD1). Keep headers, footers and geometric star marks subtle. Avoid heavy top or side borders.',
    imagery: 'Use dark, pixelated data landscapes with fine luminous ridges. Leave clear space for the research question and source notes.',
  },
  'ink-grid': {
    name: english['墨黑极简 · 瑞士网格'],
    vibe: 'Monochrome grids, sharp corners and hairline rules',
    suitableFor: 'Technical reports, enterprise platforms, industrial projects and strategy',
    dnaSummary: 'Alternate white pages and charcoal (#1E1F21). Align content to an asymmetric Swiss grid with a left-hand section column, thin dividers and pale gray data panels.',
    typography: 'Use medium-weight sans serif type. Set the cover at 68–76 px and slide titles at 42–46 px. Keep labels short and let large figures stand alone.',
    layout: 'Use square corners, flat fills and 1 px rules (#D0D2D5 on white, #46484C on dark). Reserve cool gray (#EAEBEB) for comparisons and figures. Skip shadows.',
    imagery: 'Use simple monochrome node diagrams or cool overhead photographs of industrial sites and architecture.',
  },
  'violet-pioneer': {
    name: english['电光紫 · 黑白先锋咨询'],
    vibe: 'Black and white with electric violet highlights',
    suitableFor: 'Technology trends, strategy, annual outlooks and AI proposals',
    dnaSummary: 'Build a sharp black-and-white grid. Use electric violet (#A100FF) and deep purple (#7500C0) for emphasis, with solid panels and fine structural rules.',
    typography: 'Use extra-bold sans serif type at 76–88 px for the cover and 60–68 px for chapter headings. Keep the leading tight and contrast high.',
    layout: 'Use 30/70 or 50/50 splits, square corners and 1 px grid lines. Align the violet corner detail with the full-width takeaway. Avoid decorative strips on individual cards.',
    imagery: 'Anchor cover and case-study visuals to the grid. Use a single subject and strong light against a dark field. Keep accent colors in the violet family.',
  },
  'vitality-green': {
    name: english['锐黑生机绿 · 科技趋势报告'],
    vibe: 'Bold black type and fresh green markers',
    suitableFor: 'Trend reports, technology outlooks, decision frameworks and launches',
    dnaSummary: 'Pair heavy black headings (#0D0E10) with italic serif labels on white or cool gray (#F4F5F6). Mark the left guide with a solid green dot (#76BC21).',
    typography: 'Use a heavy, tightly spaced sans serif at 74–82 px for covers and 38–42 px for slide headings. Use serif italics for captions and subtitles.',
    layout: 'Combine thin 1.5 px vertical guides with bold 5 px horizontal rules. Use pale blue, gray or teal headers for chart panels, and even borders around cards.',
    imagery: 'Use sculptural cutouts on dividers. Keep screenshots legible and reserve green for markers and selected details.',
  },
  'soft-glow-editorial': {
    name: english['柔光编辑 · 年度趋势洞察'],
    vibe: 'Soft geometric light and a restrained chart palette',
    suitableFor: 'Annual reports, strategy briefs, consulting and enterprise proposals',
    dnaSummary: 'Layer white panels over a warm linen background (#F6F3EE). Use a fine outline, generous curves and a quiet four-color palette reserved for charts.',
    typography: 'Use charcoal (#282A27) for text. Set the cover at 64 px bold and slide titles at 40 px bold. Give section labels wide tracking and use a serif footer.',
    layout: 'Use rounded white containers with an even 1 px outline. Leave labels unboxed, use two-digit page numbers and avoid heavy accent lines along card edges.',
    imagery: 'Use soft radial light and restrained geometric patterns on transition slides. Keep the center free for the title and leave chart backgrounds clear.',
  },
  'cobalt-risograph': {
    name: english['电光蓝 · 暖米纸编辑网格'],
    vibe: 'Magazine serifs, blue ink and warm paper',
    suitableFor: 'Trend reports, product strategy, data analysis and AI transformation',
    dnaSummary: 'Build on electric blue (#0E3BFA), deep ink (#141210) and warm paper (#EFEAE2). Use a fine grid, bold outlines, capsule labels and high-contrast serif titles.',
    typography: 'Use bold serif headings at 76–88 px for the cover and 44–50 px for slide titles. Keep captions compact and aligned to the grid.',
    layout: 'Use a 36 px grid and 72 px side margins on a 1920 × 1080 slide. Let 1.5 px horizontal rules span the canvas while the text stays inside the margins.',
    imagery: 'Use a screen-print texture with orange, lime, lavender or mint accents. Keep photographs, chart marks and labels visibly distinct.',
  },
};

// Short labels fit layout pickers. Additional detail is shown on selection.
export const layouts: Record<BuiltinPptStyleId, Record<string, [name: string, usage: string, capacity: string]>> = {
  'cobalt-white': {
    'cover': ['Cobalt cover', 'Topic and presenter', 'Two title lines, subtitle and wide image'],
    'toc': ['Agenda', 'Preview the sections', 'Introduction, image and 4 sections'],
    'chapter': ['Blue divider', 'Start a new section', 'Section number, title and 3 points'],
    'numbered-rows': ['Numbered insights', 'Highlight three findings', '3 numbered rows'],
    'split-visual': ['Visual explainer', 'Explain with an image', '2 text blocks, takeaway and image'],
    'cards-3': ['Value cards', 'Show three benefits', '3 cards with 2 points each'],
    'process-4': ['Four-step process', 'Link steps in order', '4 linked steps'],
    'grid-2x2': ['Four quadrants', 'Compare four roles', '4 equal cards'],
    'compare-2': ['Two options', 'Weigh two approaches', '2 panels with 4 points each'],
    'layered-arch': ['Architecture', 'Show the system layers', '3 layers with 3–4 modules each'],
    'kpi-metrics': ['Key metrics', 'Put results in context', '3 large metrics and supporting analysis'],
    'dark-summary': ['Action summary', 'Set the next step', '3 insights and a call to action'],
    'closing': ['Dark closing', 'Thanks and contact details', 'Brief profile, 2 contact columns and image'],
  },
  'obsidian-editorial': {
    'cover': ['Editorial cover', 'Title, author and date', 'Title, subtitle and byline'],
    'toc': ['Numbered agenda', 'Outline the report', 'Introduction and 4–5 sections'],
    'chapter': ['Statement divider', 'Open with a bold claim', 'Number, title and two-tone statement'],
    'value-map': ['Value map', 'Show business value', 'Grouped labels and a central matrix'],
    'grouped-cards': ['Capability groups', 'Group related capabilities', 'Two groups of cards'],
    'workflow-arch': ['System workflow', 'Show two-way data flow', '2 paths and 3 interaction stages'],
    'kpi-drivers': ['ROI drivers', 'Explain the return', '1 main metric, 3 supporting figures and a chart'],
    'cards-3': ['Insight cards', 'Compare three findings', '3 numbered cards'],
    'comparison-2': ['Before and after', 'Show what changes', '4 aligned points per side'],
    'editorial-table': ['Summary table', 'Sum up results', 'Intro or metrics and 5 data rows'],
    'feature-spotlight': ['Product spotlight', 'Highlight product features', 'Large screenshot and 2 cards'],
    'closing': ['Closing statement', 'End with a key takeaway', 'Statement and 3 next steps or contacts'],
  },
  'teal-paper': {
    'cover': ['Research cover', 'Introduce a study', 'Title, subtitle, publication details and image'],
    'toc': ['Research agenda', 'Preview key questions', 'Summary and 4 sections'],
    'chapter': ['Teal divider', 'Pose a research question', 'Number, title, introduction and 3 topics'],
    'exec-summary': ['Executive summary', 'Lead with key findings', 'Summary, 2 sample metrics and 4 findings'],
    'funnel-flow': ['Conversion funnel', 'Track volume by stage', '4 stages with figures'],
    'dual-charts': ['Paired charts', 'Compare two datasets', '2 charts with separate takeaways'],
    'ranking-bars': ['Ranked bars', 'Rank by one metric', '3 key figures and 7 horizontal bars'],
    'kpi-cards-3': ['Metric cards', 'Explain three numbers', '3 cards with commentary'],
    'cards-2x2': ['Action matrix', 'Propose four actions', '4 cards with tags'],
    'comparison-split': ['Value comparison', 'Reveal hidden benefits', '3 items per side and 3 metrics'],
    'data-table': ['Research table', 'Cite supporting evidence', '5 columns, 5 rows and 2 footnotes'],
    'closing': ['Findings and thanks', 'Conclusions and credits', '3 claims and an organization profile'],
  },
  'ink-grid': {
    'cover': ['Grid cover', 'Title over a wide photo', 'Title, subtitle, 2 metadata columns and image'],
    'toc': ['Dark agenda', 'Topics and subtopics', '5–6 sections'],
    'chapter': ['Minimal divider', 'Start the next section', 'Number, title and subtitle'],
    'network-capabilities': ['Capability network', 'Map related capabilities', 'Node diagram and 4 capabilities'],
    'dark-light-contrast': ['Contrast and quote', 'Pair evidence with a quote', '3 points and 1 quote'],
    'split-editorial-photo': ['Photo case study', 'Problem, solution, impact', 'Full-height photo and case summary'],
    'cards-3': ['Three columns', 'Group related points', '3 columns with 3 points each'],
    'grid-2x2': ['Gray quadrants', 'Compare four dimensions', '4 numbered panels'],
    'process-4': ['End-to-end flow', 'Explain the full sequence', '4 linked steps'],
    'layered-arch': ['System layers', 'Platform and governance', '3 layers with 3–4 modules each'],
    'kpi-metrics': ['Results dashboard', 'Explain the results', '4 metrics and 3 highlights'],
    'data-matrix': ['Comparison table', 'Show the preferred option', '4 columns, 5 rows and a summary'],
    'closing': ['Brand closing', 'Sign off with your brand', 'Logo, thanks and subtitle'],
  },
  'violet-pioneer': {
    'cover': ['Violet cover', 'Lead with a bold visual', 'Title, subtitle, date and image'],
    'toc': ['Grid agenda', 'Outline four questions', '4 sections with summaries'],
    'chapter': ['Split divider', 'Start a new chapter', 'Number, title, intro and image'],
    'editorial-three-col': ['Editorial columns', 'Group separate insights', '3 columns'],
    'split-data-bars': ['Stacked bars', 'Show parts of a whole', '3 insights and 5 stacked bars'],
    'dark-ruler-timeline': ['Timeline', 'Track past and future plans', '3 past and 3 future milestones'],
    'kpi-metrics-quad': ['Metric trends', 'Explain trends in results', '4 metrics and 2 commentaries'],
    'grid-2x2-pillars': ['Strategic pillars', 'Outline the strategy', '4 cards in a two-by-two grid'],
    'layered-architecture': ['Platform layers', 'Modules and governance', '4 layers with 4 modules each'],
    'comparison-table': ['Comparison matrix', 'Compare two models', '2 panels and a 5-row table'],
    'split-visual-case': ['Case and results', 'Show measurable impact', 'Image, 3 changes and 3 metrics'],
    'process-flow': ['Implementation', 'Show delivery steps', '4 linked phases'],
    'closing': ['Black closing', 'Brand and contact details', 'Title, subtitle and 3 contacts'],
  },
  'vitality-green': {
    'cover': ['Report cover', 'Title and publisher', 'Title, italic subtitle and brand'],
    'toc': ['Vertical agenda', 'Guide the reader', '5–6 numbered sections'],
    'chapter': ['Sculptural divider', 'Open with a cutout image', 'Number, title, intro and image'],
    'exec-summary': ['Executive summary', 'Brief decision makers', 'Introduction and 4 insights'],
    'decision-framework': ['Decision framework', 'Explain when to use each', '3 columns with 4 criteria each'],
    'kpi-metrics': ['Metrics dashboard', 'Explain what drove results', '4 metrics and 2 analysis panels'],
    'process-flow': ['Value chain', 'Link tasks to deliverables', '4 stages with 3 actions each'],
    'layered-arch': ['Platform architecture', 'Map platform layers', '4 layers of 4 capabilities'],
    'dual-comparison': ['Model comparison', 'Compare point by point', '4 aligned criteria per side'],
    'data-matrix': ['Evaluation matrix', 'Score each option', '5 columns, 5 rows and source notes'],
    'visual-showcase': ['Product view', 'Annotate a screenshot', 'Image, caption, summary and 3 points'],
    'roadmap': ['Implementation plan', 'Set dates and deliverables', '3 milestones with task cards'],
    'closing': ['Ruled closing', 'Thanks and contact details', 'Brand and 3 contact columns'],
  },
  'soft-glow-editorial': {
    'cover': ['Halo cover', 'Center the title', 'Title, subtitle and 4 tags'],
    'toc': ['Fine-line agenda', 'Preview the structure', 'Intro and 4 sections'],
    'chapter': ['Halo divider', 'Open with a soft glow', 'Number, title, intro and 3 topics'],
    'layout-04': ['Share chart', 'Show each contribution', 'Four-color area chart'],
    'layout-05': ['Strategy quadrants', 'Map ideas on two axes', '4 quadrants'],
    'layout-06': ['Core capabilities', 'Pair related strengths', '3 columns'],
    'layout-07': ['Metrics dashboard', 'Highlight key figures', 'Dashboard and short labels'],
    'layout-08': ['Process chain', 'Explain a workflow', '4 linked steps'],
    'layout-09': ['Side-by-side review', 'Weigh two options', '2 columns'],
    'layout-10': ['Platform layers', 'Show platform structure', '4 layers'],
    'layout-11': ['Editorial feature', 'Illustrate an idea', 'Image and brief analysis'],
    'layout-12': ['Metrics matrix', 'Compare group metrics', 'Comparison table'],
    'closing': ['Halo closing', 'Invite follow-up', 'Title, closing line and 3 contacts'],
  },
  'cobalt-risograph': {
    'cover': ['Blue ink cover', 'Introduce the report', 'Title and supporting text'],
    'toc': ['Dark grid agenda', 'Show the main sections', '2 columns'],
    'chapter': ['Chapter divider', 'Change topics', 'Number and chapter title'],
    'editorial-intro': ['Introduction', 'Open with a viewpoint', 'Short editorial text'],
    'bar-trend-chart': ['Bar trends', 'Show change over time', 'Bar chart and takeaway'],
    'grid-bar-compare': ['Bar comparison', 'Compare categories', 'Grid of bar charts'],
    'role-matrix': ['Role matrix', 'Assign responsibilities', 'Roles and tasks'],
    'three-col-cards': ['Three cards', 'Share three findings', '3 equal columns'],
    'kpi-quad-grid': ['Key figures', 'Show key metrics', '4 metrics'],
    'process-flow': ['Process flow', 'Link workflow steps', 'Sequential steps'],
    'visual-split': ['Visual split', 'Text beside a visual', 'Text and feature image'],
    'closing': ['Closing page', 'End with a final thought', 'Title and contact details'],
  },
};

type PlaybookCopy = {
  name: string;
  summary: string;
  defaultChapterFallback: string;
  playbookMd: string;
};

export const playbooks: Record<BuiltinPlaybookId, PlaybookCopy> = {
  'solution-pitch': {
    name: 'Solution pitch',
    summary: 'Answer buyer and reviewer questions about the solution, its limits, costs and expected returns.',
    defaultChapterFallback: 'Proposed solution',
    playbookMd: `## Solution pitch

1. **Follow the audience’s questions**
   - Organize sections around why a change is needed, how the proposal works, what it costs and how risks are managed.
   - Explain how the solution fits the current workflow. For AI or sensitive data, describe human review, access controls and audit trails early.
2. **Give each part a job**
   - Use a direct, specific claim for the title. Name who does what.
   - For a problem, show the current process, bottleneck and cost. For a solution, follow the input, action and result. Compare options on the same criteria.
   - Use a short closing line for the decision or next question. Avoid repeating the headline.
3. **Choose the clearest evidence**
   - Use argument cards, layered architecture diagrams, comparisons and sourced figures. Keep detailed reasoning and qualifications in the speaker notes.`,
  },
  'product-showcase': {
    name: 'Product showcase',
    summary: 'Launch a product with real screenshots, feature highlights and short demonstrations.',
    defaultChapterFallback: 'Highlights',
    playbookMd: `## Product showcase

1. **Start with a real task**
   - Open with a problem the audience recognizes. Introduce the product in one line, show its strongest features, then demonstrate a complete workflow.
   - Add compliance boundaries only when the source material calls for them.
2. **Make room for the product**
   - Omit the bottom takeaway by default. Use a short headline about what the user can do or experience.
   - Keep each feature description to one or two lines. Let the demonstration explain the details.
3. **Show real evidence**
   - Alternate one large screenshot or video with a grid of related features. Use a sequence for a workflow and a comparison or chart for measured improvements.
   - Prioritize the screenshots and videos supplied by the user. Preserve product details and interface labels.`,
  },
  'user-manual': {
    name: 'User guide',
    summary: 'Teach a task step by step with annotated screenshots, menu paths, shortcuts and troubleshooting.',
    defaultChapterFallback: 'Steps',
    playbookMd: `## User guide

1. **Follow the user’s path**
   - Start with roles, prerequisites and a quick tour. Organize the rest by task, then cover common errors.
   - Use exact control names from the documentation or screenshot. Never invent a button, path or shortcut.
2. **Show the action**
   - Use compact slides with a clear task or step as the title. Number actions in execution order and state the expected result.
   - Put warnings next to the step they affect. Save teaching cues and reminders for speaker notes.
3. **Choose a useful layout**
   - Use a checklist for prerequisites, a walkthrough for actions and a question-and-answer layout for troubleshooting.
4. **Annotate real screenshots**
   - Inspect the uploaded media first. Focus each slide on related controls from one screenshot. Use identified regions when available or inspect the full image.
   - Quote the visible labels in click order. Leave room for automatic numbering, cropping and magnification so the user can still see the surrounding interface.`,
  },
  'business-plan': {
    name: 'Business plan',
    summary: 'Explain the market, product, business model, traction, team and funding needs to investors.',
    defaultChapterFallback: 'Business model',
    playbookMd: `## Business plan

1. **Follow the investment decision**
   - State the opportunity, the problem and why now. Show the product, market size, revenue model, traction, competitive advantage, team and funding plan where evidence is available.
   - Use verified revenue, retention, valuation and team credentials. Clearly label estimates and assumptions.
2. **Make the economics visible**
   - Lead with a short claim an investor can check. Estimate the addressable market from the number of customers and annual spend. Show acquisition cost, lifetime value and margins when known.
   - Give product images, team profiles and traction figures room to breathe. Use a takeaway only when it explains the numbers.
3. **Use evidence**
   - Choose growth curves, market segments, comparison tables and a real product view. Show how funding supports the next milestones.`,
  },
  'work-review': {
    name: 'Performance review',
    summary: 'Compare goals with results, explain gaps and request decisions for the next period.',
    defaultChapterFallback: 'Results',
    playbookMd: `## Performance review

1. **Start with targets and actuals**
   - Put objectives and results on one page. Cover achievements, shortfalls, lessons, milestones and resources needed next.
   - Focus on the team’s actual work. Use the reporting period, targets and figures provided.
2. **Explain what drove the result**
   - Lead with a measurable finding. For wins, connect actions to their effect. For misses, quantify the gap, identify the cause and assign a corrective action.
   - End each content slide with an implication, decision or next step.
3. **Make comparisons easy**
   - Use target-versus-actual bars, waterfall charts, progress tables and timelines. Keep supporting detail and likely follow-up questions in speaker notes.`,
  },
  'industry-research': {
    name: 'Industry research',
    summary: 'Build a standalone report with clear findings, sourced data, competitive analysis and recommendations.',
    defaultChapterFallback: 'Key findings',
    playbookMd: `## Industry research

1. **Lead with the findings**
   - Start with an executive summary. Define the scope and method, then cover market size, trends, competitors, drivers and strategic options.
   - Assume readers have no presenter. Include the source, period, units, sample and definitions needed to interpret the figures. Flag assumptions and data gaps.
2. **Support each claim**
   - Put the finding in the title. Group distinct lines of evidence under clear headings and cover the full question.
   - Use a closing line to explain the implication or recommended action.
3. **Choose readable evidence**
   - Use charts for growth, share and changes over time. Use a matrix for competitors or an architecture diagram for the value chain.
   - In longer reports, vary dense analysis with explanatory visuals. Put full methods, interview excerpts and differences between data sources in the notes.`,
  },
  'keynote-speech': {
    name: 'Keynote',
    summary: 'Tell a story on the big screen. Use one idea per slide and keep the detail in the speaker notes.',
    defaultChapterFallback: 'Main idea',
    playbookMd: `## Keynote

1. **Build a story**
   - Open with a surprising fact or a true story. Reveal the tension, introduce a new perspective, show what changes and close with a memorable invitation to act.
   - Omit formal proposal sections and a Q&A block unless the event calls for them.
2. **One idea per slide**
   - Use one brief statement, a striking figure or a single visual. Omit the takeaway bar. Leave roughly 85% of the story, including transitions and pauses, in the script.
   - On chapter breaks use only a number or label and one short turning point.
3. **Design for the back row**
   - Use large type, open space, a full-screen image or a real product view. Keep charts simple enough to grasp in a glance.`,
  },
  'tech-review': {
    name: 'Technical review',
    summary: 'Compare designs, performance and rollout risks, or trace an incident from impact to prevention.',
    defaultChapterFallback: 'Technical design',
    playbookMd: `## Technical review

1. **Choose the review format**
   - For a design review, state the problem, goals and non-goals. Compare options, explain the architecture and validate capacity. Finish with rollout and rollback plans.
   - For a blameless incident review, cover impact, timeline, root cause, recovery and preventive actions. Distinguish observations from hypotheses.
2. **State the trade-offs**
   - Lead with a technical finding or decision. List constraints, failure modes, fallback conditions and rollback thresholds. Compare alternatives on the same dimensions.
   - Use a takeaway for a decision, bottleneck or root cause. Give diagrams and screenshots more room when needed.
3. **Show engineering evidence**
   - Use dependency diagrams, architecture layers, comparison tables, load-test charts and timelines. Favor real dashboards, flame graphs and terminal screenshots when provided. Never invent measurements.`,
  },
};
