import { tr, uiLocale } from './i18n';
import { randomBytes } from 'crypto';
import { app, session, shell } from 'electron';
import { existsSync } from 'fs';
import { lstat, readdir, readFile, rename, rm, writeFile } from 'fs/promises';
import * as path from 'path';
import { customStylesRoot } from './ppt-styles';
import { clearTtsMemoryCache } from './tts-service';
import type {
  StorageCategoryStat,
  StorageCleanupCategory,
  StorageCleanupResult,
  StorageOverview,
} from './types';

const MEETING_AUDIO_RE = /^audio\.(m4a|wav|mp3|aac|mp4|flac|ogg)$/i;
const MEETING_RAW_PCM_RE = /^recording\.(mix|mic|remote)\.pcm$/i;

export interface StorageRoots {
  userData: string;
  ttsCache: string;
  exportDir: string;
  decks: string;
  studio: string;
  meetings: string;
  wikis: string;
  customStyles: string;
  assets: string;
  assetThumbs: string;
}

export interface StorageBusyGuards {
  meetingsBusy?: () => boolean;
  decksBusy?: () => boolean;
  studioBusy?: () => boolean;
  wikisBusy?: () => boolean;
  assetsBusy?: () => boolean;
}

export interface StorageReloadHooks {
  onMeetingsChanged?: () => Promise<void> | void;
  onDecksChanged?: () => Promise<void> | void;
  onStudioChanged?: () => Promise<void> | void;
  onWikisChanged?: () => Promise<void> | void;
  onCustomStylesChanged?: () => Promise<void> | void;
  onAssetsChanged?: () => Promise<void> | void;
}

export interface DataManagerOptions {
  roots?: Partial<StorageRoots>;
  guards?: StorageBusyGuards;
  hooks?: StorageReloadHooks;
  /** Override for tests to avoid touching real macOS Trash / Electron session. */
  trashItem?: (filePath: string) => Promise<void>;
  getHttpCacheSize?: () => Promise<number>;
  clearHttpCache?: () => Promise<void>;
}

export function resolveStorageRoots(override?: Partial<StorageRoots>): StorageRoots {
  let base = '';
  try {
    base = override?.userData || (app && typeof app.getPath === 'function' ? app.getPath('userData') : process.cwd());
  } catch {
    base = override?.userData || process.cwd();
  }
  const assets = override?.assets || process.env.ASSET_LIB_TEST_ROOT || path.join(base, 'assets');
  const assetThumbs = override?.assetThumbs || path.join(assets, 'thumbs');
  return {
    userData: base,
    ttsCache: override?.ttsCache || path.join(base, 'tts-cache'),
    exportDir: override?.exportDir || path.join(base, 'export'),
    decks: override?.decks || process.env.DECK_TEST_ROOT || path.join(base, 'decks'),
    studio: override?.studio || process.env.STUDIO_TEST_ROOT || path.join(base, 'studio'),
    meetings: override?.meetings || process.env.MEETING_TEST_ROOT || path.join(base, 'meetings'),
    wikis: override?.wikis || process.env.WIKI_TEST_ROOT || path.join(base, 'wikis'),
    customStyles: override?.customStyles || customStylesRoot() || path.join(base, 'ppt-styles'),
    assets,
    assetThumbs,
  };
}

async function countAssetLibraryItems(assetsRoot: string): Promise<number> {
  if (!existsSync(assetsRoot)) return 0;
  try {
    const raw = await readFile(path.join(assetsRoot, 'manifest.json'), 'utf8');
    const parsed = JSON.parse(raw) as { items?: unknown };
    if (Array.isArray(parsed?.items)) return parsed.items.length;
  } catch {
    // Fallback to counting blob files if manifest is missing/unreadable
  }
  const blobsDir = path.join(assetsRoot, 'blobs');
  if (!existsSync(blobsDir)) return 0;
  const buckets = await listChildDirs(blobsDir);
  let count = 0;
  for (const b of buckets) {
    const files = await listRegularFiles(b);
    count += files.filter((f) => !f.full.endsWith('.tmp')).length;
  }
  return count;
}

