/**
 * Self-evolving Playbook extraction (`extract_deck_playbook`), validation, and atomic
 * custom Playbook persistence (`save_deck_playbook` / delete / rename).
 *
 * Analyzes reference PDFs, HTML / Claude Design decks, `.pptx` files, brief documents,
 * or an existing Studio project's slides to extract objective narrative & structural telemetry
 * so the Agent can synthesize reusable custom Playbooks without touching main-process code.
 */

import { tr } from '../i18n';
import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import * as path from 'path';
import { extractSlidePlainText } from '../ppt-styles';
import { commitStagedDirectories, type StagedDirectory } from '../staged-directories';
import type {
  DeckDeliveryMode,
  DeckPlaybookId,
  PptStyleId,
  SlideArchetype,
  SlideChromeMode,
  StudioProject,
} from '../types';
import type { PlaybookCopyPolicy } from './policies';
import {
  customPlaybooksRoot,
  DeckPlaybookManifest,
  getDeckPlaybook,
  invalidatePlaybookCache,
  isBuiltinPlaybookId,
  isSafePlaybookId,
  listDeckPlaybooks,
  LoadedDeckPlaybook,
  normalizeDeliveryMode,
  normalizeSlideArchetype,
  normalizeSlideChromeMode,
  resolveCustomPlaybookDir,
  resolveValidPlaybookId,
  sanitizePlaybookMarkdown,
  slugifyPlaybookId,
} from './registry';

export interface PlaybookSampleSlideInput {
  page: number;
  title: string;
  bodyText: string;
  notesText?: string;
  hasConclusionBar?: boolean;
  hasMedia?: boolean;
  sourceId?: string;
  sourceName?: string;
}

export interface PlaybookRepresentativePage {
  page: number;
  role: 'cover' | 'toc-or-chapter' | 'body' | 'closing';
  title: string;
  charCount: number;
  snippet: string;
  notesSnippet?: string;
  sourceId?: string;
  sourceName?: string;
}

export interface PlaybookExtractionAnalysis {
  sourceSummary: {
    origin: 'design-sources' | 'brief-files' | 'project-slides';
    sourceNames: string[];
    sourceIds: string[];
    totalPages: number;
  };
  titleStats: {
    avgChars: number;
    minChars: number;
    maxChars: number;
    recommendedMaxChars: number;
    imperativeRatio: number;
    judgmentRatio: number;
    shortPhraseRatio: number;
    sampleTitles: string[];
  };
  densityStats: {
    avgCharsPerSlide: number;
    maxCharsPerSlide: number;
    hasSpeakerNotes: boolean;
    notesCoverageRatio: number;
    avgNotesChars: number;
  };
  structureStats: {
    conclusionBarRatio: number;
    numberedStepSlideRatio: number;
    breadcrumbOrKeycapSlideRatio: number;
    tableOrMetricSlideRatio: number;
    mediaHeavySlideRatio: number;
  };
  inferredDefaults: {
    defaultDeliveryMode: DeckDeliveryMode;
    defaultChromeMode: SlideChromeMode;
    recommendedArchetypes: SlideArchetype[];
    copyPolicy: PlaybookCopyPolicy;
  };
  representativePages: PlaybookRepresentativePage[];
  suggestedPlaybookId: string;
  authoringChecklist: string[];
}

export interface SaveCustomPlaybookInput {
  id?: string;
  name: string;
  summary: string;
  defaultDeliveryMode?: DeckDeliveryMode;
  defaultChromeMode?: SlideChromeMode;
  defaultProjectTitleFallback?: string;
  defaultChapterFallback?: string;
  recommendedArchetypes?: SlideArchetype[];
  copyPolicy?: Partial<PlaybookCopyPolicy>;
  triggerKeywords?: string[];
  pairedStyleId?: PptStyleId;
  playbookMd: string;
  /** When false, fails on existing custom ID instead of updating in place. Default true. */
  overwrite?: boolean;
}

const IMPERATIVE_TITLE_RE =
  /^(?:步骤\s*\d+|第\s*[一二三四五六七八九十\d]+\s*步|Step\s*\d+|点击|选择|打开|进入|配置|填写|导入|导出|安装|启动|执行|排查|检查|核对|登录|创建|新建|绑定|验证)/i;
