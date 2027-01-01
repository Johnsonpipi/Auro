import { EMPTY_WIKI_PAGE, isWikiPagePlaceholder, isFollowUp } from './wiki-locale';
import { matchesMessage, tr, uiLocale } from './i18n';
import { createHash, randomBytes } from 'crypto';
import { app, shell } from 'electron';
import { existsSync, lstatSync, realpathSync } from 'fs';
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'fs/promises';
import * as path from 'path';
import { indexPassages, Passage, PassageIndex, splitPassages, topPassages, topPassagesScored } from './recall';
import type {
  WikiAgentAccessInfo,
  WikiChatCliSession,
  WikiChatMessage,
  WikiChatModelSelection,
  WikiChatScope,
  WikiChatSession,
  WikiChatSessionSummary,
  WikiConflictItem,
  WikiDetail,
  WikiMeta,
  WikiPageContent,
  WikiPageSlug,
  WikiPathTarget,
  WikiQaItem,
  WikiQaSimilarityMatch,
  WikiRawSource,
  WikiResolvedPath,
  WikiRetrievalHit,
  WikiSummary,
} from './types';

export const WIKI_PAGE_SPECS: ReadonlyArray<{
  slug: WikiPageSlug;
  title: string;
  subtitle: string;
  maxChars?: number;
}> = [
  {
    slug: 'stance-and-redlines',
    get title() { return tr('立场与底线红线'); },
    get subtitle() { return tr('核心定位主张、差异化价值与绝不可现场松口的商务/合规红线（常驻答辩缓存，≤ 2500 字）'); },
    maxChars: 2500,
  },
  {
    slug: 'facts-and-metrics',
    get title() { return tr('核心数据与事实'); },
    get subtitle() { return tr('已验证的业务指标、性能与使用数据、标杆客户案例与统计口径'); },
  },
  {
    slug: 'product-and-tech',
    get title() { return tr('产品与技术架构'); },
    get subtitle() { return tr('产品模块边界、技术架构、私有化/部署形态、系统集成与交付周期'); },
  },
  {
    slug: 'objections-and-comp',
    get title() { return tr('竞品与异议拆解'); },
    get subtitle() { return tr('竞品差异化对比口径、常见质疑的拆解框架与防守话术'); },
  },
];

export const WIKI_ACCENT_COLORS = ['#1D4ED8', '#059669', '#D97706', '#7C3AED', '#DC2626', '#0284C7'] as const;

export const STANCE_MAX_CHARS = 2500;

export function isSafeWikiId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-z0-9_-]{6,32}$/i.test(id);
}

export function newWikiId(): string {
  return randomBytes(6).toString('hex');
}

export function newItemId(prefix: string): string {
  return `${prefix}-${randomBytes(4).toString('hex')}`;
}

export function wikiRootDir(): string {
  return process.env.WIKI_TEST_ROOT || path.join(app.getPath('userData'), 'wikis');
}

export function wikiDir(id: string): string {
  if (!isSafeWikiId(id)) throw new Error(`Invalid wiki id: ${id}`);
  return path.join(wikiRootDir(), id);
}

const VALID_WIKI_PAGE_SLUGS = new Set<string>(WIKI_PAGE_SPECS.map((p) => p.slug));

export function isValidWikiPageSlug(slug: string): slug is WikiPageSlug {
  return VALID_WIKI_PAGE_SLUGS.has(slug);
}

export function wikiPagePath(id: string, slug: WikiPageSlug): string {
  if (!isValidWikiPageSlug(slug)) {
    throw new Error(`Invalid wiki page slug: ${String(slug)}`);
  }
  return path.join(wikiDir(id), 'pages', `${slug}.md`);
}

export function wikiQaMarkdownPath(id: string): string {
  return path.join(wikiDir(id), 'pages', 'qa-bank.md');
}

export function wikiIndexPath(id: string): string {
  return path.join(wikiDir(id), 'index.md');
}

export function wikiLogPath(id: string): string {
  return path.join(wikiDir(id), 'log.md');
}

export function wikiSchemaPath(id: string): string {
  return path.join(wikiDir(id), 'SCHEMA.md');
}

export function wikiChatPath(id: string): string {
  return path.join(wikiDir(id), 'chat.json');
}

export function wikiChatSessionsPath(id: string): string {
  return path.join(wikiDir(id), 'chat-sessions.json');
}

const MAX_CHAT_MESSAGES = 80;
const MAX_CHAT_SESSIONS = 30;

export interface WikiChatStoreData {
  version: 2;
  activeSessionId: string;
  modelSelection?: WikiChatModelSelection;
  sessions: WikiChatSession[];
}

function isValidChatMessage(m: unknown): m is WikiChatMessage {
  return (
    Boolean(m) &&
    typeof m === 'object' &&
    typeof (m as WikiChatMessage).id === 'string' &&
    ((m as WikiChatMessage).role === 'user' || (m as WikiChatMessage).role === 'assistant') &&
    typeof (m as WikiChatMessage).text === 'string'
  );
}

export function deriveChatSessionTitle(messages: WikiChatMessage[], fallback = tr('新对话')): string {
  const firstUser = messages.find((m) => m.role === 'user' && m.text.trim());
  if (!firstUser) return fallback;
  const cleaned = firstUser.text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > 22 ? `${cleaned.slice(0, 22)}…` : cleaned;
}

export function summarizeWikiChatSession(session: WikiChatSession): WikiChatSessionSummary {
  const totalTokens = session.messages.reduce((sum, m) => sum + (m.usage?.totalTokens ?? 0), 0);
  return {
    id: session.id,
    title: session.title,
    messageCount: session.messages.length,
    ...(totalTokens > 0 ? { totalTokens } : {}),
    updatedAt: session.updatedAt,
  };
}

export function createEmptyChatSession(title = tr('新对话')): WikiChatSession {
  const now = new Date().toISOString();
  return {
    id: newItemId('cs'),
    title: title.trim() || tr('新对话'),
    createdAt: now,
    updatedAt: now,
    messageCount: 0,
    messages: [],
  };
}

const VALID_CHAT_ENGINES = new Set(['builtin', 'claude-cli', 'codex-cli', 'antigravity-cli']);
const VALID_CHAT_EFFORTS = new Set(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

export function normalizeWikiChatModelSelection(raw: unknown): WikiChatModelSelection | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Partial<WikiChatModelSelection>;
  const engine =
    typeof obj.engine === 'string' && VALID_CHAT_ENGINES.has(obj.engine)
      ? (obj.engine as WikiChatModelSelection['engine'])
      : 'builtin';
  const rawEffort = typeof obj.thinkingEffort === 'string' ? obj.thinkingEffort.trim().toLowerCase() : undefined;
  const thinkingEffort =
    rawEffort !== undefined && VALID_CHAT_EFFORTS.has(rawEffort)
      ? (rawEffort as WikiChatModelSelection['thinkingEffort'])
      : undefined;
  return {
    engine,
    ...(typeof obj.profileId === 'string' && obj.profileId.trim()
      ? { profileId: obj.profileId.trim().slice(0, 128) }
      : {}),
    ...(typeof obj.model === 'string' && obj.model.trim() ? { model: obj.model.trim().slice(0, 160) } : {}),
    ...(thinkingEffort !== undefined ? { thinkingEffort } : {}),
  };
}

function normalizeCliSession(raw: unknown): WikiChatCliSession | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Partial<WikiChatCliSession>;
  if (
    obj.engine !== 'claude-cli' &&
    obj.engine !== 'codex-cli' &&
    obj.engine !== 'antigravity-cli'
  ) {
    return undefined;
  }
  const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId.trim() : '';
  if (!sessionId) return undefined;
  const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : undefined;
  return {
    engine: obj.engine,
    ...(model ? { model } : {}),
    sessionId,
    strictGrounding: obj.strictGrounding !== false,
    ...(obj.webSearch ? { webSearch: true } : {}),
    scopeKey: typeof obj.scopeKey === 'string' ? obj.scopeKey : '111',
    wikiUpdatedAt: typeof obj.wikiUpdatedAt === 'string' ? obj.wikiUpdatedAt : '',
  };
}

