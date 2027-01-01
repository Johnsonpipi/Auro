/**
 * Pure timeline formatting, Studio tool verb grammar, tool batch summarization,
 * and plan-step bucketing for PPT Studio's AgentRunCard & chat thread.
 */
import { tr, uiLocale } from '../../../electron/i18n';
import type {
  StudioAgentStep,
  StudioAgentTodo,
  StudioChatMessage,
  StudioProgress,
  StudioTokenUsage,
} from '../../../electron/types';

export const TIME_DIVIDER_GAP_MS = 30 * 60_000;

export type StudioToolStep = Extract<StudioAgentStep, { kind: 'tool' }>;
export type StudioThinkingStep = Extract<StudioAgentStep, { kind: 'thinking' }>;
export type StudioTextStep = Extract<StudioAgentStep, { kind: 'text' }>;
export type StudioAskStep = Extract<StudioAgentStep, { kind: 'ask' }>;
export type StudioInterjectionStep = Extract<StudioAgentStep, { kind: 'interjection' }>;

export type StudioToolIconKey =
  | 'brief'
  | 'style'
  | 'layout'
  | 'status'
  | 'outline'
  | 'slides'
  | 'read-slide'
  | 'edit-slide'
  | 'manage-slides'
  | 'check'
  | 'screenshot'
  | 'image'
  | 'todo'
  | 'tool';

export interface StudioToolPhrase {
  icon: StudioToolIconKey;
  running: string;
  done: string;
}

/**
 * Formats an elapsed duration in milliseconds:
 * - `< 1s` -> `'<1秒'`
 * - `< 60s` -> `'12秒'`
 * - `>= 60s` -> `'1分08秒'`
 */
export function formatDuration(ms: number): string {
  const safeMs = Math.max(0, ms);
  if (safeMs < 1000) return tr('<1秒');
  const totalSec = Math.round(safeMs / 1000);
  if (totalSec < 60) return tr('{0}秒', Math.max(1, totalSec));
  const minutes = Math.floor(totalSec / 60);
  const restSec = totalSec - minutes * 60;
  return tr('{0}分{1}秒', minutes, String(restSec).padStart(2, '0'));
}

/**
 * T3-style airy Chinese duration string for the turn header:
 * - `< 1s` -> `'不到 1 秒'`
 * - `< 60s` -> `'18 秒'`
 * - `>= 60s` -> `'2 分 16 秒'`
 */
export function formatDurationSpaced(ms: number): string {
  const safeMs = Math.max(0, ms);
  if (safeMs < 1000) return tr('不到 1 秒');
  const totalSec = Math.round(safeMs / 1000);
  if (totalSec < 60) return tr('{0} 秒', Math.max(1, totalSec));
  const minutes = Math.floor(totalSec / 60);
  const restSec = totalSec - minutes * 60;
  return restSec > 0 ? tr('{0} 分 {1} 秒', minutes, restSec) : tr('{0} 分钟', minutes);
}

// Formatters are reused during streaming but follow live language changes.
function dateFormatter(options: Intl.DateTimeFormatOptions) {
  const zh = new Intl.DateTimeFormat('zh-CN', options);
  const en = new Intl.DateTimeFormat('en', options);
  return (value: Date) => (uiLocale() === 'en' ? en : zh).format(value);
}