const JUDGMENT_TITLE_RE =
  /(?:提升|降低|缩短|减少|实现|打通|收敛|压降|翻倍|突破|卡住|导致|支撑|保障|替代|节省|增长|\d+(?:\.\d+)?\s*[%％倍天小时秒万亿])/;
const CONCLUSION_CUE_RE = /(?:核心结论|结论[：:]|小结[：:]|总结[：:]|Takeaway[：:])/i;
const STEP_BODY_RE = /(?:(?:^|\s)[1-6][.、)]\s*\S|步骤\s*[1-6]|①|②|③|点击【|选择【)/;
const BREADCRUMB_OR_KEY_RE = /(?:▸|→|->|\b(?:Cmd|Ctrl|Alt|Shift|Enter|Esc|Tab)\b|⌘|⌥|⇧)/i;
const METRIC_OR_TABLE_RE = /(?:\|.*\|.*\||\d+(?:\.\d+)?\s*[%％万亿元倍ms秒天]|同比|环比|ROI|KPI)/i;
const TOC_OR_CHAPTER_RE = /^(?:目录|CONTENTS|AGENDA|章节|PART\s*\d+|0[1-9]\s+\S{2,12}$|第[一二三四五六七八九十]+部分)/i;

function roundRatio(num: number, den: number): number {
  if (den <= 0) return 0;
  return Number((num / den).toFixed(2));
}