function normalizeChatSession(raw: unknown): WikiChatSession | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Partial<WikiChatSession>;
  if (typeof obj.id !== 'string' || !obj.id.trim()) return null;
  const now = new Date().toISOString();
  const messages = Array.isArray(obj.messages)
    ? obj.messages.filter(isValidChatMessage).slice(-MAX_CHAT_MESSAGES)
    : [];
  const createdAt = typeof obj.createdAt === 'string' && obj.createdAt ? obj.createdAt : messages[0]?.createdAt || now;
  const updatedAt =
    typeof obj.updatedAt === 'string' && obj.updatedAt
      ? obj.updatedAt
      : messages[messages.length - 1]?.createdAt || createdAt;
  const title =
    typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : deriveChatSessionTitle(messages);
  const totalTokens = messages.reduce((sum, m) => sum + (m.usage?.totalTokens ?? 0), 0);
  const modelSelection = normalizeWikiChatModelSelection(obj.modelSelection);
  const cliSession = normalizeCliSession(obj.cliSession);
  return {
    id: obj.id.trim(),
    title,
    createdAt,
    updatedAt,
    messageCount: messages.length,
    ...(totalTokens > 0 ? { totalTokens } : {}),
    ...(modelSelection ? { modelSelection } : {}),
    ...(obj.scope && typeof obj.scope === 'object' ? { scope: obj.scope } : {}),
    ...(typeof obj.strictGrounding === 'boolean' ? { strictGrounding: obj.strictGrounding } : {}),
    ...(cliSession ? { cliSession } : {}),
    messages,
  };
}

export async function loadWikiChat(id: string): Promise<WikiChatMessage[]> {
  if (!isSafeWikiId(id)) return [];
  try {
    const raw = JSON.parse(await readFile(wikiChatPath(id), 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(isValidChatMessage).slice(-MAX_CHAT_MESSAGES);
  } catch {
    return [];
  }
}

async function loadWikiChatStoreInternal(
  id: string,
  opts?: { unlocked?: boolean },
): Promise<WikiChatStoreData> {
  if (!isSafeWikiId(id)) {
    const fresh = createEmptyChatSession();
    return { version: 2, activeSessionId: fresh.id, sessions: [fresh] };
  }
  try {
    const raw = JSON.parse(await readFile(wikiChatSessionsPath(id), 'utf8')) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Partial<WikiChatStoreData>;
      const sessions = Array.isArray(obj.sessions)
        ? obj.sessions
            .map(normalizeChatSession)
            .filter((s): s is WikiChatSession => s !== null)
            .slice(-MAX_CHAT_SESSIONS)
        : [];
      if (sessions.length > 0) {
        const activeSessionId = sessions.some((s) => s.id === obj.activeSessionId)
          ? (obj.activeSessionId as string)
          : sessions[sessions.length - 1].id;
        const modelSelection = normalizeWikiChatModelSelection(obj.modelSelection);
        return {
          version: 2,
          activeSessionId,
          ...(modelSelection ? { modelSelection } : {}),
          sessions,
        };
      }
    }
  } catch {
    // Fall through to legacy migration or fresh initialization.
  }

  // Auto-migrate legacy `chat.json` into `chat-sessions.json` seamlessly.
  const legacyMessages = await loadWikiChat(id);
  const now = new Date().toISOString();
  const initialSession: WikiChatSession = {
    id: newItemId('cs'),
    title: legacyMessages.length > 0 ? deriveChatSessionTitle(legacyMessages, tr('历史对话')) : tr('新对话'),
    createdAt: legacyMessages[0]?.createdAt || now,
    updatedAt: legacyMessages[legacyMessages.length - 1]?.createdAt || now,
    messageCount: legacyMessages.length,
    messages: legacyMessages,
  };
  const migrated: WikiChatStoreData = {
    version: 2,
    activeSessionId: initialSession.id,
    sessions: [initialSession],
  };
  if (legacyMessages.length > 0) {
    // When called from inside `serializeWikiWrite` (e.g. `saveWikiDetail`), write directly via the unlocked helper
    // so legacy migration NEVER re-enters `serializeWikiWrite(id)` and deadlocks.
    const persist = opts?.unlocked
      ? saveWikiChatStoreUnlocked(id, migrated)
      : saveWikiChatStore(id, migrated);
    await persist.catch(() => {});
  }
  return migrated;
}

export async function loadWikiChatStore(id: string): Promise<WikiChatStoreData> {
  return loadWikiChatStoreInternal(id, { unlocked: false });
}

const wikiWriteQueues = new Map<string, Promise<unknown>>();

function serializeWikiWrite<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = wikiWriteQueues.get(id) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  wikiWriteQueues.set(id, tail);
  void tail.finally(() => {
    if (wikiWriteQueues.get(id) === tail) wikiWriteQueues.delete(id);
  });
  return next;
}

async function saveWikiChatStoreUnlocked(id: string, data: WikiChatStoreData): Promise<WikiChatStoreData> {
  let sessions = data.sessions.map((s) => {
    const msgs = s.messages.slice(-MAX_CHAT_MESSAGES);
    const totalTokens = msgs.reduce((sum, m) => sum + (m.usage?.totalTokens ?? 0), 0);
    return {
      ...s,
      messageCount: msgs.length,
      ...(totalTokens > 0 ? { totalTokens } : { totalTokens: undefined }),
      messages: msgs,
    };
  });
  if (sessions.length === 0) {
    sessions = [createEmptyChatSession()];
  }
  if (sessions.length > MAX_CHAT_SESSIONS) {
    // Keep the active session plus the most recently updated sessions.
    const active = sessions.find((s) => s.id === data.activeSessionId);
    const others = sessions
      .filter((s) => s.id !== active?.id)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_CHAT_SESSIONS - (active ? 1 : 0));
    sessions = active ? [...others, active] : others;
  }
  const activeSessionId = sessions.some((s) => s.id === data.activeSessionId)
    ? data.activeSessionId
    : sessions[sessions.length - 1].id;
  const normalized: WikiChatStoreData = {
    version: 2,
    activeSessionId,
    ...(data.modelSelection ? { modelSelection: normalizeWikiChatModelSelection(data.modelSelection) } : {}),
    sessions,
  };
  if (!existsSync(path.join(wikiDir(id), 'wiki.json'))) {
    return normalized;
  }
  await writeAtomic(wikiChatSessionsPath(id), JSON.stringify(normalized, null, 2));
  return normalized;
}

export async function saveWikiChatStore(id: string, data: WikiChatStoreData): Promise<WikiChatStoreData> {
  if (!isSafeWikiId(id)) throw new Error(`Invalid wiki id: ${id}`);
  return serializeWikiWrite(id, () => saveWikiChatStoreUnlocked(id, data));
}

export async function saveWikiChat(id: string, messages: WikiChatMessage[]): Promise<WikiChatMessage[]> {
  if (!isSafeWikiId(id)) throw new Error(`Invalid wiki id: ${id}`);
  return serializeWikiWrite(id, async () => {
    const store = await loadWikiChatStoreInternal(id, { unlocked: true });
    const active = store.sessions.find((s) => s.id === store.activeSessionId) ?? store.sessions[0];
    const trimmed = messages.slice(-MAX_CHAT_MESSAGES);
    active.messages = trimmed;
    active.messageCount = trimmed.length;
    active.updatedAt = new Date().toISOString();
    if (matchesMessage(active.title, '新对话') && trimmed.length > 0) {
      active.title = deriveChatSessionTitle(trimmed);
    }
    await saveWikiChatStoreUnlocked(id, store);
    return trimmed;
  });
}

