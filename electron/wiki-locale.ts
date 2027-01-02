import { tr, uiLocale } from './i18n';

// Empty pages may have been created under either preference. Keep their
// on-disk Markdown intact while the page is still waiting for its first source.
export const EMPTY_WIKI_PAGE = '（尚未导入资料，拖入项目文档或补充口述背景后将自动编译生成。）';

// Inlined English equivalents keep renderer chunks (`WikiPage`, `StudioPage`)
// from statically pulling the 300 kB `./locales/en` catalog under `zh-CN`.
// Exact parity against `english[key]` is asserted in `electron/i18n.test.ts`.
export const EMPTY_WIKI_PAGE_EN = 'Add a document or a voice note to build this page.';

export const QA_BADGE_KEYS = [
  '待补方案',
  '高频追问',
  '异议防守',
  '高频真题',
  '答辩真题',
  'Chat 沉淀',
  '项目口径',
  '会议追问',
] as const;

export type QaBadgeKey = (typeof QA_BADGE_KEYS)[number];

export const QA_BADGE_ENGLISH: Readonly<Record<QaBadgeKey, string>> = {
  待补方案: 'Follow-ups',
  高频追问: 'Common questions',
  异议防守: 'Handling objections',
  高频真题: 'Common Q&A',
  答辩真题: 'Q&A',
  'Chat 沉淀': 'From chat',
  项目口径: 'Project guidance',
  会议追问: 'Follow-up questions',
};

export function isWikiPagePlaceholder(markdown: string): boolean {
  return !markdown.trim() || markdown.includes(EMPTY_WIKI_PAGE) || markdown.includes(EMPTY_WIKI_PAGE_EN);
}

export function isFollowUp(text: string): boolean {
  return /待补|\bfollow[- ]?ups?\b/i.test(text);
}

export function canonicalQaBadge(badge?: string): string {
  const trimmed = (badge ?? '').trim();
  if (!trimmed) return '答辩真题';
  for (const key of QA_BADGE_KEYS) {
    if (trimmed === key || trimmed === QA_BADGE_ENGLISH[key]) return key;
  }
  return trimmed;
}

export function displayQaBadge(badge: string): string {
  for (const key of QA_BADGE_KEYS) {
    if (badge === key || badge === QA_BADGE_ENGLISH[key]) {
      return uiLocale() === 'en' ? QA_BADGE_ENGLISH[key] : tr(key);
    }
  }
  return badge;
}