function extractBodyAndNotesFromChunk(rawChunk: string): {
  bodyChunk: string;
  notesText?: string;
} {
  // Split both `Speaker Notes: / 演讲者备注：` inline markers AND `### 原演讲者备注` markdown subheadings
  const notesSplitRe = /\n(?:###+\s*(?:原)?(?:演讲者备注|讲稿备注|备注)\s*\n|(?:Speaker Notes|演讲者备注|备注)[：:]\s*)/i;
  const match = notesSplitRe.exec(rawChunk);
  const rawBody = match ? rawChunk.slice(0, match.index) : rawChunk;
  const rawNotes = match ? rawChunk.slice(match.index + match[0].length).trim() : '';
  const cleanedBody = rawBody
    .replace(/(?:^|\n)###+\s*页面正文\s*(?=\n|$)/gi, '\n')
    .replace(/(?:^|\n)>\s*本页包含原图[：:][^\n]*(?=\n|$)/gi, '\n')
    .trim();
  return {
    bodyChunk: cleanedBody,
    ...(rawNotes ? { notesText: rawNotes } : {}),
  };
}

function splitBriefTextIntoPages(fileName: string, rawText: string): PlaybookSampleSlideInput[] {
  const text = (rawText || '').replace(/\r\n?/g, '\n').trim();
  if (!text) return [];

  // 1. Explicit slide/page markers emitted by brief-reader or PPTX brief ingestion
  // (`--- Slide 1 ---`, `=== 第 1 页 ===`, `## Slide 1`, `## P01 标题`)
  const pageMarkerRe =
    /(?:^|\n)(?:---\s*(?:Slide|Page|第)\s*\d+[^-\n]*---|===\s*第\s*\d+\s*页\s*===|##+\s*(?:(?:Slide|Page|第)\s*\d+|P\d{1,3}\b)([^\n]*))/gi;
  const markerHits = [...text.matchAll(pageMarkerRe)];
  if (markerHits.length >= 2) {
    const pages: PlaybookSampleSlideInput[] = [];
    for (let i = 0; i < markerHits.length; i += 1) {
      const headerInlineTitle = (markerHits[i][1] || '')
        .replace(/^[：:\s|-]+/, '')
        .replace(/（原隐藏页）$/, '')
        .trim();
      const start = markerHits[i].index! + markerHits[i][0].length;
      const end = i + 1 < markerHits.length ? markerHits[i + 1].index! : text.length;
      const chunk = text.slice(start, end).trim();
      if (!chunk && !headerInlineTitle) continue;
      const { bodyChunk, notesText } = extractBodyAndNotesFromChunk(chunk);
      const lines = bodyChunk
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const title = (headerInlineTitle || lines[0] || tr('第 {0} 页', i + 1)).replace(/^#+\s*/, '').slice(0, 48);
      const body = headerInlineTitle ? lines.join('\n') : lines.slice(1).join('\n') || lines[0] || '';
      pages.push({
        page: pages.length + 1,
        title,
        bodyText: body,
        ...(notesText ? { notesText } : {}),
        hasConclusionBar: CONCLUSION_CUE_RE.test(`${title}\n${bodyChunk}`),
        hasMedia: />\s*本页包含原图[：:]/i.test(chunk),
        sourceName: fileName,
      });
    }
    if (pages.length > 0) return pages;
  }

  // 2. Markdown H1/H2 sections
  const sections = text.split(/\n(?=##?\s+\S)/).map((s) => s.trim()).filter(Boolean);
  if (sections.length >= 3) {
    return sections.slice(0, 40).map((sec, idx) => {
      const { bodyChunk, notesText } = extractBodyAndNotesFromChunk(sec);
      const lines = bodyChunk.split('\n').map((l) => l.trim()).filter(Boolean);
      const title = (lines[0] || tr('第 {0} 节', idx + 1)).replace(/^#+\s*/, '').slice(0, 48);
      return {
        page: idx + 1,
        title,
        bodyText: lines.slice(1).join('\n'),
        ...(notesText ? { notesText } : {}),
        hasConclusionBar: CONCLUSION_CUE_RE.test(bodyChunk),
        sourceName: fileName,
      };
    });
  }

  // 3. Fallback paragraph chunks
  const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  return paras.slice(0, 24).map((p, idx) => {
    const lines = p.split('\n').map((l) => l.trim()).filter(Boolean);
    return {
      page: idx + 1,
      title: (lines[0] || tr('片段 {0}', idx + 1)).slice(0, 42),
      bodyText: lines.slice(1).join('\n') || lines[0] || '',
      sourceName: fileName,
    };
  });
}

function collectSampleSlidesFromProject(
  project: StudioProject,
  opts?: { sourceId?: string; briefFileName?: string },
): {
  origin: 'design-sources' | 'brief-files' | 'project-slides';
  sourceNames: string[];
  sourceIds: string[];
  slides: PlaybookSampleSlideInput[];
} {
  // 1. Design sources (PDF / HTML / PPTX) — primary path in Template Workshop & reference deck ingestion
  const allDesignSources = project.designSources ?? [];
  const targetSources = opts?.sourceId
    ? allDesignSources.filter((s) => s.id === opts.sourceId)
    : allDesignSources;

  if (targetSources.length > 0 && !opts?.briefFileName) {
    const slides: PlaybookSampleSlideInput[] = [];
    for (const src of targetSources) {
      for (const p of src.pagesSummary ?? []) {
        slides.push({
          page: p.page,
          title: (p.title || '').trim(),
          bodyText: (p.snippet || '').trim(),
          ...(p.notesSnippet ? { notesText: p.notesSnippet.trim() } : {}),
          hasConclusionBar: CONCLUSION_CUE_RE.test(`${p.title} ${p.snippet}`),
          hasMedia: Boolean(src.extractedAssets && src.extractedAssets.length > 0),
          sourceId: src.id,
          sourceName: src.name,
        });
      }
    }
    if (slides.length > 0) {
      return {
        origin: 'design-sources',
        sourceNames: targetSources.map((s) => s.name),
        sourceIds: targetSources.map((s) => s.id),
        slides,
      };
    }
  }

  // 2. Attached brief files (PDF / PPTX / DOCX / MD / HTML parsed into `project.brief.files`)
  const briefFiles = project.brief?.files ?? [];
  const matchedBriefFiles = opts?.briefFileName
    ? briefFiles.filter(
        (f) =>
          f.name === opts.briefFileName ||
          f.name.toLowerCase().includes(opts.briefFileName!.trim().toLowerCase()),
      )
    : briefFiles;

  if (matchedBriefFiles.length > 0 && (opts?.briefFileName || project.slides.length === 0)) {
    const slides: PlaybookSampleSlideInput[] = [];
    for (const bf of matchedBriefFiles) {
      slides.push(...splitBriefTextIntoPages(bf.name, bf.text));
    }
    if (slides.length > 0) {
      return {
        origin: 'brief-files',
        sourceNames: matchedBriefFiles.map((f) => f.name),
        sourceIds: [],
        slides,
      };
    }
  }

  // 3. Current project's slides / outline (distilling an already-crafted deck into a reusable Playbook)
  if (project.slides.length > 0) {
    const slides: PlaybookSampleSlideInput[] = project.slides
      .filter((s) => !s.skip)
      .map((s, idx) => {
        const plain = s.sectionHtml ? extractSlidePlainText(s.sectionHtml) : { title: s.title, text: '' };
        const hasConclusion =
          Boolean((s.conclusion || '').trim()) &&
          (!s.sectionHtml || /data-studio-role=["']conclusion-bar["']/i.test(s.sectionHtml));
        const hasMedia = /<image-slot\b|<img\b/i.test(s.sectionHtml || '');
        const notes = s.cards?.verbatim?.script || '';
        return {
          page: idx + 1,
          title: (s.title || plain.title || '').trim(),
          bodyText: (plain.text || s.conclusion || '').trim(),
          ...(notes.trim() ? { notesText: notes.trim() } : {}),
          hasConclusionBar: hasConclusion,
          hasMedia,
          sourceName: project.title,
        };
      });
    return {
      origin: 'project-slides',
      sourceNames: [project.title],
      sourceIds: [],
      slides,
    };
  }

  // 4. Fallback to any remaining brief files even when project has 0 slides
  if (briefFiles.length > 0) {
    const slides: PlaybookSampleSlideInput[] = [];
    for (const bf of briefFiles) {
      slides.push(...splitBriefTextIntoPages(bf.name, bf.text));
    }
    if (slides.length > 0) {
      return {
        origin: 'brief-files',
        sourceNames: briefFiles.map((f) => f.name),
        sourceIds: [],
        slides,
      };
    }
  }

  throw new Error(
    tr('当前工作区没有可供提取体裁的样稿数据源：请先导入 PDF / HTML / PPTX 样稿文档，或在已有幻灯片项目中提取。'),
  );
}

function selectRepresentativePages(slides: PlaybookSampleSlideInput[]): PlaybookRepresentativePage[] {
  if (slides.length === 0) return [];
  const chosen = new Map<number, PlaybookRepresentativePage>();

  const toRep = (
    s: PlaybookSampleSlideInput,
    idx: number,
    role: PlaybookRepresentativePage['role'],
  ): PlaybookRepresentativePage => ({
    page: s.page,
    role,
    title: s.title.slice(0, 48),
    charCount: (s.title + s.bodyText).replace(/\s+/g, '').length,
    snippet: s.bodyText.replace(/\s+/g, ' ').slice(0, 220),
    ...(s.notesText ? { notesSnippet: s.notesText.replace(/\s+/g, ' ').slice(0, 160) } : {}),
    ...(s.sourceId ? { sourceId: s.sourceId } : {}),
    ...(s.sourceName ? { sourceName: s.sourceName } : {}),
  });

  // Always pick first page (cover)
  chosen.set(0, toRep(slides[0], 0, 'cover'));

  // Pick TOC or first chapter divider if present in pages 2..5
  const tocIdx = slides.findIndex(
    (s, idx) => idx > 0 && idx <= 5 && TOC_OR_CHAPTER_RE.test(`${s.title} ${s.bodyText.slice(0, 40)}`),
  );
  if (tocIdx > 0) {
    chosen.set(tocIdx, toRep(slides[tocIdx], tocIdx, 'toc-or-chapter'));
  }

  // Pick closing slide if total >= 4
  if (slides.length >= 4) {
    const lastIdx = slides.length - 1;
    chosen.set(lastIdx, toRep(slides[lastIdx], lastIdx, 'closing'));
  }

  // Pick up to 5 evenly-distributed & structurally diverse body slides
  const bodyIndices = slides
    .map((_, idx) => idx)
    .filter((idx) => !chosen.has(idx));

  const targetBodyCount = Math.min(5, bodyIndices.length);
  for (let k = 0; k < targetBodyCount; k += 1) {
    const pos = Math.min(
      bodyIndices.length - 1,
      Math.floor(((k + 0.5) * bodyIndices.length) / targetBodyCount),
    );
    const idx = bodyIndices[pos];
    if (!chosen.has(idx)) {
      chosen.set(idx, toRep(slides[idx], idx, 'body'));
    }
  }

  return [...chosen.entries()]
    .sort(([a], [b]) => a - b)
    .slice(0, 8)
    .map(([, rep]) => rep);
}

/**
 * Compute deterministic genre & structural telemetry across a reference deck's pages
 * so the Agent can synthesize a grounded, desensitized custom `DeckPlaybook`.
 */
export function analyzeReferenceForPlaybook(
  project: StudioProject,
  opts?: { sourceId?: string; briefFileName?: string },
): PlaybookExtractionAnalysis {
  const { origin, sourceNames, sourceIds, slides } = collectSampleSlidesFromProject(project, opts);
  const totalPages = slides.length;

  // Exclude cover & closing when measuring body title/density habits if deck has >= 4 pages
  const bodySlides = totalPages >= 4 ? slides.slice(1, -1) : slides;
  const titles = bodySlides
    .map((s) => s.title.replace(/^\d+\s*[.、｜|-]\s*/, '').trim())
    .filter((t) => t.length >= 2 && !TOC_OR_CHAPTER_RE.test(t));
  const effectiveTitles = titles.length > 0 ? titles : slides.map((s) => s.title.trim()).filter(Boolean);

  const titleLengths = effectiveTitles.map((t) => [...t.replace(/\s+/g, '')].length);
  const avgTitleChars =
    titleLengths.length > 0
      ? Math.round(titleLengths.reduce((a, b) => a + b, 0) / titleLengths.length)
      : 14;
  const minTitleChars = titleLengths.length > 0 ? Math.min(...titleLengths) : 8;
  const maxTitleChars = titleLengths.length > 0 ? Math.max(...titleLengths) : 18;
  // Use ~85th percentile + 2 buffer clamped to [10, 28]
  const sortedLengths = [...titleLengths].sort((a, b) => a - b);
  const p85 =
    sortedLengths.length > 0
      ? sortedLengths[Math.min(sortedLengths.length - 1, Math.floor(sortedLengths.length * 0.85))]
      : 16;
  const recommendedMaxChars = Math.max(10, Math.min(28, Math.max(avgTitleChars + 3, p85)));

  const imperativeCount = effectiveTitles.filter((t) => IMPERATIVE_TITLE_RE.test(t)).length;
  const judgmentCount = effectiveTitles.filter((t) => JUDGMENT_TITLE_RE.test(t)).length;
  const shortPhraseCount = effectiveTitles.filter((t) => [...t.replace(/\s+/g, '')].length <= 12).length;

  const slideCharCounts = bodySlides.map((s) => `${s.title}${s.bodyText}`.replace(/\s+/g, '').length);
  const avgCharsPerSlide =
    slideCharCounts.length > 0
      ? Math.round(slideCharCounts.reduce((a, b) => a + b, 0) / slideCharCounts.length)
      : 120;
  const maxCharsPerSlide = slideCharCounts.length > 0 ? Math.max(...slideCharCounts) : 200;

  const notesSlides = slides.filter((s) => Boolean(s.notesText && s.notesText.trim().length > 10));
  const avgNotesChars =
    notesSlides.length > 0
      ? Math.round(
          notesSlides.reduce((acc, s) => acc + s.notesText!.replace(/\s+/g, '').length, 0) / notesSlides.length,
        )
      : 0;

  const conclusionCount = bodySlides.filter(
    (s) => Boolean(s.hasConclusionBar) || CONCLUSION_CUE_RE.test(`${s.title}\n${s.bodyText}`),
  ).length;
  const stepSlideCount = bodySlides.filter(
    (s) => IMPERATIVE_TITLE_RE.test(s.title) || STEP_BODY_RE.test(s.bodyText),
  ).length;
  const breadcrumbCount = bodySlides.filter((s) => BREADCRUMB_OR_KEY_RE.test(`${s.title}\n${s.bodyText}`)).length;
  const metricTableCount = bodySlides.filter((s) => METRIC_OR_TABLE_RE.test(`${s.title}\n${s.bodyText}`)).length;
  const mediaCount = bodySlides.filter((s) => Boolean(s.hasMedia)).length;

  const conclusionBarRatio = roundRatio(conclusionCount, bodySlides.length);
  const numberedStepSlideRatio = roundRatio(stepSlideCount, bodySlides.length);
  const breadcrumbOrKeycapSlideRatio = roundRatio(breadcrumbCount, bodySlides.length);
  const tableOrMetricSlideRatio = roundRatio(metricTableCount, bodySlides.length);
  const mediaHeavySlideRatio = roundRatio(mediaCount, bodySlides.length);
  const imperativeRatio = roundRatio(imperativeCount, effectiveTitles.length);
  const judgmentRatio = roundRatio(judgmentCount, effectiveTitles.length);
  const shortPhraseRatio = roundRatio(shortPhraseCount, effectiveTitles.length);
  const notesCoverageRatio = roundRatio(notesSlides.length, totalPages);

  // Infer sensible defaults from measured structural signals
  const isStepHeavy = numberedStepSlideRatio >= 0.3 || imperativeRatio >= 0.25 || breadcrumbOrKeycapSlideRatio >= 0.2;
  const isVisualMinimal = avgCharsPerSlide <= 95 && shortPhraseRatio >= 0.45 && !isStepHeavy;
  const requireConclusion = conclusionBarRatio >= 0.45 && !isStepHeavy && !isVisualMinimal;

  const defaultChromeMode: SlideChromeMode = isStepHeavy
    ? 'compact'
    : requireConclusion
      ? 'standard'
      : 'no-conclusion';

  const defaultDeliveryMode: DeckDeliveryMode = isStepHeavy
    ? 'training'
    : avgCharsPerSlide >= 240 && notesCoverageRatio < 0.2
      ? 'handout'
      : 'live-talk';

  const archetypes = new Set<SlideArchetype>();
  if (isStepHeavy) {
    archetypes.add('ui-walkthrough');
    archetypes.add('prereq-checklist');
    archetypes.add('troubleshoot-faq');
  }
  if (isVisualMinimal) {
    archetypes.add('hero-feature');
    archetypes.add('bento-grid');
    archetypes.add('scenario-flow');
  }
  if (tableOrMetricSlideRatio >= 0.25) {
    archetypes.add('data-chart');
    archetypes.add('comparison');
  }
  if (judgmentRatio >= 0.25 || archetypes.size === 0) {
    archetypes.add('argument');
    archetypes.add('architecture');
  }

  const baseStem = (sourceNames[0] || project.title || 'custom-playbook').replace(/\.[^.]+$/, '');
  const suggestedPlaybookId = slugifyPlaybookId(baseStem);

  return {
    sourceSummary: {
      origin,
      sourceNames,
      sourceIds,
      totalPages,
    },
    titleStats: {
      avgChars: avgTitleChars,
      minChars: minTitleChars,
      maxChars: maxTitleChars,
      recommendedMaxChars,
      imperativeRatio,
      judgmentRatio,
      shortPhraseRatio,
      sampleTitles: effectiveTitles.slice(0, 10),
    },
    densityStats: {
      avgCharsPerSlide,
      maxCharsPerSlide,
      hasSpeakerNotes: notesSlides.length > 0,
      notesCoverageRatio,
      avgNotesChars,
    },
    structureStats: {
      conclusionBarRatio,
      numberedStepSlideRatio,
      breadcrumbOrKeycapSlideRatio,
      tableOrMetricSlideRatio,
      mediaHeavySlideRatio,
    },
    inferredDefaults: {
      defaultDeliveryMode,
      defaultChromeMode,
      recommendedArchetypes: [...archetypes].slice(0, 6),
      copyPolicy: {
        requireConclusion,
        allowActionStepList: isStepHeavy,
        allowBreadcrumbArrows: isStepHeavy || breadcrumbOrKeycapSlideRatio >= 0.15,
        titleMaxChars: recommendedMaxChars,
      },
    },
    representativePages: selectRepresentativePages(slides),
    suggestedPlaybookId,
    authoringChecklist: [
      '彻底脱敏：严禁将样稿中的真实企业/医院/客户名、人名、内部系统机密指标写入 playbook.md，必须提炼为通用体裁方法论。',
      '若当前存在 PDF/HTML 设计源（sourceIds 非空），可对 representativePages 中的 3～5 个代表页并行调用 inspect_design_source 查看真实排版与图文面积比后再定稿。',
      'playbook.md 需包含：适用场景与听众定调、标准章节推进骨架（4～6 章）、页标题句法与字数红线、单页原型与页框留白策略、台面文案密度禁忌、以及配套口播/提词卡指导角色。',
      '定稿后调用 save_deck_playbook 持久化落盘；若在模板制作工坊中同时制作视觉模板，保存后会自动与当前自定义模板配对绑定。',
    ],
  };
}

export function allocateUniquePlaybookId(preferredIdOrName: string): string {
  const clean = String(preferredIdOrName || '').trim().toLowerCase();
  if (isSafePlaybookId(clean) && !isBuiltinPlaybookId(clean) && !resolveValidPlaybookId(clean)) {
    return clean;
  }
  const base = slugifyPlaybookId(preferredIdOrName);
  if (isSafePlaybookId(base) && !isBuiltinPlaybookId(base) && !resolveValidPlaybookId(base)) {
    return base;
  }
  for (let i = 0; i < 12; i += 1) {
    const cand = slugifyPlaybookId(preferredIdOrName, randomUUID().slice(0, 6));
    if (isSafePlaybookId(cand) && !isBuiltinPlaybookId(cand) && !resolveValidPlaybookId(cand)) {
      return cand;
    }
  }
  return `custom-pb-${randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

// The caller can commit this alone or together with a visual template.
export async function stageCustomDeckPlaybook(
  input: SaveCustomPlaybookInput,
): Promise<StagedDirectory & { id: string }> {
  const cRoot = customPlaybooksRoot();
  if (!cRoot) {
    throw new Error(tr('自定义体裁包目录尚未初始化'));
  }

  const name = String(input.name || '').trim().slice(0, 48);
  const summary = String(input.summary || '').trim().slice(0, 240);
  if (!name) throw new Error(tr('体裁包名称（name）不能为空'));
  if (!summary) throw new Error(tr('体裁包一句话简介（summary）不能为空'));

  let targetId = String(input.id || '').trim().toLowerCase();
  if (targetId) {
    if (isBuiltinPlaybookId(targetId)) {
      throw new Error(tr('不可覆盖内置体裁包 ID "{0}"，请使用独立的自定义英文标识', targetId));
    }
    if (!isSafePlaybookId(targetId)) {
      targetId = slugifyPlaybookId(targetId);
    }
  } else {
    targetId = slugifyPlaybookId(name);
  }
  if (isBuiltinPlaybookId(targetId)) {
    targetId = allocateUniquePlaybookId(name);
  }

  const playbookMd = sanitizePlaybookMarkdown(input.playbookMd);
  if (playbookMd.length < 40) {
    throw new Error(tr('体裁规范正文（playbookMd）过短，请完整编写章节骨架、标题规范与单页原型指南（至少 40 字）'));
  }

  const existingDir = path.join(cRoot, targetId);
  const existsAlready = existsSync(path.join(existingDir, 'manifest.json'));
  if (existsAlready && input.overwrite === false) {
    targetId = allocateUniquePlaybookId(targetId);
  }

  let prevVersion = 0;
  let prevCreatedAt: string | undefined;
  if (existsSync(path.join(cRoot, targetId, 'manifest.json'))) {
    try {
      const oldRaw = JSON.parse(
        await readFile(path.join(cRoot, targetId, 'manifest.json'), 'utf8'),
      ) as Partial<DeckPlaybookManifest>;
      prevVersion = Number.isInteger(oldRaw.version) && Number(oldRaw.version) > 0 ? Number(oldRaw.version) : 1;
      if (typeof oldRaw.createdAt === 'string') prevCreatedAt = oldRaw.createdAt;
    } catch {
      prevVersion = 1;
    }
  }

  const defaultDeliveryMode = normalizeDeliveryMode(input.defaultDeliveryMode, 'live-talk');
  const defaultChromeMode = normalizeSlideChromeMode(input.defaultChromeMode) ?? 'standard';
  const defaultProjectTitleFallback =
    (input.defaultProjectTitleFallback || '').trim().slice(0, 32) || tr('{0}演示文稿', name);
  const defaultChapterFallback =
    (input.defaultChapterFallback || '').trim().slice(0, 16) || tr('核心章节');

  const recommendedArchetypes: SlideArchetype[] = Array.isArray(input.recommendedArchetypes)
    ? [
        ...new Set(
          input.recommendedArchetypes
            .map((a) => normalizeSlideArchetype(a))
            .filter((a): a is SlideArchetype => Boolean(a)),
        ),
      ]
    : ['auto'];

  const rawMax = Number(input.copyPolicy?.titleMaxChars);
  const copyPolicy: PlaybookCopyPolicy = {
    requireConclusion:
      typeof input.copyPolicy?.requireConclusion === 'boolean'
        ? input.copyPolicy.requireConclusion
        : defaultChromeMode === 'standard',
    allowActionStepList: Boolean(input.copyPolicy?.allowActionStepList),
    allowBreadcrumbArrows: Boolean(input.copyPolicy?.allowBreadcrumbArrows),
    titleMaxChars:
      Number.isFinite(rawMax) && rawMax >= 8 && rawMax <= 36 ? Math.round(rawMax) : 16,
  };

  const triggerKeywords = Array.isArray(input.triggerKeywords)
    ? [
        ...new Set(
          input.triggerKeywords
            .map((k) => String(k || '').trim().slice(0, 24))
            .filter((k) => k.length >= 2),
        ),
      ].slice(0, 12)
    : [];

  const pairedStyleId =
    typeof input.pairedStyleId === 'string' && /^[a-z0-9][a-z0-9_-]{1,56}$/i.test(input.pairedStyleId.trim())
      ? input.pairedStyleId.trim()
      : undefined;

  const now = new Date().toISOString();
  const manifest: DeckPlaybookManifest = {
    id: targetId,
    version: prevVersion + 1,
    name,
    summary,
    defaultDeliveryMode,
    defaultChromeMode,
    defaultProjectTitleFallback,
    defaultChapterFallback,
    recommendedArchetypes: recommendedArchetypes.length > 0 ? recommendedArchetypes : ['auto'],
    copyPolicy,
    ...(triggerKeywords.length > 0 ? { triggerKeywords } : {}),
    ...(pairedStyleId ? { pairedStyleId } : {}),
    createdAt: prevCreatedAt || now,
    updatedAt: now,
  };

  await mkdir(cRoot, { recursive: true });
  const stageDir = path.join(cRoot, `.pb-tmp-${randomUUID().slice(0, 8)}`);
  try {
    await mkdir(stageDir, { recursive: true });
    await writeFile(path.join(stageDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await writeFile(path.join(stageDir, 'playbook.md'), `${playbookMd}\n`, 'utf8');

    return { id: targetId, stageDir, targetDir: path.join(cRoot, targetId) };
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export function readInstalledPlaybook(targetId: string): LoadedDeckPlaybook {
  invalidatePlaybookCache();
  const loaded = getDeckPlaybook(targetId);
  if (loaded.id !== targetId) {
    throw new Error(tr('保存自定义体裁包 {0} 后校验读取失败', targetId));
  }
  return loaded;
}

export async function saveCustomDeckPlaybook(input: SaveCustomPlaybookInput): Promise<LoadedDeckPlaybook> {
  const staged = await stageCustomDeckPlaybook(input);
  try {
    return await commitStagedDirectories([staged], () => readInstalledPlaybook(staged.id));
  } catch (err) {
    invalidatePlaybookCache();
    await rm(staged.stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

export async function deleteCustomDeckPlaybook(playbookId: DeckPlaybookId): Promise<boolean> {
  const dir = resolveCustomPlaybookDir(playbookId);
  if (!dir) return false;
  await rm(dir, { recursive: true, force: true });
  invalidatePlaybookCache();
  return true;
}

export async function renameCustomDeckPlaybook(
  playbookId: DeckPlaybookId,
  newName: string,
): Promise<LoadedDeckPlaybook> {
  const trimmedName = String(newName || '').trim().slice(0, 48);
  if (!trimmedName) throw new Error(tr('体裁包名称不能为空'));
  const existing = listDeckPlaybooks().find((pb) => pb.id === playbookId && pb.source === 'custom');
  if (!existing) {
    throw new Error(tr('未找到可重命名的自定义体裁包（内置体裁不可重命名）'));
  }
  return saveCustomDeckPlaybook({
    id: existing.id,
    name: trimmedName,
    summary: existing.summary,
    defaultDeliveryMode: existing.defaultDeliveryMode,
    defaultChromeMode: existing.defaultChromeMode,
    defaultProjectTitleFallback: existing.defaultProjectTitleFallback,
    defaultChapterFallback: existing.defaultChapterFallback,
    recommendedArchetypes: existing.recommendedArchetypes,
    copyPolicy: existing.copyPolicy,
    triggerKeywords: existing.triggerKeywords,
    pairedStyleId: existing.pairedStyleId,
    playbookMd: existing.playbookMd,
    overwrite: true,
  });
}