async function writeAtomic(target: string, content: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export function defaultSchemaMarkdown(name: string): string {
  if (uiLocale() === 'en') {
    return `# ${name} · Project knowledge guide

Auro maintains this folder. You can open and edit the Markdown in any text editor.

## Files
- \`raw/\` contains the original sources, voice notes and Q&A snapshots. AI treats it as read-only.
- \`pages/\` contains the editable knowledge pages and Q&A.
- \`index.md\` helps Studio find relevant pages.
- \`log.md\` records imports, merged questions and decisions on conflicting claims.

## Editing rules
1. Keep a \`[Source: file name]\` citation with every figure, customer example and technical commitment.
2. Keep \`pages/stance-and-redlines.md\` within 2,500 characters. Live Q&A uses it for positioning and firm limits.
3. Flag conflicting facts for review before replacing existing values.
4. Merge similar questions, preserve alternative wording, keep the best opening and count each occurrence.
`;
  }
  return `# ${name} · LLM Wiki 维护规约

本目录由 Auro 项目知识库自动维护，兼容任意本地 Markdown 工具（Finder / Obsidian / VS Code）直接阅读与编辑。

## 目录分工
- \`raw/\`：**只读证据层**（原始文档提取文本、口述笔记、答辩实录快照）。AI 永远不修改 \`raw/\`。
- \`pages/\`：**编译知识层**（高信噪比结构化主题页与真题库），由 AI 增量编译维护，用户也可直接手改。
- \`index.md\`：全局目录摘要，供 PPT 创作坊 Agent 快速定位专题页。
- \`log.md\`：追加式演进日志，记录每次资料入库、真题去重合并与口径冲突裁决。

## 四条编译铁律
1. **强制来源标注**：写入 \`pages/*.md\` 的硬数据、客户案例与技术承诺必须保留 \`[来源: 文件名]\`，严禁编造。
2. **常驻红线页精简（≤ 2500 字）**：\`pages/stance-and-redlines.md\` 直接常驻现场答辩 KV 缓存，只保留最高优定位、主张与不可松口底线。
3. **冲突显式挂起**：新旧资料关键数字矛盾时绝不静默覆盖，登记至冲突列表由用户裁决。
4. **真题语义合并**：新答辩问题与已有真题同义时，并入相似问法变体并融合最佳开口定调，累计实战频次。
`;
}

export function defaultPageMarkdown(slug: WikiPageSlug): string {
  const spec = WIKI_PAGE_SPECS.find((p) => p.slug === slug);
  return `# ${spec?.title ?? slug}\n\n${tr(EMPTY_WIKI_PAGE)}\n`;
}

export const isPlaceholderPage = isWikiPagePlaceholder;

export function summarizePageMarkdown(markdown: string): string {
  if (isPlaceholderPage(markdown)) return tr('暂无内容');
  const lines = markdown
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('---'));
  const first = (lines[0] ?? '').replace(/^[-*•]\s*/, '').replace(/\*\*/g, '').trim();
  return first.slice(0, 72) || tr('已编译');
}

export function renderQaBankMarkdown(name: string, qaItems: WikiQaItem[]): string {
  const header = (tr('# {0} · 答辩真题库（共 {1} 条）', name, qaItems.length) + '\n\n');
  if (qaItems.length === 0) {
    return (tr('{0}（尚未沉淀答辩真题。在现场答辩页点击「收入真题库」或场后归档即可自动去重入库。）', header) + '\n');
  }
  const sorted = [...qaItems].sort((a, b) => b.hits - a.hits || b.updatedAt.localeCompare(a.updatedAt));
  const blocks = sorted.map((item, idx) => {
    const lines: string[] = [
      `## ${idx + 1}. [${item.badge || tr('高频真题')}] ${item.question}`,
      tr('- **实战频次**：{0}{1}', item.hits > 0 ? tr('{0} 次', item.hits) : tr('待实战'), item.deckName ? (' ' + tr('· 来源：《{0}》', item.deckName)) : ''),
    ];
    if (item.variants.length > 0) {
      lines.push(tr('- **相似问法**：{0}', item.variants.join(' / ')));
    }
    if (item.lead.trim()) {
      lines.push(tr('- **开口定调**：{0}', item.lead.trim()));
    }
    if (item.items.length > 0) {
      lines.push(tr('- **核心支撑**：'));
      for (const bullet of item.items) {
        lines.push(`  - ${bullet}`);
      }
    }
    if (item.note?.trim()) {
      lines.push(tr('- **配合/底线提醒**：{0}', item.note.trim()));
    }
    return lines.join('\n');
  });
  return `${header}${blocks.join('\n\n')}\n`;
}

export function renderWikiIndexMarkdown(meta: WikiMeta, pages: WikiPageContent[]): string {
  const pageRows = pages.map((p) => {
    const chars = isPlaceholderPage(p.markdown) ? 0 : p.markdown.trim().length;
    return tr('- `{0}` **{1}**（{2} 字）：{3}', p.slug, p.title, chars, p.summary);
  });
  const topQa = [...meta.qaItems]
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 8)
    .map((q) => `- [${q.badge}] ${q.question}${tr('（{0}）', q.hits > 0 ? tr('实战 {0} 次', q.hits) : tr('待实战'))}`);
  return (tr('# {0} · 知识库目录索引\n\n{1}最后更新：{2} ｜ 原始资料：{3} 份 ｜ 答辩真题：{4} 条 ｜ 待裁决冲突：{5} 处\n\n## 结构化页面\n{6}\n\n## 高频答辩真题（Top {7}）\n{8}', meta.name, meta.description ? `> ${meta.description}\n\n` : '', meta.updatedAt, meta.rawSources.length, meta.qaItems.length, meta.conflicts.length, pageRows.join('\n'), topQa.length, topQa.length > 0 ? topQa.join('\n') : tr('（暂无沉淀真题）')) + '\n');
}

export function summarizeWiki(detail: WikiDetail): WikiSummary {
  const activePages = detail.pages.filter((p) => !isPlaceholderPage(p.markdown)).length;
  const stancePage = detail.pages.find((p) => p.slug === 'stance-and-redlines');
  const stanceChars = stancePage && !isPlaceholderPage(stancePage.markdown) ? stancePage.markdown.trim().length : 0;
  return {
    id: detail.id,
    name: detail.name,
    description: detail.description,
    accentColor: detail.accentColor,
    ...(detail.icon ? { icon: detail.icon } : {}),
    ...(detail.pinned ? { pinned: true } : {}),
    ...(detail.archived ? { archived: true } : {}),
    pageCount: activePages,
    rawCount: detail.rawSources.length,
    qaCount: detail.qaItems.length,
    conflictCount: detail.conflicts.length,
    stanceChars,
    updatedAt: detail.updatedAt,
  };
}