async function calcPathBytes(target: string): Promise<number> {
  try {
    const st = await lstat(target);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    const entries = await readdir(target);
    let sum = 0;
    for (const name of entries) {
      sum += await calcPathBytes(path.join(target, name));
    }
    return sum;
  } catch {
    return 0;
  }
}

async function listChildDirs(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  try {
    const names = await readdir(root);
    const dirs: string[] = [];
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const full = path.join(root, name);
      try {
        const st = await lstat(full);
        if (st.isDirectory() && !st.isSymbolicLink()) dirs.push(full);
      } catch {
        // skip
      }
    }
    return dirs;
  } catch {
    return [];
  }
}

async function listRegularFiles(root: string): Promise<Array<{ full: string; size: number }>> {
  if (!existsSync(root)) return [];
  try {
    const names = await readdir(root);
    const files: Array<{ full: string; size: number }> = [];
    for (const name of names) {
      if (name.startsWith('.')) continue;
      const full = path.join(root, name);
      try {
        const st = await lstat(full);
        if (st.isFile() && !st.isSymbolicLink()) files.push({ full, size: st.size });
      } catch {
        // skip
      }
    }
    return files;
  } catch {
    return [];
  }
}

async function scanRehearsalFiles(decksRoot: string): Promise<Array<{ full: string; size: number }>> {
  const deckDirs = await listChildDirs(decksRoot);
  const out: Array<{ full: string; size: number }> = [];
  for (const dir of deckDirs) {
    const rDir = path.join(dir, 'rehearsals');
    const files = await listRegularFiles(rDir);
    for (const f of files) {
      if (f.full.endsWith('.json')) out.push(f);
    }
  }
  return out;
}

async function readSessionAudioFileName(meetingDir: string): Promise<string | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(meetingDir, 'session.json'), 'utf8')) as {
      audioFileName?: unknown;
    };
    if (typeof raw?.audioFileName !== 'string') return null;
    const trimmed = raw.audioFileName.trim();
    if (!trimmed) return null;
    const base = path.basename(trimmed);
    return base === trimmed && !base.startsWith('.') ? base : null;
  } catch {
    return null;
  }
}

async function scanMeetingAudioFiles(meetingsRoot: string): Promise<Array<{ meetingDir: string; audioPath: string; size: number }>> {
  const dirs = await listChildDirs(meetingsRoot);
  const out: Array<{ meetingDir: string; audioPath: string; size: number }> = [];
  for (const dir of dirs) {
    const [files, customAudioName] = await Promise.all([listRegularFiles(dir), readSessionAudioFileName(dir)]);
    for (const f of files) {
      const base = path.basename(f.full);
      if (
        MEETING_AUDIO_RE.test(base) ||
        MEETING_RAW_PCM_RE.test(base) ||
        (customAudioName !== null && base === customAudioName)
      ) {
        out.push({ meetingDir: dir, audioPath: f.full, size: f.size });
      }
    }
  }
  return out;
}

async function defaultGetHttpCacheSize(): Promise<number> {
  try {
    if (session?.defaultSession && typeof session.defaultSession.getCacheSize === 'function') {
      return await session.defaultSession.getCacheSize();
    }
  } catch {
    // Non-Electron runtime
  }
  return 0;
}

async function defaultClearHttpCache(): Promise<void> {
  try {
    if (session?.defaultSession && typeof session.defaultSession.clearCache === 'function') {
      await session.defaultSession.clearCache();
    }
  } catch {
    // Non-Electron runtime
  }
}

