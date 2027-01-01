import { english } from './locales/en';
import { tr } from './i18n';

// Empty pages may have been created under either preference. Keep their
// on-disk Markdown intact while the page is still waiting for its first source.
export const EMPTY_WIKI_PAGE = '（尚未导入资料，拖入项目文档或补充口述背景后将自动编译生成。）';

export function isWikiPagePlaceholder(markdown: string): boolean {
  return !markdown.trim() || markdown.includes(EMPTY_WIKI_PAGE) || markdown.includes(english[EMPTY_WIKI_PAGE]);
}

export function isFollowUp(text: string): boolean {
  return /待补|\bfollow[- ]?ups?\b/i.test(text);
}

const QA_BADGE_KEYS = [
  '待补方案',
  '高频追问',
  '异议防守',
  '高频真题',
  '答辩真题',
  'Chat 沉淀',
  '项目口径',
  '会议追问',
] as const;

export function canonicalQaBadge(badge?: string): string {
  const trimmed = (badge ?? '').trim();
  if (!trimmed) return '答辩真题';
  for (const key of QA_BADGE_KEYS) {
    if (trimmed === key || trimmed === english[key]) return key;
  }
  return trimmed;
}

export function displayQaBadge(badge: string): string {
  for (const key of QA_BADGE_KEYS) {
    if (badge === key || badge === english[key]) return tr(key);
  }
  return badge;
}