export async function createWiki(input: {
  name: string;
  description?: string;
  accentColor?: string;
  icon?: string;
}): Promise<WikiDetail> {
  const id = newWikiId();
  const now = new Date().toISOString();
  const name = input.name.trim() || tr('未命名项目');
  const existingCount = (await readdir(wikiRootDir()).catch(() => [] as string[])).filter(isSafeWikiId).length;
  const accentColor =
    input.accentColor || WIKI_ACCENT_COLORS[existingCount % WIKI_ACCENT_COLORS.length];
  const icon = input.icon?.trim() || undefined;

  const meta: WikiMeta = {
    id,
    name,
    description: (input.description ?? '').trim(),
    accentColor,
    ...(icon ? { icon } : {}),
    createdAt: now,
    updatedAt: now,
    conflicts: [],
    rawSources: [],
    qaItems: [],
  };

  const dir = wikiDir(id);
  await mkdir(path.join(dir, 'pages'), { recursive: true });
  await mkdir(path.join(dir, 'raw', 'docs'), { recursive: true });
  await mkdir(path.join(dir, 'raw', 'notes'), { recursive: true });
  await mkdir(path.join(dir, 'raw', 'sessions'), { recursive: true });

  const pages: WikiPageContent[] = WIKI_PAGE_SPECS.map((spec) => {
    const markdown = defaultPageMarkdown(spec.slug);
    return {
      slug: spec.slug,
      title: spec.title,
      summary: summarizePageMarkdown(markdown),
      markdown,
      updatedAt: now,
    };
  });

  await writeAtomic(wikiSchemaPath(id), defaultSchemaMarkdown(name));
  for (const p of pages) {
    await writeAtomic(wikiPagePath(id, p.slug), p.markdown);
  }
  await writeAtomic(wikiQaMarkdownPath(id), renderQaBankMarkdown(name, []));
  await writeAtomic(wikiIndexPath(id), renderWikiIndexMarkdown(meta, pages));
  await writeAtomic(wikiLogPath(id), (tr('# {0} · 演进日志\n\n- {1} 创建项目知识库', name, now.slice(0, 16).replace('T', ' ')) + '\n'));
  await writeAtomic(path.join(dir, 'wiki.json'), JSON.stringify(meta, null, 2));

  const initialSession = createEmptyChatSession();
  await writeAtomic(
    wikiChatSessionsPath(id),
    JSON.stringify(
      {
        version: 2,
        activeSessionId: initialSession.id,
        sessions: [initialSession],
      } satisfies WikiChatStoreData,
      null,
      2,
    ),
  );
  return {
    ...meta,
    pages,
    logTail: tr('- {0} 创建项目知识库', now.slice(0, 16).replace('T', ' ')),
    chatMessages: [],
    chatSessions: [summarizeWikiChatSession(initialSession)],
    activeChatSessionId: initialSession.id,
  };
}