async function defaultTrashItem(target: string): Promise<void> {
  if (shell && typeof shell.trashItem === 'function') {
    await shell.trashItem(target);
    return;
  }
  await rm(target, { recursive: true, force: true });
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export async function getStorageOverview(options?: DataManagerOptions): Promise<StorageOverview> {
  const roots = resolveStorageRoots(options?.roots);
  const guards = options?.guards ?? {};
  const getHttpCacheSize = options?.getHttpCacheSize ?? defaultGetHttpCacheSize;

  const [
    ttsFiles,
    exportBytes,
    httpCacheBytes,
    assetThumbsBytes,
    assetsRawBytes,
    assetItemCount,
    rehearsalFiles,
    meetingDirs,
    meetingAudios,
    deckDirs,
    studioDirs,
    wikiDirs,
    styleDirs,
  ] = await Promise.all([
    listRegularFiles(roots.ttsCache),
    calcPathBytes(roots.exportDir),
    getHttpCacheSize(),
    calcPathBytes(roots.assetThumbs),
    calcPathBytes(roots.assets),
    countAssetLibraryItems(roots.assets),
    scanRehearsalFiles(roots.decks),
    listChildDirs(roots.meetings),
    scanMeetingAudioFiles(roots.meetings),
    listChildDirs(roots.decks),
    listChildDirs(roots.studio),
    listChildDirs(roots.wikis),
    listChildDirs(roots.customStyles),
  ]);

  const [meetingsBytes, decksBytes, studioBytes, wikisBytes, stylesBytes] = await Promise.all([
    Promise.all(meetingDirs.map(calcPathBytes)).then((arr) => arr.reduce((a, b) => a + b, 0)),
    Promise.all(deckDirs.map(calcPathBytes)).then((arr) => arr.reduce((a, b) => a + b, 0)),
    Promise.all(studioDirs.map(calcPathBytes)).then((arr) => arr.reduce((a, b) => a + b, 0)),
    Promise.all(wikiDirs.map(calcPathBytes)).then((arr) => arr.reduce((a, b) => a + b, 0)),
    Promise.all(styleDirs.map(calcPathBytes)).then((arr) => arr.reduce((a, b) => a + b, 0)),
  ]);

  const thumbsInsideAssets =
    path.resolve(roots.assetThumbs).startsWith(path.resolve(roots.assets) + path.sep);
  const assetLibraryBytes = thumbsInsideAssets
    ? Math.max(0, assetsRawBytes - assetThumbsBytes)
    : assetsRawBytes;

  const ttsBytes = ttsFiles.reduce((sum, f) => sum + f.size, 0);
  const appCacheBytes = exportBytes + httpCacheBytes + assetThumbsBytes;
  const rehearsalsBytes = rehearsalFiles.reduce((sum, f) => sum + f.size, 0);
  const meetingAudioBytes = meetingAudios.reduce((sum, f) => sum + f.size, 0);

  const meetingsBlocked = guards.meetingsBusy?.() ? tr('会议正在录制或处理中，请先停止后再清理') : undefined;
  const decksBlocked = guards.decksBusy?.() ? tr('提词卡正在生成中，请先停止后再清理') : undefined;
  const assetsBlocked = guards.assetsBusy?.() ? tr('资源库正在导入或处理素材，请稍后再清理') : undefined;
  const appCacheBlocked = guards.decksBusy?.()
    ? tr('文稿导出或提词卡正在运行中，请先停止后再清理导出缓存')
    : guards.assetsBusy?.()
      ? tr('资源库正在导入素材，请稍后再清理缩略图缓存')
      : undefined;
  const studioBlocked = guards.studioBusy?.() ? tr('PPT 创作坊任务运行中，请先停止后再清理') : undefined;
  const wikisBlocked = guards.wikisBusy?.() ? tr('项目空间正在整理或对话中，请稍后再清理') : undefined;

  const categories: StorageCategoryStat[] = [
    {
      id: 'ttsCache',
      group: 'cache',
      label: tr('语音试听缓存'),
      description: tr('口播稿 TTS 试听生成的本地音频文件；清理后重听时会自动重新合成'),
      bytes: ttsBytes,
      itemCount: ttsFiles.length,
      itemUnit: tr('条音频'),
      usesTrash: false,
    },
    {
      id: 'appCache',
      group: 'cache',
      label: tr('应用与导出缓存'),
      description: tr('浏览器页面渲染缓存、PPT 导出暂存目录与资源库缩略图缓存，随时可安全清空'),
      bytes: appCacheBytes,
      itemCount: appCacheBytes > 0 ? 1 : 0,
      itemUnit: tr('项缓存'),
      usesTrash: false,
      ...(appCacheBlocked ? { blockedReason: appCacheBlocked } : {}),
    },
    {
      id: 'rehearsals',
      group: 'cache',
      label: tr('演练计时记录'),
      description: tr('历次排练计时数据，清理后不影响演示文稿、讲稿和提词卡'),
      bytes: rehearsalsBytes,
      itemCount: rehearsalFiles.length,
      itemUnit: tr('次记录'),
      usesTrash: false,
    },
    {
      id: 'meetingAudio',
      group: 'data',
      label: tr('会议原录音文件（瘦身）'),
      description: tr('仅移走已完成会议的录音文件，100% 保留转写文字、会议纪要与已沉淀记忆'),
      bytes: meetingAudioBytes,
      itemCount: meetingAudios.length,
      itemUnit: tr('段录音'),
      usesTrash: true,
      ...(meetingsBlocked ? { blockedReason: meetingsBlocked } : {}),
    },
    {
      id: 'meetings',
      group: 'data',
      label: tr('全部会议记录'),
      description: tr('包含所有会议的录音、逐字转写与会议纪要（移至废纸篓，可恢复）'),
      bytes: meetingsBytes,
      itemCount: meetingDirs.length,
      itemUnit: tr('场会议'),
      usesTrash: true,
      ...(meetingsBlocked ? { blockedReason: meetingsBlocked } : {}),
    },
    {
      id: 'decks',
      group: 'data',
      label: tr('导入的 PPT / PDF 与提词卡'),
      description: tr('已导入的演示文稿副本、PDF 渲染页与生成的提词卡（移至废纸篓）'),
      bytes: decksBytes,
      itemCount: deckDirs.length,
      itemUnit: tr('份文稿'),
      usesTrash: true,
      ...(decksBlocked ? { blockedReason: decksBlocked } : {}),
    },
    {
      id: 'studio',
      group: 'data',
      label: tr('PPT 创作坊项目'),
      description: tr('创作坊中生成的大纲、幻灯片 HTML、讲稿及配图/视频素材（移至废纸篓）'),
      bytes: studioBytes,
      itemCount: studioDirs.length,
      itemUnit: tr('个项目'),
      usesTrash: true,
      ...(studioBlocked ? { blockedReason: studioBlocked } : {}),
    },
    {
      id: 'wikis',
      group: 'data',
      label: tr('项目空间知识库'),
      description: tr('各项目空间里的参考文档、整理好的知识页与问答库（移至废纸篓）'),
      bytes: wikisBytes,
      itemCount: wikiDirs.length,
      itemUnit: tr('个空间'),
      usesTrash: true,
      ...(wikisBlocked ? { blockedReason: wikisBlocked } : {}),
    },
    {
      id: 'customStyles',
      group: 'data',
      label: tr('自定义 PPT 模板库'),
      description: tr('你导入或提取保存的自定义 PPT 模板与样式资产（移至废纸篓）'),
      bytes: stylesBytes,
      itemCount: styleDirs.length,
      itemUnit: tr('套模板'),
      usesTrash: true,
      ...(studioBlocked ? { blockedReason: studioBlocked } : {}),
    },
    {
      id: 'assetLibrary',
      group: 'data',
      label: tr('PPT 资源库素材'),
      description: tr('全局与各项目空间保存的品牌 Logo、图标、产品截图等可复用素材（移至废纸篓，不影响已有历史 PPT）'),
      bytes: assetLibraryBytes,
      itemCount: assetItemCount,
      itemUnit: tr('项素材'),
      usesTrash: true,
      ...(assetsBlocked ? { blockedReason: assetsBlocked } : {}),
    },
  ];

  if (uiLocale() === 'en') {
    for (const item of categories) {
      if (item.itemCount !== 1) item.itemUnit += 's';
    }
  }

  // Avoid double-counting nested sub-buckets: rehearsals live under decks/, meetingAudio lives under meetings/,
  // and assetThumbs live under assets/ (already accounted inside appCacheBytes and excluded from assetLibraryBytes).
  const totalBytes =
    ttsBytes +
    appCacheBytes +
    meetingsBytes +
    decksBytes +
    studioBytes +
    wikisBytes +
    stylesBytes +
    assetLibraryBytes;
  const cacheBytes = ttsBytes + appCacheBytes + rehearsalsBytes;
  const dataBytes = Math.max(0, totalBytes - cacheBytes);

  return {
    dataDir: roots.userData,
    totalBytes,
    cacheBytes,
    dataBytes,
    categories,
    scannedAt: Date.now(),
  };
}

async function stripAudioFlagInSessionJson(meetingDir: string): Promise<void> {
  const jsonPath = path.join(meetingDir, 'session.json');
  try {
    const raw = JSON.parse(await readFile(jsonPath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return;
    raw.hasAudio = false;
    raw.audioFileName = null;
    raw.audioUrl = null;
    const tmp = `${jsonPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(raw, null, 2), 'utf8');
      await rename(tmp, jsonPath);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  } catch {
    // Non-fatal if session.json is missing or corrupt
  }
}

async function runSingleCleanup(
  category: StorageCleanupCategory,
  roots: StorageRoots,
  options?: DataManagerOptions,
  internal?: { skipExportDirWhenBusy?: boolean; skipAssetThumbsWhenBusy?: boolean },
): Promise<{ freedBytes: number; removedCount: number; detail: string }> {
  const guards = options?.guards ?? {};
  const hooks = options?.hooks ?? {};
  const trash = options?.trashItem ?? defaultTrashItem;
  const getHttpCacheSize = options?.getHttpCacheSize ?? defaultGetHttpCacheSize;
  const clearHttpCache = options?.clearHttpCache ?? defaultClearHttpCache;

  if (category === 'ttsCache') {
    const files = await listRegularFiles(roots.ttsCache);
    let freed = 0;
    let removed = 0;
    for (const f of files) {
      try {
        await rm(f.full, { force: true });
        freed += f.size;
        removed += 1;
      } catch {
        // skip locked file
      }
    }
    clearTtsMemoryCache();
    return {
      freedBytes: freed,
      removedCount: removed,
      detail: removed > 0 ? tr('已清理 {0} 条语音试听缓存，释放 {1}', removed, formatBytesCompact(freed)) : tr('语音试听缓存已是空的'),
    };
  }

  if (category === 'appCache') {
    const decksBusy = Boolean(guards.decksBusy?.());
    const assetsBusy = Boolean(guards.assetsBusy?.());
    if (decksBusy && !internal?.skipExportDirWhenBusy) {
      throw new Error(tr('文稿导出或提词卡正在运行中，请先停止后再清理导出缓存'));
    }
    if (assetsBusy && !internal?.skipAssetThumbsWhenBusy) {
      throw new Error(tr('资源库正在导入素材，请稍后再清理缩略图缓存'));
    }
    const httpBytes = await getHttpCacheSize();
    await clearHttpCache();
    let exportBytes = 0;
    if (!decksBusy && existsSync(roots.exportDir)) {
      exportBytes = await calcPathBytes(roots.exportDir);
      const entries = await readdir(roots.exportDir).catch(() => []);
      for (const name of entries) {
        await rm(path.join(roots.exportDir, name), { recursive: true, force: true }).catch(() => {});
      }
    }
    let thumbBytes = 0;
    if (!assetsBusy && existsSync(roots.assetThumbs)) {
      thumbBytes = await calcPathBytes(roots.assetThumbs);
      const entries = await readdir(roots.assetThumbs).catch(() => []);
      for (const name of entries) {
        await rm(path.join(roots.assetThumbs, name), { recursive: true, force: true }).catch(() => {});
      }
    }
    const freed = httpBytes + exportBytes + thumbBytes;
    return {
      freedBytes: freed,
      removedCount: freed > 0 ? 1 : 0,
      detail: freed > 0 ? tr('已清理应用、导出与缩略图缓存，释放 {0}', formatBytesCompact(freed)) : tr('应用与导出缓存已是空的'),
    };
  }

  if (category === 'rehearsals') {
    const files = await scanRehearsalFiles(roots.decks);
    let freed = 0;
    let removed = 0;
    for (const f of files) {
      try {
        await rm(f.full, { force: true });
        freed += f.size;
        removed += 1;
      } catch {
        // skip
      }
    }
    return {
      freedBytes: freed,
      removedCount: removed,
      detail: removed > 0 ? tr('已清理 {0} 条演练计时记录，释放 {1}', removed, formatBytesCompact(freed)) : tr('暂无演练计时记录'),
    };
  }

  if (category === 'meetingAudio') {
    if (guards.meetingsBusy?.()) {
      throw new Error(tr('当前有会议正在录制或处理中，请先停止后再清理录音文件'));
    }
    const audios = await scanMeetingAudioFiles(roots.meetings);
    const byDir = new Map<string, typeof audios>();
    for (const item of audios) {
      const list = byDir.get(item.meetingDir);
      if (list) list.push(item);
      else byDir.set(item.meetingDir, [item]);
    }
    let freed = 0;
    let removed = 0;
    try {
      for (const [dir, items] of byDir) {
        for (const item of items) {
          await trash(item.audioPath);
          freed += item.size;
          removed += 1;
        }
        await stripAudioFlagInSessionJson(dir);
      }
    } finally {
      if (removed > 0) await hooks.onMeetingsChanged?.();
    }
    return {
      freedBytes: freed,
      removedCount: removed,
      detail:
        removed > 0
          ? tr('已将 {0} 段会议原录音移至废纸篓（保留转写与纪要），释放 {1}', removed, formatBytesCompact(freed))
          : tr('暂无可清理的会议录音文件'),
    };
  }

  if (category === 'meetings') {
    if (guards.meetingsBusy?.()) {
      throw new Error(tr('当前有会议正在录制或处理中，请先停止后再清理'));
    }
    const dirs = await listChildDirs(roots.meetings);
    let freed = 0;
    let removed = 0;
    try {
      for (const dir of dirs) {
        const sz = await calcPathBytes(dir);
        await trash(dir);
        freed += sz;
        removed += 1;
      }
    } finally {
      if (removed > 0) await hooks.onMeetingsChanged?.();
    }
    return {
      freedBytes: freed,
      removedCount: removed,
      detail: removed > 0 ? tr('已将 {0} 场会议记录移至废纸篓，释放 {1}', removed, formatBytesCompact(freed)) : tr('暂无会议记录'),
    };
  }

  if (category === 'decks') {
    if (guards.decksBusy?.()) {
      throw new Error(tr('提词卡正在生成中，请先停止后再清理'));
    }
    const dirs = await listChildDirs(roots.decks);
    let freed = 0;
    let removed = 0;
    try {
      for (const dir of dirs) {
        const sz = await calcPathBytes(dir);
        await trash(dir);
        freed += sz;
        removed += 1;
      }
    } finally {
      if (removed > 0) await hooks.onDecksChanged?.();
    }
    return {
      freedBytes: freed,
      removedCount: removed,
      detail: removed > 0 ? tr('已将 {0} 份导入文稿与提词卡移至废纸篓，释放 {1}', removed, formatBytesCompact(freed)) : tr('暂无导入文稿数据'),
    };
  }

  if (category === 'studio') {
    if (guards.studioBusy?.()) {
      throw new Error(tr('PPT 创作坊任务正在运行中，请先停止后再清理'));
    }
    const dirs = await listChildDirs(roots.studio);
    let freed = 0;
    let removed = 0;
    try {
      for (const dir of dirs) {
        const sz = await calcPathBytes(dir);
        await trash(dir);
        freed += sz;
        removed += 1;
      }
    } finally {
      if (removed > 0) await hooks.onStudioChanged?.();
    }
    return {
      freedBytes: freed,
      removedCount: removed,
      detail: removed > 0 ? tr('已将 {0} 个 PPT 创作坊项目移至废纸篓，释放 {1}', removed, formatBytesCompact(freed)) : tr('暂无创作坊项目数据'),
    };
  }

  if (category === 'wikis') {
    if (guards.wikisBusy?.()) {
      throw new Error(tr('项目空间正在整理或对话中，请稍后再清理'));
    }
    const dirs = await listChildDirs(roots.wikis);
    let freed = 0;
    let removed = 0;
    try {
      for (const dir of dirs) {
        const sz = await calcPathBytes(dir);
        await trash(dir);
        freed += sz;
        removed += 1;
      }
    } finally {
      if (removed > 0) await hooks.onWikisChanged?.();
    }
    return {
      freedBytes: freed,
      removedCount: removed,
      detail: removed > 0 ? tr('已将 {0} 个项目空间移至废纸篓，释放 {1}', removed, formatBytesCompact(freed)) : tr('暂无项目空间数据'),
    };
  }

  if (category === 'customStyles') {
    if (guards.studioBusy?.()) {
      throw new Error(tr('PPT 创作坊任务正在运行中，请先停止后再清理自定义模板'));
    }
    const dirs = await listChildDirs(roots.customStyles);
    let freed = 0;
    let removed = 0;
    try {
      for (const dir of dirs) {
        const sz = await calcPathBytes(dir);
        await trash(dir);
        freed += sz;
        removed += 1;
      }
    } finally {
      if (removed > 0) await hooks.onCustomStylesChanged?.();
    }
    return {
      freedBytes: freed,
      removedCount: removed,
      detail: removed > 0 ? tr('已将 {0} 套自定义模板移至废纸篓，释放 {1}', removed, formatBytesCompact(freed)) : tr('暂无自定义模板'),
    };
  }

  if (category === 'assetLibrary') {
    if (guards.assetsBusy?.()) {
      throw new Error(tr('资源库正在导入或处理素材，请稍后再清理'));
    }
    const prevCount = await countAssetLibraryItems(roots.assets);
    const resolvedThumbs = path.resolve(roots.assetThumbs);
    let freed = 0;
    let movedEntries = 0;
    try {
      if (existsSync(roots.assets)) {
        const names = await readdir(roots.assets).catch(() => []);
        for (const name of names) {
          if (name.startsWith('.')) continue;
          const full = path.join(roots.assets, name);
          if (path.resolve(full) === resolvedThumbs) continue;
          const sz = await calcPathBytes(full);
          await trash(full);
          freed += sz;
          movedEntries += 1;
        }
      }
    } finally {
      if (movedEntries > 0) await hooks.onAssetsChanged?.();
    }
    const removedCount = prevCount;
    return {
      freedBytes: freed,
      removedCount,
      detail:
        removedCount > 0
          ? tr('已将 {0} 项 PPT 资源库素材移至废纸篓（不影响已有历史 PPT），释放 {1}', removedCount, formatBytesCompact(freed))
          : freed > 0
            ? tr('已清理空的资源库索引文件，释放 {0}', formatBytesCompact(freed))
            : tr('暂无资源库素材'),
    };
  }

  throw new Error(tr('未知的数据清理分类：{0}', String(category)));
}

export async function clearStorageCategory(
  category: StorageCleanupCategory | 'allCaches',
  options?: DataManagerOptions,
): Promise<StorageCleanupResult> {
  const roots = resolveStorageRoots(options?.roots);
  let freedBytes = 0;
  let removedCount = 0;
  let detail = '';

  if (category === 'allCaches') {
    const r1 = await runSingleCleanup('ttsCache', roots, options);
    const r2 = await runSingleCleanup('appCache', roots, options, {
      skipExportDirWhenBusy: true,
      skipAssetThumbsWhenBusy: true,
    });
    const r3 = await runSingleCleanup('rehearsals', roots, options);
    freedBytes = r1.freedBytes + r2.freedBytes + r3.freedBytes;
    removedCount = r1.removedCount + r2.removedCount + r3.removedCount;
    detail =
      freedBytes > 0 || removedCount > 0
        ? tr('已一键清空全部缓存，共释放 {0}', formatBytesCompact(freedBytes))
        : tr('所有缓存已处于干净状态');
  } else {
    const res = await runSingleCleanup(category, roots, options);
    freedBytes = res.freedBytes;
    removedCount = res.removedCount;
    detail = res.detail;
  }

  const overview = await getStorageOverview(options);
  return {
    category,
    freedBytes,
    removedCount,
    detail,
    overview,
  };
}

export async function openAppDataDirectory(options?: DataManagerOptions): Promise<string> {
  const roots = resolveStorageRoots(options?.roots);
  if (shell && typeof shell.openPath === 'function') {
    const err = await shell.openPath(roots.userData);
    if (err) throw new Error(tr('打开数据目录失败：{0}', err));
  }
  return roots.userData;
}