const shortTime = dateFormatter({
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const weekdayName = dateFormatter({ weekday: 'long' });

const monthDay = dateFormatter({
  month: 'short',
  day: 'numeric',
});

const yearMonthDay = dateFormatter({
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

const SLIDE_TAG_RE = /(?<![A-Za-z0-9])P0?([1-9]\d?)(?![A-Za-z0-9])/i;
// Earlier conversations store titles in the language in use at the time.
const BATCH_PROGRESS = /分段进度|batch progress/i;
const ISSUE_COUNT = /([1-9]\d*)\s*(?:处|issues?\b)/i;
const UNIT_PATTERNS = {
  页: /(\d+)\s*(?:页|slides?\b|pages?\b)/i,
  张: /(\d+)\s*(?:张|images?\b)/i,
};

/**
 * Formats a compact wall-clock time (`19:35`) for the right edge of the runtime header.
 */
export function formatShortClockTime(ts: number | string | undefined): string {
  if (ts === undefined) return '';
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) return '';
  return shortTime(date);
}

/**
 * Produces a concise T3-style natural-language summary of all actions in a turn, e.g.:
 * `已读取 3 份参考、已生成 12 页幻灯片 和 已执行 2 项检查`
 */
export function summarizeTurnActions(
  steps: StudioAgentStep[],
  todos?: StudioAgentTodo[],
): string {
  let readCount = 0;
  let editCount = 0;
  let slideDoneCount = 0;
  let batchRunningDone = 0;
  let batchRunningTotal = 0;
  let batchFailedCount = 0;
  let batchFailedTotal = 0;
  let checkOrImageCount = 0;
  let otherToolCount = 0;
  let failedCount = 0;
  let runningCount = 0;
  let thinkingCount = 0;

  for (const s of steps) {
    if (s.kind === 'thinking' && s.text.trim()) {
      thinkingCount += 1;
      continue;
    }
    if (s.kind !== 'tool' || s.toolName === 'update_todos') continue;
    // Batch generators report partial successes even when the batch fails. Other tools
    // contribute to completed action counts only after they actually succeed.
    if (s.toolName !== 'generate_slides_batch' && s.toolName !== 'generate_deck_scripts' && s.status !== 'done') {
      if (s.status === 'error') failedCount += 1;
      if (s.status === 'running') runningCount += 1;
      continue;
    }
    switch (s.toolName) {
      case 'read_brief':
      case 'read_wiki_page':
      case 'search_wiki':
      case 'read_style_spec':
      case 'get_layout_template':
      case 'get_deck_status':
      case 'read_slide':
      case 'inspect_deck_styles':
      case 'inspect_uploaded_media':
      case 'extract_deck_playbook':
      case 'view_slide_screenshot':
      case 'read_slide_scripts':
        readCount += 1;
        break;
      case 'generate_slides_batch':
      case 'generate_deck_scripts': {
        const hasExplicitDone = typeof s.progressDone === 'number';
        const completedLen = s.completedSlides?.length;
        const isLegacyPartial = s.status === 'done' && BATCH_PROGRESS.test(s.title) && typeof completedLen === 'number' && completedLen > 0;
        const done = isLegacyPartial
          ? completedLen!
          : hasExplicitDone
            ? Math.max(0, s.progressDone!)
            : typeof completedLen === 'number'
              ? completedLen
              : s.status === 'done'
                ? Math.max(0, s.progressTotal ?? 1)
                : 0;
        const total =
          typeof s.progressTotal === 'number' && s.progressTotal > 0 ? s.progressTotal : 0;

        if (s.status === 'running') {
          batchRunningDone += done;
          batchRunningTotal += total;
        } else if (s.status === 'error') {
          slideDoneCount += done;
          batchFailedCount += 1;
          if (done === 0) batchFailedTotal += total;
        } else {
          slideDoneCount += done;
        }
        break;
      }
      case 'write_outline':
      case 'patch_outline':
      case 'write_slide':
      case 'edit_chart':
      case 'edit_showcase_block':
      case 'edit_slide':
      case 'batch_edit_slides':
      case 'update_theme_tokens':
      case 'manage_slides':
      case 'edit_slide_scripts':
      case 'save_deck_playbook':
        editCount += 1;
        break;
      case 'check_deck_layout':
      case 'audit_deck_copy':
      case 'polish_deck_scripts':
      case 'generate_slot_images':
        checkOrImageCount += 1;
        break;
      default:
        otherToolCount += 1;
        break;
    }
  }

  const clauses: string[] = [];
  if (readCount > 0) clauses.push(tr('已读取 {0} 项资料与页面', readCount));

  if (batchRunningTotal > 0) {
    clauses.push(
      batchRunningDone > 0
        ? tr('正在生成幻灯片（{0}/{1} 页）', batchRunningDone, batchRunningTotal)
        : tr('正在生成 {0} 页幻灯片', batchRunningTotal),
    );
    if (editCount > 0) clauses.push(tr('已更新 {0} 处大纲与页面', editCount));
  } else if (batchFailedCount > 0 && slideDoneCount === 0) {
    clauses.push(
      batchFailedTotal > 0 ? tr('批量生成失败（0/{0} 页）', batchFailedTotal) : tr('批量生成失败'),
    );
    if (editCount > 0) clauses.push(tr('已更新 {0} 处大纲与页面', editCount));
  } else if (batchFailedCount > 0 && slideDoneCount > 0) {
    clauses.push(tr('已生成 {0} 页幻灯片（部分失败）', slideDoneCount));
    if (editCount > 0) clauses.push(tr('已更新 {0} 处大纲与页面', editCount));
  } else if (slideDoneCount > 0 && editCount > 0) {
    clauses.push(tr('已生成 {0} 页并修订 {1} 处', slideDoneCount, editCount));
  } else if (slideDoneCount > 0) {
    clauses.push(tr('已生成 {0} 页幻灯片', slideDoneCount));
  } else if (editCount > 0) {
    clauses.push(tr('已更新 {0} 处大纲与页面', editCount));
  }

  if (checkOrImageCount > 0) clauses.push(tr('已执行 {0} 项质检与配图', checkOrImageCount));
  if (otherToolCount > 0) clauses.push(tr('已执行 {0} 项其他操作', otherToolCount));
  if (failedCount > 0) clauses.push(tr('{0} 项操作未成功', failedCount));
  if (runningCount > 0) clauses.push(tr('{0} 项操作进行中', runningCount));

  if (clauses.length === 0) {
    if (todos && todos.length > 0) {
      const finished = todos.filter((t) => t.status === 'completed' || t.status === 'skipped').length;
      const inProgress = todos.some((t) => t.status === 'in_progress');
      if (inProgress) return tr('正在执行计划（{0}/{1}）', finished, todos.length);
      return finished > 0 ? tr('已完成 {0}/{1} 项执行计划', finished, todos.length) : tr('已制定 {0} 项执行计划', todos.length);
    }
    return thinkingCount > 0 ? tr('已完成 {0} 段思考推演', thinkingCount) : tr('已完成执行');
  }
  if (clauses.length === 1) return clauses[0];
  if (clauses.length === 2) return tr('{0} 和 {1}', clauses[0], clauses[1]);
  return tr('{0} 和 {1}', clauses.slice(0, -1).join(tr('，')), clauses[clauses.length - 1]);
}

/**
 * Formats a live whole-second counter for `tabular-nums` clocks:
 * - `< 60s` -> `'18秒'`
 * - `>= 60s` -> `'1分08秒'`
 */
export function formatClock(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  if (sec < 60) return tr('{0}秒', sec);
  const minutes = Math.floor(sec / 60);
  const rest = sec - minutes * 60;
  return tr('{0}分{1}秒', minutes, String(rest).padStart(2, '0'));
}

/**
 * Formats token count for the completed AgentRunCard header (`'14.2k tokens'`).
 */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 tokens';
  if (n < 1000) return `${Math.round(n)} tokens`;
  if (n < 1_000_000) {
    const k = n / 1000;
    return `${k < 100 ? k.toFixed(1) : Math.round(k)}k tokens`;
  }
  return `${(n / 1_000_000).toFixed(1)}M tokens`;
}

export function formatTokenUsage(usage?: StudioTokenUsage): string {
  if (!usage || !(usage.totalTokens > 0)) return '';
  const { inputTokens, outputTokens, totalTokens, cachedInputTokens = 0 } = usage;
  const hitPct = inputTokens > 0 ? Math.min(100, Math.round((cachedInputTokens / inputTokens) * 100)) : 0;
  const detail = hitPct > 0
    ? tr('缓存命中 {0} ({1}%)', formatTokens(cachedInputTokens), hitPct)
    : tr('共 {0}', formatTokens(totalTokens));
  return tr('输入 {0} · 输出 {1} · {2}', formatTokens(inputTokens), formatTokens(outputTokens), detail);
}

export function shouldShowTimeDivider(
  previousIso: string | undefined,
  currentIso: string | undefined,
): boolean {
  if (!currentIso) return false;
  const curr = Date.parse(currentIso);
  if (!Number.isFinite(curr)) return false;
  if (!previousIso) return true;
  const prev = Date.parse(previousIso);
  if (!Number.isFinite(prev)) return false;
  return curr - prev >= TIME_DIVIDER_GAP_MS;
}

export function formatMessageTimeDivider(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  const time = shortTime(date);

  if (date.toDateString() === now.toDateString()) return time;

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (date.getTime() >= startOfToday - 6 * 24 * 60 * 60 * 1000) {
    const weekday = weekdayName(date);
    return `${weekday} ${time}`;
  }

  const day =
    date.getFullYear() === now.getFullYear()
      ? monthDay(date)
      : yearMonthDay(date);
  return `${day} ${time}`;
}

function pad2(n: number): string {
  return String(Math.max(1, n)).padStart(2, '0');
}

function resolveSlideTag(
  step: Pick<StudioToolStep, 'slideIndex' | 'title' | 'detail'>,
): string | null {
  if (typeof step.slideIndex === 'number' && step.slideIndex >= 0) {
    return `P${pad2(step.slideIndex + 1)}`;
  }
  const m = `${step.title} ${step.detail ?? ''}`.match(SLIDE_TAG_RE);
  if (m) {
    return `P${pad2(Number(m[1]))}`;
  }
  return null;
}

function extractCount(text: string, unit: keyof typeof UNIT_PATTERNS): number | null {
  const m = text.match(UNIT_PATTERNS[unit]);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Maps every Studio tool step to a semantic RemixIcon key, a present-tense
 * active phrase (`正在…`), and a past-tense completed phrase (`…了…`).
 */
export function toolPhrase(
  step: Pick<
    StudioToolStep,
    | 'toolName'
    | 'title'
    | 'detail'
    | 'slideIndex'
    | 'progressDone'
    | 'progressTotal'
    | 'completedSlides'
    | 'activeSlides'
    | 'status'
  >,
): StudioToolPhrase {
  const combined = `${step.title} ${step.detail ?? ''}`;
  const slideTag = resolveSlideTag(step);

  switch (step.toolName) {
    case 'read_wiki_page':
      return {
        icon: 'brief',
        running: tr('正在查阅项目知识库…'),
        done: tr('查阅了项目知识库'),
      };

    case 'search_wiki':
      return {
        icon: 'brief',
        running: tr('正在检索项目知识库…'),
        done: tr('检索了项目知识库'),
      };

    case 'read_brief': {
      const isSearch = /检索|^Search\b/i.test(step.title);
      return {
        icon: 'brief',
        running: isSearch ? tr('正在检索参考资料…') : tr('正在精读参考资料…'),
        done: isSearch ? tr('检索了参考资料') : tr('精读了参考资料'),
      };
    }

    case 'read_style_spec':
      return {
        icon: 'style',
        running: tr('正在查阅风格规范…'),
        done: tr('查阅了风格规范'),
      };

    case 'get_layout_template':
      return {
        icon: 'layout',
        running: tr('正在提取版式模板…'),
        done: tr('提取了版式模板'),
      };

    case 'get_deck_status':
      return {
        icon: 'status',
        running: tr('正在读取画布状态…'),
        done: tr('读取了画布状态'),
      };

    case 'write_outline': {
      const pageCount = extractCount(combined, '页');
      return {
        icon: 'outline',
        running: tr('正在梳理方案大纲…'),
        done: pageCount ? tr('写入了 {0} 页大纲', pageCount) : tr('写入了方案大纲'),
      };
    }

    case 'patch_outline':
      return {
        icon: 'outline',
        running: tr('正在局部修订大纲…'),
        done: tr('修订了方案大纲'),
      };

    case 'generate_slides_batch': {
      const completedLen = step.completedSlides?.length;
      const isLegacyPartial =
        step.status === 'done' &&
        BATCH_PROGRESS.test(step.title) &&
        typeof completedLen === 'number' &&
        completedLen > 0;
      const done = isLegacyPartial
        ? completedLen!
        : typeof step.progressDone === 'number'
          ? step.progressDone
          : completedLen;
      const total = step.progressTotal;
      const activeList = step.activeSlides ?? [];
      const activeTag =
        activeList.length === 1
          ? `P${pad2(activeList[0].slideIndex + 1)}`
          : null;
      const doneSingleTag =
        completedLen === 1 && step.completedSlides?.[0]
          ? `P${pad2(step.completedSlides[0].slideIndex + 1)}`
          : null;
      if (typeof total === 'number' && total > 0) {
        const clampedDone = Math.min(done ?? 0, total);
        return {
          icon: 'slides',
          running: activeTag
            ? tr('正在生成 {0} ({1}/{2})', activeTag, clampedDone, total)
            : activeList.length > 1
              ? tr('正在并发生成幻灯片 ({0}/{1})', clampedDone, total)
              : tr('正在逐页生成幻灯片 ({0}/{1})', clampedDone, total),
          done: doneSingleTag
            ? tr('已生成 {0}', doneSingleTag)
            : tr('生成了 {0} 页幻灯片', done && done > 0 ? done : total),
        };
      }
      const pageCount = extractCount(combined, '页');
      return {
        icon: 'slides',
        running: activeTag ? tr('正在生成 {0}…', activeTag) : tr('正在逐页生成幻灯片…'),
        done: doneSingleTag
          ? tr('已生成 {0}', doneSingleTag)
          : pageCount
            ? tr('生成了 {0} 页幻灯片', pageCount)
            : tr('生成了幻灯片'),
      };
    }

    case 'generate_template_layouts_batch': {
      const done =
        typeof step.progressDone === 'number'
          ? step.progressDone
          : step.completedSlides?.length;
      const total = step.progressTotal;
      const activeList = step.activeSlides ?? [];
      const activeTag =
        activeList.length === 1
          ? `L${pad2(activeList[0].slideIndex + 1)}`
          : null;
      if (typeof total === 'number' && total > 0) {
        const clampedDone = Math.min(done ?? 0, total);
        return {
          icon: 'layout',
          running: activeTag
            ? tr('正在制作版式 {0} ({1}/{2})', activeTag, clampedDone, total)
            : tr('正在制作模板版式 ({0}/{1})', clampedDone, total),
          done: tr('制作了 {0} 个模板版式', done && done > 0 ? done : total),
        };
      }
      return {
        icon: 'layout',
        running: tr('正在制作模板版式…'),
        done: tr('制作了模板版式'),
      };
    }

    case 'read_slide':
      return {
        icon: 'read-slide',
        running: slideTag ? tr('正在读取 {0} 页面…', slideTag) : tr('正在读取页面内容…'),
        done: slideTag ? tr('读取了 {0} 页面', slideTag) : tr('读取了页面内容'),
      };

    case 'read_slide_scripts':
      return {
        icon: 'read-slide',
        running: slideTag ? tr('正在读取 {0} 讲稿…', slideTag) : tr('正在读取口播讲稿…'),
        done: slideTag ? tr('读取了 {0} 讲稿', slideTag) : tr('读取了口播讲稿'),
      };

    case 'edit_slide_scripts':
      return {
        icon: 'edit-slide',
        running: slideTag ? tr('正在修改 {0} 讲稿…', slideTag) : tr('正在修改口播讲稿…'),
        done: slideTag ? tr('修改了 {0} 讲稿', slideTag) : tr('修改了口播讲稿'),
      };

    case 'generate_deck_scripts': {
      const done = typeof step.progressDone === 'number' ? Math.max(0, step.progressDone) : (step.completedSlides?.length ?? 0);
      const total = typeof step.progressTotal === 'number' && step.progressTotal > 0 ? step.progressTotal : extractCount(combined, '页');
      if (total === 1 && slideTag) {
        return {
          icon: 'edit-slide',
          running: tr('正在生成 {0} 口播稿…', slideTag),
          done: tr('生成了 {0} 口播稿', slideTag),
        };
      }
      if (total && total > 0) {
        return {
          icon: 'slides',
          running: done > 0 ? tr('正在生成口播稿（{0} / {1} 页）…', done, total) : tr('正在生成 {0} 页连贯口播稿…', total),
          done: tr('生成了 {0} 页连贯口播稿', done > 0 ? done : total),
        };
      }
      return {
        icon: 'slides',
        running: tr('正在生成连贯口播稿…'),
        done: tr('生成了连贯口播稿'),
      };
    }

    case 'polish_deck_scripts':
      return {
        icon: 'check',
        running: tr('正在做口播去 AI 腔质检与精修…'),
        done: tr('完成了口播去 AI 腔质检'),
      };

    case 'edit_chart':
      return {
        icon: 'edit-slide',
        running: tr('正在更新 {0} 的组件…', slideTag || tr('当前页')),
        done: tr('更新了 {0} 的组件', slideTag || tr('当前页')),
      };

    case 'edit_showcase_block':
      return {
        icon: 'edit-slide',
        running: tr('正在调整 {0} 的展示原语…', slideTag || tr('当前页')),
        done: tr('调整了 {0} 的展示原语', slideTag || tr('当前页')),
      };

    case 'edit_slide':
      return {
        icon: 'edit-slide',
        running: slideTag ? tr('正在微调 {0} 页面…', slideTag) : tr('正在微调页面内容…'),
        done: slideTag ? tr('微调了 {0} 页面', slideTag) : tr('微调了页面内容'),
      };

    case 'inspect_deck_styles':
      return {
        icon: 'style',
        running: tr('正在盘点全套配色与字体分布…'),
        done: tr('盘点了全套配色与字体分布'),
      };

    case 'batch_edit_slides':
      return {
        icon: 'edit-slide',
        running: tr('正在跨页原子批量替换样式…'),
        done: tr('跨页批量替换了样式'),
      };

    case 'update_theme_tokens':
      return {
        icon: 'style',
        running: tr('正在更新全套 CSS 主题变量…'),
        done: tr('更新了全套 CSS 主题变量'),
      };

    case 'write_slide':
      return {
        icon: 'edit-slide',
        running: slideTag ? tr('正在编排 {0} 页面…', slideTag) : tr('正在编排单页画面…'),
        done: slideTag ? tr('编排了 {0} 页面', slideTag) : tr('编排了单页画面'),
      };

    case 'manage_slides': {
      if (/插入|^Insert\b/i.test(step.title)) {
        return {
          icon: 'manage-slides',
          running: slideTag ? tr('正在插入 {0} 新页面…', slideTag) : tr('正在插入新页面…'),
          done: slideTag ? tr('插入了 {0} 新页面', slideTag) : tr('插入了新页面'),
        };
      }
      if (/删除|^Delete\b/i.test(step.title)) {
        return {
          icon: 'manage-slides',
          running: slideTag ? tr('正在删除 {0} 页面…', slideTag) : tr('正在删除页面…'),
          done: slideTag ? tr('删除了 {0} 页面', slideTag) : tr('删除了页面'),
        };
      }
      if (/移动|^Move\b/i.test(step.title)) {
        return {
          icon: 'manage-slides',
          running: tr('正在调整幻灯片页序…'),
          done: tr('调整了幻灯片页序'),
        };
      }
      if (/步骤|^Edit steps\b/i.test(step.title)) {
        return {
          icon: 'manage-slides',
          running: slideTag ? tr('正在调整 {0} 步骤结构…', slideTag) : tr('正在调整步骤结构…'),
          done: slideTag ? tr('调整了 {0} 步骤结构', slideTag) : tr('调整了步骤结构'),
        };
      }
      return {
        icon: 'manage-slides',
        running: slideTag ? tr('正在调整 {0} 页面结构…', slideTag) : tr('正在调整页面结构…'),
        done: slideTag ? tr('调整了 {0} 页面结构', slideTag) : tr('调整了页面结构'),
      };
    }

    case 'check_deck_layout': {
      const issueMatch = (step.detail ?? '').match(ISSUE_COUNT);
      const issueCount = issueMatch ? Number(issueMatch[1]) : 0;
      return {
        icon: 'check',
        running: tr('正在执行 1920×1080 版面质检…'),
        done: issueCount > 0 ? tr('完成版面质检（发现 {0} 处待收口）', issueCount) : tr('通过了版面质检'),
      };
    }

    case 'audit_deck_copy': {
      const issueMatch = (step.detail ?? '').match(ISSUE_COUNT);
      const issueCount = issueMatch ? Number(issueMatch[1]) : 0;
      const pageNumMatch = step.title.match(/(?:第|slide)\s*(\d+)(?:\s*页|\b)/i);
      const runningLabel = pageNumMatch
        ? tr('正在检查文案（第 {0} 页）…', pageNumMatch[1])
        : slideTag
          ? tr('正在检查文案（第 {0} 页）…', Number(slideTag.slice(1)))
          : tr('正在检查文案…');
      return {
        icon: 'check',
        running: runningLabel,
        done: issueCount > 0 ? tr('文案去 AI 味检查（检出 {0} 处文案问题）', issueCount) : tr('文案去 AI 味检查（文案检查通过）'),
      };
    }

    case 'inspect_uploaded_media':
      return {
        icon: 'image',
        running: tr('正在解析上传截图与视频画面…'),
        done: step.title.replace(/…+|\.{3}$/g, '').trim() || tr('解析了上传素材画面'),
      };

    case 'extract_deck_playbook':
      return {
        icon: 'brief',
        running: tr('正在归纳样稿叙事体裁与句法特征…'),
        done: tr('归纳了样稿叙事体裁特征'),
      };

    case 'save_deck_playbook':
      return {
        icon: 'check',
        running: tr('正在保存自定义叙事体裁包…'),
        done: step.title.replace(/…+|\.{3}$/g, '').trim() || tr('保存了自定义叙事体裁包'),
      };

    case 'view_slide_screenshot':
      return {
        icon: 'screenshot',
        running: slideTag ? tr('正在审阅 {0} 渲染画面…', slideTag) : tr('正在审阅渲染画面…'),
        done: slideTag ? tr('审阅了 {0} 渲染画面', slideTag) : tr('审阅了渲染画面'),
      };

    case 'generate_slot_images': {
      const imgCount = extractCount(combined, '张');
      return {
        icon: 'image',
        running: tr('正在生成画布配图…'),
        done: imgCount ? tr('生成了 {0} 张画布配图', imgCount) : tr('生成了画布配图'),
      };
    }

    case 'update_todos':
      return {
        icon: 'todo',
        running: tr('正在规划执行步骤…'),
        done: tr('更新了执行计划'),
      };

    default: {
      const clean = step.title.replace(/…+|\.{3}$/g, '').trim() || step.toolName;
      return {
        icon: 'tool',
        running: clean.startsWith('正在') ? `${clean}…` : tr('正在{0}…', clean),
        done: clean,
      };
    }
  }
}

/**
 * Separates an assistant message's raw `steps` into:
 * - `traceSteps`: process steps inside `AgentRunCard` (thinking, tools, interjections, intermediate notes, settled asks)
 * - `streamingTailNote`: trailing text step while the turn is still live (`live === true`)
 * - `finalAnswerText`: clean final Markdown answer rendered below `AgentRunCard` once settled
 * - `activeAskStep`: unanswered `ask` step rendered prominently below `AgentRunCard`
 */
export function partitionAssistantTurn(
  message: StudioChatMessage,
  live: boolean,
  isLatestAskMessage: boolean,
): {
  traceSteps: StudioAgentStep[];
  streamingTailNote: StudioTextStep | null;
  finalAnswerText: string;
  activeAskStep: StudioAskStep | null;
} {
  const rawSteps = message.steps ?? [];
  const isError = !live && (message.runStatus === 'error' || message.kind === 'error');
  const isStopped = !live && message.runStatus === 'stopped';

  if (rawSteps.length === 0) {
    return {
      traceSteps: [],
      streamingTailNote: null,
      finalAnswerText: isError ? '' : message.text.trim(),
      activeAskStep: null,
    };
  }

  // Locate the last `ask` step if it is still awaiting user input
  let activeAskIdx = -1;
  for (let i = rawSteps.length - 1; i >= 0; i -= 1) {
    const s = rawSteps[i];
    if (s.kind === 'ask') {
      if (!s.answered && !s.skipped && isLatestAskMessage) {
        activeAskIdx = i;
      }
      break;
    }
  }

  // Locate trailing `text` step (only if no tool / ask / interjection comes after it)
  let trailingTextIdx = -1;
  for (let i = rawSteps.length - 1; i >= 0; i -= 1) {
    const s = rawSteps[i];
    if (s.kind === 'text') {
      if (s.text.trim()) {
        trailingTextIdx = i;
      }
      continue;
    }
    if (s.kind === 'thinking' && !s.text.trim()) {
      continue;
    }
    break;
  }

  const hasAnyNonTextProcess =
    Boolean(message.todos && message.todos.length > 0) ||
    rawSteps.some((s) => s.kind !== 'text');

  if (!hasAnyNonTextProcess) {
    // Pure text turn (no thinking, no tools, no todos, no ask, no interjection)
    const joined = rawSteps
      .filter((s): s is StudioTextStep => s.kind === 'text')
      .map((s) => s.text.trim())
      .filter(Boolean)
      .join('\n\n');
    return {
      traceSteps: [],
      streamingTailNote: null,
      finalAnswerText: isError ? '' : joined || message.text.trim(),
      activeAskStep: null,
    };
  }

  const traceSteps: StudioAgentStep[] = [];
  let streamingTailNote: StudioTextStep | null = null;
  let finalAnswerText = '';

  rawSteps.forEach((s, idx) => {
    if (idx === activeAskIdx) return;
    if (idx === trailingTextIdx && s.kind === 'text') {
      if (live) {
        streamingTailNote = s;
      } else if (!isError) {
        finalAnswerText = s.text.trim();
      }
      return;
    }
    traceSteps.push(s);
  });

  // Fallback for turns that only ran tools and wrote `fallbackText` into `message.text`
  const hadAnyTextStep = rawSteps.some((s) => s.kind === 'text' && s.text.trim().length > 0);
  const hadAnyAskStep = rawSteps.some((s) => s.kind === 'ask');
  if (!live && !isError && !isStopped && !hadAnyTextStep && !hadAnyAskStep && message.text.trim()) {
    finalAnswerText = message.text.trim();
  }

  return {
    traceSteps,
    streamingTailNote,
    finalAnswerText,
    activeAskStep: activeAskIdx >= 0 ? (rawSteps[activeAskIdx] as StudioAskStep) : null,
  };
}

const RAW_STEP_RE = /^(?:Agent\s*正在执行第\s*\d+\s*步推理|Thinking through step\s+\d+)/i;

/**
 * Produces a unified, human-friendly present-tense status phrase shared across:
 * 1) `AgentRunCard` live header
 * 2) Floating scroll-away status pill (`[Spinner] ... · ↓ 回到底部`)
 * 3) Main-stage `.studio-live-prep` & `.studio-live-gen-bar` header
 */
export function deriveActiveRunHeadline(
  turn?: StudioChatMessage | null,
  progress?: StudioProgress | null,
): string {
  const steps = turn?.steps ?? [];

  // 1. Currently running tool step takes top priority (most concrete & immediate)
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i];
    if (s.kind === 'tool' && s.status === 'running') {
      return toolPhrase(s).running.replace(/…$/, '');
    }
  }

  // 2. Active `in_progress` plan step
  const todos = turn?.todos ?? [];
  const activeTodo = todos.find((t) => t.status === 'in_progress');
  if (activeTodo?.content) {
    const text = activeTodo.content.replace(/…$/, '').trim();
    return text.startsWith('正在') ? text : tr('正在{0}', text);
  }

  // 3. Meaningful non-raw progress label from StudioService (excluding "Agent 正在执行第 N 步推理...")
  if (progress?.label && !RAW_STEP_RE.test(progress.label.trim())) {
    if (progress.total > 0 && progress.stage === 'slides') {
      return tr('正在逐页生成幻灯片 ({0}/{1})', progress.done, progress.total);
    }
    return progress.label.replace(/…+|\.{3}$/g, '').trim();
  }

  // 4. Open thinking step or streaming text
  const lastStep = steps[steps.length - 1];
  if (lastStep?.kind === 'thinking' && !lastStep.done) {
    return tr('正在推敲方案与结构');
  }
  if (lastStep?.kind === 'text') {
    return tr('正在整理回复');
  }

  return tr('正在思考');
}