export async function loadWikiForIndex(id: string): Promise<WikiDetail | null> {
  if (!isSafeWikiId(id)) return null;
  const dir = wikiDir(id);
  let meta: WikiMeta;
  try {
    const raw = JSON.parse(await readFile(path.join(dir, 'wiki.json'), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const parsed = raw as Partial<WikiMeta>;
    if (typeof parsed.id !== 'string' || typeof parsed.name !== 'string') return null;
    meta = {
      ...(parsed as WikiMeta),
      description: typeof parsed.description === 'string' ? parsed.description : '',
      accentColor: typeof parsed.accentColor === 'string' ? parsed.accentColor : '#3b82f6',
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch {
    return null;
  }

  const pages: WikiPageContent[] = await Promise.all(
    WIKI_PAGE_SPECS.map(async (spec) => {
      const md = await readFile(wikiPagePath(id, spec.slug), 'utf8').catch(() => defaultPageMarkdown(spec.slug));
      return {
        slug: spec.slug,
        title: spec.title,
        summary: summarizePageMarkdown(md),
        markdown: md,
        updatedAt: meta.updatedAt,
      };
    }),
  );

  return {
    ...meta,
    conflicts: meta.conflicts ?? [],
    rawSources: meta.rawSources ?? [],
    qaItems: meta.qaItems ?? [],
    pages,
    logTail: '',
    chatMessages: [],
    chatSessions: [],
  };
}

export async function loadWiki(id: string): Promise<WikiDetail | null> {
  const base = await loadWikiForIndex(id);
  if (!base) return null;

  const [logRaw, chatStore] = await Promise.all([
    readFile(wikiLogPath(id), 'utf8').catch(() => ''),
    loadWikiChatStore(id),
  ]);
  const logLines = logRaw
    .split('\n')
    .filter((l) => l.trim().startsWith('- '))
    .slice(-12);

  const activeSession =
    chatStore.sessions.find((s) => s.id === chatStore.activeSessionId) ?? chatStore.sessions[0];
  const chatSessions = [...chatStore.sessions]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(summarizeWikiChatSession);

  return {
    ...base,
    logTail: logLines.join('\n'),
    chatMessages: activeSession?.messages ?? [],
    chatSessions,
    activeChatSessionId: activeSession?.id,
    ...(chatStore.modelSelection ? { chatModelSelection: chatStore.modelSelection } : {}),
  };
}

export async function saveWikiPageHistorySnapshot(
  id: string,
  slug: WikiPageSlug,
  previousMarkdown: string,
  maxSnapshots = 5,
): Promise<string | null> {
  if (!isSafeWikiId(id) || !isValidWikiPageSlug(slug) || isPlaceholderPage(previousMarkdown)) {
    return null;
  }
  const dir = wikiDir(id);
  if (!existsSync(dir)) return null;
  const historyDir = path.join(dir, 'pages', '.history');
  await mkdir(historyDir, { recursive: true });
  const fileName = `${slug}-${Date.now()}-${randomBytes(3).toString('hex')}.md`;
  const target = path.join(historyDir, fileName);
  await writeAtomic(target, previousMarkdown);

  // Enforce bounded retention per slug (keep newest `maxSnapshots`).
  const keep = Math.max(1, Math.floor(maxSnapshots));
  try {
    const entries = (await readdir(historyDir))
      .filter((name) => name.startsWith(`${slug}-`) && name.endsWith('.md'))
      .sort()
      .reverse();
    for (const stale of entries.slice(keep)) {
      await rm(path.join(historyDir, stale), { force: true }).catch(() => {});
    }
  } catch {
    /* ignore retention cleanup errors */
  }
  return target;
}

export async function saveWikiDetail(detail: WikiDetail): Promise<WikiDetail> {
  const dir = wikiDir(detail.id);
  return serializeWikiWrite(detail.id, async () => {
    await mkdir(path.join(dir, 'pages'), { recursive: true });
    const now = new Date().toISOString();
    detail.updatedAt = now;

    // Enforce hard length cap on stance-and-redlines so Coach KV cache stays fast and compact.
    const pages = detail.pages.map((p) => {
      let md = p.markdown;
      if (p.slug === 'stance-and-redlines' && md.length > STANCE_MAX_CHARS) {
        md = tr('{0}\n\n…（已按常驻缓存上限精简）', md.slice(0, STANCE_MAX_CHARS - 24).trimEnd());
      }
      return {
        ...p,
        markdown: md,
        summary: summarizePageMarkdown(md),
        updatedAt: now,
      };
    });

    const meta: WikiMeta = {
      id: detail.id,
      name: detail.name,
      description: detail.description,
      accentColor: detail.accentColor,
      ...(detail.icon ? { icon: detail.icon } : {}),
      ...(detail.pinned ? { pinned: true } : {}),
      ...(detail.archived ? { archived: true } : {}),
      createdAt: detail.createdAt,
      updatedAt: now,
      conflicts: detail.conflicts,
      rawSources: detail.rawSources,
      qaItems: detail.qaItems,
    };

    for (const p of pages) {
      await writeAtomic(wikiPagePath(detail.id, p.slug), p.markdown);
    }
    await writeAtomic(wikiQaMarkdownPath(detail.id), renderQaBankMarkdown(meta.name, meta.qaItems));
    await writeAtomic(wikiIndexPath(detail.id), renderWikiIndexMarkdown(meta, pages));
    await writeAtomic(path.join(dir, 'wiki.json'), JSON.stringify(meta, null, 2));

    const logTail = await readWikiLogTail(detail.id);
    const chatStore = await loadWikiChatStoreInternal(detail.id, { unlocked: true });
    const activeSession =
      chatStore.sessions.find((s) => s.id === chatStore.activeSessionId) ?? chatStore.sessions[0];
    const chatSessions = [...chatStore.sessions]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(summarizeWikiChatSession);

    return {
      ...meta,
      pages,
      logTail,
      chatMessages: activeSession?.messages ?? [],
      chatSessions,
      activeChatSessionId: activeSession?.id,
      ...(chatStore.modelSelection ? { chatModelSelection: chatStore.modelSelection } : {}),
    };
  });
}

export async function readWikiLogTail(id: string): Promise<string> {
  if (!isSafeWikiId(id)) return '';
  const logRaw = await readFile(wikiLogPath(id), 'utf8').catch(() => '');
  return logRaw
    .split('\n')
    .filter((l) => l.trim().startsWith('- '))
    .slice(-12)
    .join('\n');
}

export async function appendWikiLog(id: string, entry: string): Promise<void> {
  if (!isSafeWikiId(id)) return;
  return serializeWikiWrite(id, async () => {
    if (!existsSync(path.join(wikiDir(id), 'wiki.json'))) return;
    const p = wikiLogPath(id);
    const prevContent = await readFile(p, 'utf8').catch(() => (tr('# 演进日志') + '\n\n'));
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const line = `- ${stamp} ${entry.trim()}`;
    const nextContent = `${prevContent.trimEnd()}\n${line}\n`;
    await writeAtomic(p, nextContent);
  });
}

export async function writeWikiRawFile(
  id: string,
  subdir: 'docs' | 'notes' | 'sessions',
  fileName: string,
  content: string,
): Promise<string> {
  const safeBase = fileName.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 64) || 'raw';
  const suffix = randomBytes(3).toString('hex');
  const relPath = path.join('raw', subdir, `${Date.now()}-${suffix}-${safeBase}.md`);
  await writeAtomic(path.join(wikiDir(id), relPath), content);
  return relPath;
}

export async function removeWikiRawFile(id: string, relPath: string): Promise<void> {
  if (!isSafeWikiId(id) || typeof relPath !== 'string' || !relPath.trim()) return;
  const rawBase = path.resolve(wikiDir(id), 'raw');
  const full = path.resolve(wikiDir(id), relPath);
  if (!full.startsWith(rawBase + path.sep)) return;
  let realRawBase: string;
  let realParent: string;
  try {
    realRawBase = realpathSync(rawBase);
    realParent = realpathSync(path.dirname(full));
  } catch {
    return;
  }
  if (realParent !== realRawBase && !realParent.startsWith(realRawBase + path.sep)) {
    return;
  }
  const safeTarget = path.join(realParent, path.basename(full));
  if (!safeTarget.startsWith(realRawBase + path.sep)) return;
  try {
    const lst = lstatSync(safeTarget);
    if (lst.isSymbolicLink()) {
      const realFull = realpathSync(safeTarget);
      if (!realFull.startsWith(realRawBase + path.sep)) return;
    }
  } catch {
    return;
  }
  await rm(safeTarget, { force: true }).catch(() => {});
}

export async function readWikiRawFile(id: string, relPath: string): Promise<string> {
  if (!isSafeWikiId(id) || typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('Invalid raw file path');
  }
  const rawBase = path.resolve(wikiDir(id), 'raw');
  const full = path.resolve(wikiDir(id), relPath);
  if (!full.startsWith(rawBase + path.sep)) throw new Error('Invalid raw file path');
  const realRawBase = await realpath(rawBase);
  const realFull = await realpath(full);
  if (!realFull.startsWith(realRawBase + path.sep)) throw new Error('Invalid raw file path');
  return readFile(realFull, 'utf8');
}

export function resolveWikiRawFilePath(id: string, relPath: string): string | null {
  if (!isSafeWikiId(id) || typeof relPath !== 'string' || !relPath.trim()) return null;
  const rawBase = path.resolve(wikiDir(id), 'raw');
  const full = path.resolve(wikiDir(id), relPath);
  if (!full.startsWith(rawBase + path.sep)) return null;
  try {
    if (existsSync(rawBase)) {
      const realRawBase = realpathSync(rawBase);
      if (existsSync(full)) {
        const realFull = realpathSync(full);
        if (!realFull.startsWith(realRawBase + path.sep)) return null;
        return full;
      }
      // Reject dangling symlinks inside raw/ and verify nearest existing parent stays inside realRawBase.
      try {
        if (lstatSync(full).isSymbolicLink()) return null;
      } catch {
        // Leaf does not exist at all; check nearest existing parent directory.
      }
      let cur = path.dirname(full);
      while (cur.length >= rawBase.length && !existsSync(cur)) {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      if (existsSync(cur)) {
        const realCur = realpathSync(cur);
        if (realCur !== realRawBase && !realCur.startsWith(realRawBase + path.sep)) {
          return null;
        }
      }
    }
  } catch {
    return null;
  }
  return full;
}

export function resolveWikiTargetPath(detail: WikiDetail, target: WikiPathTarget): WikiResolvedPath | null {
  if (!isSafeWikiId(detail.id)) return null;
  switch (target.kind) {
    case 'dir': {
      const p = path.resolve(wikiDir(detail.id));
      return { path: p, label: tr('{0} 知识库目录', detail.name), exists: existsSync(p) };
    }
    case 'index': {
      const p = path.resolve(wikiIndexPath(detail.id));
      return { path: p, label: tr('{0} · 目录索引 (index.md)', detail.name), exists: existsSync(p) };
    }
    case 'schema': {
      const p = path.resolve(wikiSchemaPath(detail.id));
      return { path: p, label: tr('{0} · 结构说明 (SCHEMA.md)', detail.name), exists: existsSync(p) };
    }
    case 'log': {
      const p = path.resolve(wikiLogPath(detail.id));
      return { path: p, label: tr('{0} · 演进日志 (log.md)', detail.name), exists: existsSync(p) };
    }
    case 'qa': {
      const p = path.resolve(wikiQaMarkdownPath(detail.id));
      return { path: p, label: tr('{0} · 答辩真题库 (qa-bank.md)', detail.name), exists: existsSync(p) };
    }
    case 'page': {
      if (!isValidWikiPageSlug(target.slug)) return null;
      const spec = WIKI_PAGE_SPECS.find((s) => s.slug === target.slug);
      const p = path.resolve(wikiPagePath(detail.id, target.slug));
      return { path: p, label: spec ? spec.title : target.slug, exists: existsSync(p) };
    }
    case 'raw': {
      if (typeof target.sourceId !== 'string' || !target.sourceId.trim()) return null;
      const src = detail.rawSources.find((r) => r.id === target.sourceId);
      if (!src) return null;
      const p = resolveWikiRawFilePath(detail.id, src.relPath);
      if (!p) return null;
      return { path: p, label: src.name, exists: existsSync(p) };
    }
    default:
      return null;
  }
}

export function buildWikiAgentAccessInfo(detail: WikiDetail): WikiAgentAccessInfo {
  const rootDir = path.resolve(wikiDir(detail.id));
  const indexPath = path.resolve(wikiIndexPath(detail.id));
  const schemaPath = path.resolve(wikiSchemaPath(detail.id));
  const qaPath = path.resolve(wikiQaMarkdownPath(detail.id));
  const logPath = path.resolve(wikiLogPath(detail.id));
  const pagesDir = path.join(rootDir, 'pages');
  const rawDir = path.join(rootDir, 'raw');

  const pages = detail.pages.map((p) => ({
    slug: p.slug,
    title: p.title,
    path: path.resolve(wikiPagePath(detail.id, p.slug)),
    hasContent: !isPlaceholderPage(p.markdown),
  }));

  const rawSources = detail.rawSources
    .map((src) => {
      const resolved = resolveWikiRawFilePath(detail.id, src.relPath);
      if (!resolved) return null;
      return {
        id: src.id,
        name: src.name,
        kind: src.kind,
        path: resolved,
      };
    })
    .filter((item): item is { id: string; name: string; kind: WikiRawSource['kind']; path: string } => item !== null);

  const pageLines = pages.map(
    (p) => tr('- {0}{1}：`{2}`', p.title, p.hasContent ? '' : tr('（待补充）'), p.path),
  );

  const lines: string[] = [
    tr('请先读取项目知识库「{0}」的本地 Markdown 文件（只读参考，勿直接改写 `raw/` 目录）：', detail.name),
    tr('- 知识库根目录：`{0}`', rootDir),
    tr('- 全局索引（建议首读）：`{0}`', indexPath),
    tr('- 目录结构说明：`{0}`', schemaPath),
    tr('- 知识脉络页面：'),
    ...pageLines.map((l) => `  ${l}`),
    tr('- 答辩真题库（{0} 条）：`{1}`', detail.qaItems.length, qaPath),
    tr('- 原始资料只读归档目录（{0} 份）：`{1}`', rawSources.length, rawDir),
  ];
  if (detail.description?.trim()) {
    lines.splice(1, 0, tr('- 项目简介：{0}', detail.description.trim()));
  }

  return {
    wikiId: detail.id,
    wikiName: detail.name,
    rootDir,
    indexPath,
    schemaPath,
    qaPath,
    logPath,
    pagesDir,
    rawDir,
    pages,
    rawSources,
    agentPrompt: lines.join('\n'),
  };
}

export function compareWikiSummaries(a: WikiSummary, b: WikiSummary): number {
  if (Boolean(a.archived) !== Boolean(b.archived)) return a.archived ? 1 : -1;
  if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
  return (b.updatedAt || '').localeCompare(a.updatedAt || '');
}

export async function listWikisForIndex(): Promise<WikiDetail[]> {
  let ids: string[] = [];
  try {
    ids = await readdir(wikiRootDir());
  } catch {
    return [];
  }
  const loaded = await Promise.all(ids.filter(isSafeWikiId).map(loadWikiForIndex));
  return loaded
    .filter((w): w is WikiDetail => w !== null)
    .sort((a, b) => compareWikiSummaries(summarizeWiki(a), summarizeWiki(b)));
}

export async function loadWikiSummary(id: string): Promise<WikiSummary | null> {
  const detail = await loadWikiForIndex(id);
  return detail ? summarizeWiki(detail) : null;
}

export async function listWikis(): Promise<WikiSummary[]> {
  const loaded = await listWikisForIndex();
  return loaded.map(summarizeWiki).sort(compareWikiSummaries);
}

export async function removeWiki(id: string): Promise<void> {
  const dir = wikiDir(id);
  await serializeWikiWrite(id, async () => {
    if (process.env.WIKI_TEST_ROOT) {
      await rm(dir, { recursive: true, force: true });
      return;
    }
    await shell.trashItem(dir);
  });
}

// ── Fast In-Memory BM25 Indexing & Recall (< 2ms for Live Coach) ──

export interface WikiRecallBundle {
  wikiId: string;
  updatedAt: string;
  contentFingerprint: string;
  rawSourcesFingerprint: string;
  stanceText: string;
  indexMarkdown: string;
  studioPrefix: string;
  pageIndex: PassageIndex;
  qaIndex: PassageIndex;
  qaById: Map<string, WikiQaItem>;
  pageBySlug: Map<WikiPageSlug, WikiPageContent>;
  pageSlugByTitle: Map<string, WikiPageSlug>;
  rawById: Map<string, WikiRawSource>;
  rawIndex?: PassageIndex;
  rawHydratedAt?: string;
  rawHydratedFingerprint?: string;
  conflictById: Map<string, WikiConflictItem>;
  conflictIndex: PassageIndex;
}

export interface WikiChatRetrievalResult {
  hits: WikiRetrievalHit[];
  pageExcerpts: Array<{ slug: WikiPageSlug; title: string; content: string }>;
  rawExcerpts: Array<{ sourceId: string; name: string; content: string }>;
  qaExcerpts: WikiQaItem[];
  conflictExcerpts: WikiConflictItem[];
}

export function buildStudioPrefixFromDetail(detail: WikiDetail, indexMarkdown: string, stanceText: string): string {
  const blocks: string[] = [
    `## 已关联项目知识库目录（可通过 read_wiki_page / search_wiki 按需精读详情）\n${indexMarkdown}`,
  ];
  if (stanceText) {
    blocks.push(`## 项目知识库 · 定位与红线（写作全程遵守）\n${stanceText}`);
  }
  const gapItems = detail.qaItems.filter((q) => isFollowUp(q.badge) || /异议|objection/i.test(q.badge)).slice(0, 6);
  if (gapItems.length > 0) {
    const lines = gapItems.map((q) => `- [${q.badge}] ${q.question}${q.note ? `（${q.note}）` : ''}`);
    blocks.push(
      `## 历次会议沉淀的待补问题与高频质疑（规划新 PPT 大纲时建议优先覆盖回应）\n${lines.join('\n')}`,
    );
  }
  return blocks.join('\n\n');
}

export function computeRawSourcesFingerprint(rawSources: ReadonlyArray<WikiRawSource>): string {
  return rawSources
    .slice(0, MAX_HYDRATED_RAW_SOURCES)
    .map((r) => `${r.id}:${r.relPath}:${r.addedAt}:${r.compiledAt ?? ''}:${r.chars}`)
    .join('|');
}

export function computeWikiPagesFingerprint(
  detail: Pick<WikiDetail, 'updatedAt' | 'pages' | 'qaItems' | 'conflicts' | 'rawSources'>,
): string {
  const hash = createHash('sha1');
  hash.update(detail.updatedAt || '');
  hash.update('\0');
  for (const p of detail.pages) {
    hash.update(p.slug);
    hash.update(':');
    hash.update(p.markdown);
    hash.update('\0');
  }
  hash.update(`qa:${detail.qaItems.length}:`);
  for (const q of detail.qaItems) {
    hash.update(`${q.id}:${q.updatedAt}:${q.question}:${q.badge}\0`);
  }
  hash.update(`cf:${detail.conflicts.length}:`);
  for (const c of detail.conflicts) {
    hash.update(`${c.id}:${c.topic}:${c.incomingClaim}\0`);
  }
  hash.update(`raw:${computeRawSourcesFingerprint(detail.rawSources)}`);
  return hash.digest('hex');
}

export function buildWikiRecallBundle(detail: WikiDetail, prevBundle?: WikiRecallBundle): WikiRecallBundle {
  const stancePage = detail.pages.find((p) => p.slug === 'stance-and-redlines');
  const stanceText =
    stancePage && !isPlaceholderPage(stancePage.markdown) ? stancePage.markdown.trim() : '';

  const pageBySlug = new Map<WikiPageSlug, WikiPageContent>();
  const pageSlugByTitle = new Map<string, WikiPageSlug>();
  const pagePassages: Passage[] = [];
  for (const page of detail.pages) {
    pageBySlug.set(page.slug, page);
    pageSlugByTitle.set(page.title, page.slug);
    if (page.slug === 'stance-and-redlines' || isPlaceholderPage(page.markdown)) continue;
    for (const chunk of splitPassages(page.markdown, 520)) {
      pagePassages.push({ source: page.title, text: chunk });
    }
  }

  const qaById = new Map<string, WikiQaItem>();
  const qaPassages: Passage[] = [];
  for (const item of detail.qaItems) {
    qaById.set(item.id, item);
    const body = [
      `[${item.badge}] ${item.question}`,
      item.variants.length > 0 ? tr('相似问法：{0}', item.variants.join(tr('；'))) : '',
      item.lead ? tr('开口定调：{0}', item.lead) : '',
      item.items.length > 0 ? tr('要点：{0}', item.items.join(tr('；'))) : '',
      item.note ? `提醒：${item.note}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    qaPassages.push({ source: item.id, text: body });
  }

  const rawById = new Map<string, WikiRawSource>();
  for (const src of detail.rawSources) {
    rawById.set(src.id, src);
  }

  const conflictById = new Map<string, WikiConflictItem>();
  const conflictPassages: Passage[] = [];
  for (const c of detail.conflicts) {
    conflictById.set(c.id, c);
    conflictPassages.push({
      source: c.id,
      text: tr('{0}\n原口径（{1}）：{2}\n新口径（{3}）：{4}', c.topic, c.existingSource, c.existingClaim, c.incomingSource, c.incomingClaim),
    });
  }

  const indexMarkdown = renderWikiIndexMarkdown(detail, detail.pages);
  const contentFingerprint = computeWikiPagesFingerprint(detail);
  const rawSourcesFingerprint = computeRawSourcesFingerprint(detail.rawSources);
  const preservedRaw =
    prevBundle?.rawIndex && prevBundle.rawHydratedFingerprint === rawSourcesFingerprint
      ? {
          rawIndex: prevBundle.rawIndex,
          rawHydratedAt: prevBundle.rawHydratedAt,
          rawHydratedFingerprint: prevBundle.rawHydratedFingerprint,
        }
      : {};

  return {
    wikiId: detail.id,
    updatedAt: detail.updatedAt,
    contentFingerprint,
    rawSourcesFingerprint,
    stanceText,
    indexMarkdown,
    studioPrefix: buildStudioPrefixFromDetail(detail, indexMarkdown, stanceText),
    pageIndex: indexPassages(pagePassages),
    qaIndex: indexPassages(qaPassages),
    qaById,
    pageBySlug,
    pageSlugByTitle,
    rawById,
    ...preservedRaw,
    conflictById,
    conflictIndex: indexPassages(conflictPassages),
  };
}

const MAX_HYDRATED_RAW_SOURCES = 24;
const MAX_RAW_CHARS_PER_SOURCE = 24_000;

/** Lazily index raw source passage chunks in memory for BM25 project chat retrieval. */
export async function hydrateWikiRecallRawIndex(
  bundle: WikiRecallBundle,
  detail: WikiDetail,
): Promise<WikiRecallBundle> {
  const fingerprint = computeRawSourcesFingerprint(detail.rawSources);
  if (bundle.rawIndex && bundle.rawHydratedFingerprint === fingerprint) {
    return bundle;
  }
  const rawPassages: Passage[] = [];
  const targets = detail.rawSources.slice(0, MAX_HYDRATED_RAW_SOURCES);
  await Promise.all(
    targets.map(async (src) => {
      const content = await readWikiRawFile(detail.id, src.relPath).catch(() => '');
      const clean = content.trim().slice(0, MAX_RAW_CHARS_PER_SOURCE);
      if (clean) {
        const chunks = splitPassages(clean, 560);
        chunks.forEach((chunk, idx) => {
          const text = idx === 0 ? `【${src.name}】${src.summary ? ` ${src.summary}\n` : '\n'}${chunk}` : chunk;
          rawPassages.push({ source: src.id, text });
        });
      } else if (src.summary?.trim()) {
        rawPassages.push({ source: src.id, text: `【${src.name}】${src.summary.trim()}` });
      }
    }),
  );
  bundle.rawIndex = indexPassages(rawPassages);
  bundle.rawHydratedAt = detail.updatedAt;
  bundle.rawHydratedFingerprint = fingerprint;
  bundle.rawSourcesFingerprint = fingerprint;
  return bundle;
}

function compactSnippet(text: string, maxLen = 110): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen)}…` : flat;
}

/** Deterministic sub-5ms BM25 retrieval across wiki pages, raw document chunks, Q&A bank, and unresolved conflicts. */
export function searchWikiForChat(
  bundle: WikiRecallBundle,
  detail: WikiDetail,
  query: string,
  scope: WikiChatScope = {},
  opts: { maxPages?: number; maxRaw?: number; maxQa?: number; maxConflicts?: number } = {},
): WikiChatRetrievalResult {
  const useWiki = scope.wiki !== false;
  const useRaw = scope.raw !== false;
  const useQa = scope.qa !== false;
  const maxPages = opts.maxPages ?? 4;
  const maxRaw = opts.maxRaw ?? 4;
  const maxQa = opts.maxQa ?? 4;
  const maxConflicts = opts.maxConflicts ?? 3;
  const q = query.trim();

  const hits: WikiRetrievalHit[] = [];
  const pageExcerpts: Array<{ slug: WikiPageSlug; title: string; content: string }> = [];
  const rawExcerpts: Array<{ sourceId: string; name: string; content: string }> = [];
  const qaExcerpts: WikiQaItem[] = [];
  const conflictExcerpts: WikiConflictItem[] = [];
  let stanceHit: WikiRetrievalHit | null = null;

  if (useWiki) {
    const stancePage = bundle.pageBySlug.get('stance-and-redlines');
    const seenSlugs = new Set<WikiPageSlug>();
    if (stancePage && !isPlaceholderPage(stancePage.markdown)) {
      seenSlugs.add('stance-and-redlines');
      stanceHit = {
        kind: 'page',
        id: 'stance-and-redlines',
        label: stancePage.title,
        snippet: compactSnippet(stancePage.summary || stancePage.markdown),
      };
    }
    const matchedPages = q ? topPassagesScored(bundle.pageIndex, q, maxPages * 2) : [];
    const groupedBySlug = new Map<WikiPageSlug, { title: string; snippets: string[]; topScore: number }>();
    for (const m of matchedPages) {
      const slug = bundle.pageSlugByTitle.get(m.passage.source);
      if (!slug) continue;
      let entry = groupedBySlug.get(slug);
      if (!entry) {
        if (groupedBySlug.size >= maxPages) continue;
        entry = { title: m.passage.source, snippets: [], topScore: m.score };
        groupedBySlug.set(slug, entry);
      }
      if (entry.snippets.length < 2) {
        entry.snippets.push(m.passage.text);
      }
    }
    for (const [slug, entry] of groupedBySlug) {
      seenSlugs.add(slug);
      const joined = entry.snippets.join('\n\n');
      pageExcerpts.push({ slug, title: entry.title, content: joined.slice(0, 2400) });
      hits.push({
        kind: 'page',
        id: slug,
        label: entry.title,
        snippet: compactSnippet(entry.snippets[0] ?? ''),
        score: entry.topScore,
      });
    }
    // If query was broad (e.g. "总结项目情况") and BM25 hit nothing beyond stance, include summaries/top slices of filled pages.
    if (pageExcerpts.length === 0) {
      for (const page of detail.pages) {
        if (page.slug === 'stance-and-redlines' || isPlaceholderPage(page.markdown)) continue;
        if (pageExcerpts.length >= 3) break;
        pageExcerpts.push({ slug: page.slug, title: page.title, content: page.markdown.slice(0, 1800) });
        if (!seenSlugs.has(page.slug)) {
          seenSlugs.add(page.slug);
          hits.push({
            kind: 'page',
            id: page.slug,
            label: page.title,
            snippet: compactSnippet(page.summary || page.markdown),
          });
        }
      }
    }
  }

  if (useRaw && detail.rawSources.length > 0 && bundle.rawIndex) {
    const matchedRaw = q ? topPassagesScored(bundle.rawIndex, q, maxRaw * 2) : [];
    const groupedRaw = new Map<string, { name: string; chunks: string[]; topScore: number }>();
    for (const m of matchedRaw) {
      const src = bundle.rawById.get(m.passage.source);
      if (!src) continue;
      let entry = groupedRaw.get(src.id);
      if (!entry) {
        if (groupedRaw.size >= maxRaw) continue;
        entry = { name: src.name, chunks: [], topScore: m.score };
        groupedRaw.set(src.id, entry);
      }
      if (entry.chunks.length < 2) {
        entry.chunks.push(m.passage.text);
      }
    }
    for (const [sourceId, entry] of groupedRaw) {
      const joined = entry.chunks.join('\n\n…\n\n');
      rawExcerpts.push({ sourceId, name: entry.name, content: joined.slice(0, 2200) });
      hits.push({
        kind: 'raw',
        id: sourceId,
        label: entry.name,
        snippet: compactSnippet(entry.chunks[0] ?? ''),
        score: entry.topScore,
      });
    }
  }

  if (useQa && detail.qaItems.length > 0) {
    const matchedQa = q ? topPassagesScored(bundle.qaIndex, q, maxQa) : [];
    const seenQa = new Set<string>();
    for (const m of matchedQa) {
      const item = bundle.qaById.get(m.passage.source);
      if (!item || seenQa.has(item.id)) continue;
      seenQa.add(item.id);
      qaExcerpts.push(item);
      hits.push({
        kind: 'qa',
        id: item.id,
        label: item.question,
        snippet: compactSnippet(item.lead || item.items.join(tr('；'))),
        score: m.score,
      });
    }
    // Always surface top high-frequency / gap QAs if BM25 found none and query asks broadly about QA/gaps.
    if (qaExcerpts.length === 0 && /真题|问题|质疑|异议|待补|追问|答辩|演练|question|objection|Q&A|follow[- ]?up|rehears/i.test(q)) {
      for (const item of detail.qaItems.slice(0, Math.min(3, maxQa))) {
        qaExcerpts.push(item);
        hits.push({
          kind: 'qa',
          id: item.id,
          label: item.question,
          snippet: compactSnippet(item.lead || item.items.join(tr('；'))),
        });
      }
    }
  }

  if (useWiki && detail.conflicts.length > 0) {
    const matchedConflicts = q ? topPassagesScored(bundle.conflictIndex, q, maxConflicts) : [];
    const seenConflict = new Set<string>();
    for (const m of matchedConflicts) {
      const item = bundle.conflictById.get(m.passage.source);
      if (!item || seenConflict.has(item.id)) continue;
      seenConflict.add(item.id);
      conflictExcerpts.push(item);
      hits.push({
        kind: 'conflict',
        id: item.id,
        label: item.topic,
        snippet: compactSnippet(`${item.existingClaim} vs ${item.incomingClaim}`),
        score: m.score,
      });
    }
    // If there are unresolved conflicts and none matched directly, still expose up to 2 most recent when asked about conflicts/redlines or when small count.
    if (conflictExcerpts.length === 0 && (detail.conflicts.length <= 3 || /冲突|口径|矛盾|红线|核查|风险|conflict|claim|risk|limit/i.test(q))) {
      for (const item of detail.conflicts.slice(0, Math.min(2, maxConflicts))) {
        conflictExcerpts.push(item);
        hits.push({
          kind: 'conflict',
          id: item.id,
          label: item.topic,
          snippet: compactSnippet(`${item.existingClaim} vs ${item.incomingClaim}`),
        });
      }
    }
  }

  if (stanceHit) {
    hits.push(stanceHit);
  }

  const orderedHits = hits
    .map((hit, idx) => ({
      hit,
      idx,
      score: typeof hit.score === 'number' && Number.isFinite(hit.score) && hit.score > 0 ? hit.score : 0,
    }))
    .sort((a, b) => {
      const aScored = a.score > 0 ? 1 : 0;
      const bScored = b.score > 0 ? 1 : 0;
      if (aScored !== bScored) return bScored - aScored;
      if (a.score !== b.score) return b.score - a.score;
      return a.idx - b.idx;
    })
    .map((entry) => entry.hit);

  return { hits: orderedHits, pageExcerpts, rawExcerpts, qaExcerpts, conflictExcerpts };
}

export function recallFromWikiBundle(
  bundle: WikiRecallBundle,
  query: string,
  opts: { maxQa?: number; maxPages?: number; maxChars?: number } = {},
): { stanceBlock: string; recalledBlock: string; matchedQa: WikiQaItem[] } {
  const maxQa = opts.maxQa ?? 3;
  const maxPages = opts.maxPages ?? 4;
  const maxChars = opts.maxChars ?? 6000;

  const stanceBlock = bundle.stanceText
    ? `## 项目知识库 · 定位与红线（高优先级遵守）\n${bundle.stanceText}`
    : '';

  const q = query.trim();
  if (!q) {
    return { stanceBlock, recalledBlock: '', matchedQa: [] };
  }

  const matchedQaPassages = topPassages(bundle.qaIndex, q, maxQa);
  const matchedQa = matchedQaPassages
    .map((p) => bundle.qaById.get(p.source))
    .filter((item): item is WikiQaItem => Boolean(item));
  const matchedPagePassages = topPassages(bundle.pageIndex, q, maxPages);

  const sections: string[] = [];
  if (matchedQa.length > 0) {
    const qaLines = matchedQa.map((item) => {
      const parts = [
        `### 真题命中 [${item.badge}] ${item.question}（${item.hits > 0 ? `历史实战 ${item.hits} 次` : tr('待实战')}）`,
        item.lead ? tr('开口定调：{0}', item.lead) : '',
        item.items.length > 0 ? `核心论据：${item.items.join(tr('；'))}` : '',
        item.note ? `底线/配合提醒：${item.note}` : '',
      ].filter(Boolean);
      return parts.join('\n');
    });
    sections.push(`## 项目知识库 · 历史答辩真题参考\n${qaLines.join('\n\n')}`);
  }
  if (matchedPagePassages.length > 0) {
    const pageLines = matchedPagePassages.map((p) => `### 《${p.source}》\n${p.text}`);
    sections.push(`## 项目知识库 · 相关事实与口径\n${pageLines.join('\n\n')}`);
  }

  const combined = sections.join('\n\n');
  const recalledBlock = combined.length > maxChars ? `${combined.slice(0, maxChars)}\n…` : combined;
  return { stanceBlock, recalledBlock, matchedQa };
}

// Fast Chinese bigram Jaccard + token overlap to spot near-duplicate Q&A before archiving.
function bigramSet(text: string): Set<string> {
  const norm = text
    .toLowerCase()
    .replace(/[^\p{Script=Han}a-z0-9]/gu, '');
  const set = new Set<string>();
  if (norm.length <= 2) {
    if (norm) set.add(norm);
    return set;
  }
  for (let i = 0; i < norm.length - 1; i++) {
    set.add(norm.slice(i, i + 2));
  }
  return set;
}

export function questionSimilarity(a: string, b: string): number {
  const sa = bigramSet(a);
  const sb = bigramSet(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let shared = 0;
  for (const g of sa) if (sb.has(g)) shared += 1;
  return (2 * shared) / (sa.size + sb.size);
}

export function detectSimilarQaItems(
  existing: WikiQaItem[],
  questions: string[],
  threshold = 0.42,
): WikiQaSimilarityMatch[] {
  return questions.map((question) => {
    let bestItem: WikiQaItem | null = null;
    let bestScore = 0;
    for (const item of existing) {
      const candidates = [item.question, ...item.variants];
      for (const c of candidates) {
        const s = questionSimilarity(question, c);
        if (s > bestScore) {
          bestScore = s;
          bestItem = item;
        }
      }
    }
    if (bestItem && bestScore >= threshold) {
      return {
        question,
        matchedId: bestItem.id,
        matchedQuestion: bestItem.question,
        score: Number(bestScore.toFixed(2)),
      };
    }
    return { question, matchedId: null, matchedQuestion: null, score: 0 };
  });
}
