import { tr } from './i18n';
import { createHash } from 'crypto';
import { shell } from 'electron';
import { EventEmitter } from 'events';
import { existsSync } from 'fs';
import { mkdir, readFile, rm, stat } from 'fs/promises';
import * as path from 'path';
import {
  exportAssetsToZip,
  importAssetsFromZip,
  type ExportAssetsToZipOptions,
  type ImportAssetsFromZipOptions,
} from './asset-archive';
import {
  analyzeAndNormalizeSvg,
  analyzeRasterPixelMeta,
  assertSafePixelDimensions,
  assetAiCacheAbsPath,
  assetBlobAbsPath,
  assetRecordAiMetaAbsPath,
  assetThumbAbsPath,
  assetsRootDir,
  buildNormalizedInlineSvg,
  computeSvgTintable,
  defaultTrashAssetFile,
  deleteAssetRecordAiMeta,
  deriveAssetDisplayName,
  generateAssetThumbnail,
  isAssetVisibleForWiki,
  isSafeAssetId,
  isSafeSha256,
  isValidAssetKind,
  isValidAssetScope,
  isValidIconColorMode,
  isValidLogoVariant,
  loadAssetManifest,
  logoVariantSlot,
  MAX_ASSET_RASTER_BYTES,
  MAX_ASSET_SVG_BYTES,
  newAssetId,
  normalizeAssetDescription,
  normalizeAssetName,
  normalizeAssetTags,
  normalizeLockedFields,
  readAssetAiCache,
  readAssetAiCacheVisionSummary,
  readRasterDimensions,
  saveAssetManifestUnlocked,
  serializeAssetStoreWrite,
  sniffAssetFormat,
  sweepOrphanBlobsAndTemps,
  toAssetSummary,
  writeAssetAiCacheSemanticMeta,
  writeAssetAiCacheVisionSummary,
  writeAssetBlob,
  writeAssetRecordAiMeta,
  type AssetLibraryManifest,
} from './asset-store';
import {
  applyAiSemanticMetaToRecord,
  AssetVisionQueue,
  resolveDefaultVisionRuntimeConfig,
  type AssetVisionLlmRunner,
  type AssetVisionRuntimeConfig,
} from './asset-vision';
import { loadAllStudioProjects } from './studio-store';
import type {
  AssetAiSemanticMeta,
  AssetBatchUpdatePatch,
  AssetDeleteResult,
  AssetExt,
  AssetImportResult,
  AssetImportSkippedItem,
  AssetIngestBytesPayload,
  AssetInlineSvgResult,
  AssetKind,
  AssetLibraryState,
  AssetLockedField,
  AssetReplaceFileSource,
  AssetScope,
  AssetSummary,
  AssetUpdateMetaPatch,
  AssetUsageRef,
  AssetZipExportResult,
  AssetZipImportResult,
  IconColorMode,
  LibraryAssetRecord,
  LogoVariant,
  StudioMediaVisionSummary,
  StudioProject,
} from './types';
import { isSafeWikiId } from './wiki-store';

export interface AssetLibraryServiceOptions {
  /** Override OS Trash for deterministic tests. */
  trashItem?: (filePath: string) => Promise<void>;
  /** Override Studio project loader for usage scanning in tests. */
  listStudioProjects?: () => Promise<StudioProject[]>;
  /** Optional provider of currently existing wiki IDs for startup orphan reconciliation (return null to skip if wiki init failed). */
  listValidWikiIds?: () => Promise<Set<string> | null>;
  /** Optional idle orphan-sweep delay override (set 0 or negative to disable auto timer). */
  idleSweepDelayMs?: number;
  /** Enable automatic low-priority Tier 1 Vision analysis after ingest (default false until enabled via option or configureVision). */
  enableAutoVision?: boolean;
  /** Dynamic runtime Vision/LLM config provider. */
  visionConfigProvider?: () => AssetVisionRuntimeConfig;
  /** Optional wikiId -> display name resolver for semantic context. */
  resolveWikiName?: (wikiId?: string | null) => string | undefined;
  /** Optional LLM runner override for deterministic unit tests. */
  visionLlmRunner?: AssetVisionLlmRunner;
}

export interface AssetVisionConfigureOptions {
  autoTag?: boolean;
  configProvider?: () => AssetVisionRuntimeConfig;
  resolveWikiName?: (wikiId?: string | null) => string | undefined;
  llmRunner?: AssetVisionLlmRunner;
}

export interface AssetIngestOptions {
  scope?: AssetScope;
  wikiId?: string | null;
  kind?: AssetKind;
  tags?: string[];
  description?: string;
  displayName?: string;
  logoVariant?: LogoVariant;
  iconColorMode?: IconColorMode;
  isBrandDefault?: boolean;
  visionSummary?: StudioMediaVisionSummary;
}

export interface AssetPickFilesOptions {
  scope?: AssetScope;
  wikiId?: string | null;
  defaultKind?: AssetKind;
  tags?: string[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizeScopeAndWiki(
  scopeInput: unknown,
  wikiIdInput: unknown,
): { scope: AssetScope; wikiId: string | null } {
  const scope: AssetScope = scopeInput === 'project' ? 'project' : 'global';
  if (scope === 'global') {
    return { scope: 'global', wikiId: null };
  }
  const rawWiki = typeof wikiIdInput === 'string' ? wikiIdInput.trim() : '';
  if (!rawWiki || !isSafeWikiId(rawWiki)) {
    throw new Error(tr('项目专属素材必须提供有效的项目空间 ID（wikiId）'));
  }
  return { scope: 'project', wikiId: rawWiki };
}

function inferDefaultAssetKind(
  fileName: string,
  ext: AssetExt,
  dims?: { width?: number; height?: number },
): AssetKind {
  if (/logo|院徽|台标|标识|商标|brand/i.test(fileName)) return 'logo';
  if (ext === 'svg') return 'icon';
  if (dims?.width && dims?.height) {
    const maxEdge = Math.max(dims.width, dims.height);
    const ratio = dims.width / dims.height;
    if (maxEdge <= 256 && ratio >= 0.7 && ratio <= 1.45) return 'icon';
    if (ext === 'png' && dims.width >= 600) return 'product';
  }
  return 'photo';
}

function inferDefaultLogoVariant(
  fileName: string,
  recommendedBg?: 'light' | 'dark' | 'any',
): LogoVariant {
  if (/dark[-_]?bg|white|invert|反白|深底|白字|浅色版/i.test(fileName) || recommendedBg === 'dark') {
    return 'dark-bg';
  }
  if (/mark|badge|emblem|徽标|简标/i.test(fileName)) return 'mark';
  if (/light[-_]?bg|浅底|深色版/i.test(fileName)) return 'light-bg';
  return 'default';
}

function decodeIngestBytesPayload(payload: AssetIngestBytesPayload): Buffer {
  if (payload.bytes !== undefined && payload.bytes !== null) {
    const raw = payload.bytes as Uint8Array | ArrayBuffer;
    const buf =
      raw instanceof ArrayBuffer
        ? Buffer.from(raw)
        : Buffer.isBuffer(raw)
          ? raw
          : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (buf.length === 0) throw new Error(tr('素材内容为空'));
    if (buf.length > MAX_ASSET_RASTER_BYTES) {
      throw new Error(tr('素材体积超过 {0} MB 上限', Math.round(MAX_ASSET_RASTER_BYTES / 1048576)));
    }
    return buf;
  }

  if (typeof payload.svgText === 'string' && payload.svgText.trim()) {
    const svgStr = payload.svgText.trim();
    if (Buffer.byteLength(svgStr, 'utf8') > MAX_ASSET_SVG_BYTES) {
      throw new Error(tr('SVG 文件体积超过 {0} MB 安全上限', Math.round(MAX_ASSET_SVG_BYTES / 1048576)));
    }
    return Buffer.from(svgStr, 'utf8');
  }

  if (typeof payload.dataUrl === 'string' && payload.dataUrl.trim()) {
    const raw = payload.dataUrl.trim();
    const b64Match = raw.match(/^data:([^;,]+);base64,(.+)$/i);
    if (b64Match) {
      const clean = b64Match[2].replace(/\s+/g, '');
      const estimated = Math.ceil((clean.length * 3) / 4);
      if (estimated > MAX_ASSET_RASTER_BYTES + 3) {
        throw new Error(tr('素材体积超过 {0} MB 上限', Math.round(MAX_ASSET_RASTER_BYTES / 1048576)));
      }
      const buf = Buffer.from(clean, 'base64');
      if (buf.length === 0) throw new Error(tr('无法解析空图片数据'));
      if (buf.length > MAX_ASSET_RASTER_BYTES) {
        throw new Error(tr('素材体积超过 {0} MB 上限', Math.round(MAX_ASSET_RASTER_BYTES / 1048576)));
      }
      return buf;
    }
    const svgUriMatch = raw.match(/^data:image\/svg\+xml(?:;charset=[^;,]+)?,(.*)$/i);
    if (svgUriMatch) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(svgUriMatch[1]);
      } catch {
        decoded = svgUriMatch[1];
      }
      if (Buffer.byteLength(decoded, 'utf8') > MAX_ASSET_SVG_BYTES) {
        throw new Error(tr('SVG 文件体积超过 {0} MB 安全上限', Math.round(MAX_ASSET_SVG_BYTES / 1048576)));
      }
      return Buffer.from(decoded, 'utf8');
    }
    throw new Error(tr('不支持的 Data URL 格式'));
  }

  throw new Error(tr('缺少素材内容（bytes / dataUrl / svgText）'));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class AssetLibraryService extends EventEmitter {
  private manifest: AssetLibraryManifest = {
    version: 1,
    updatedAt: new Date(0).toISOString(),
    items: [],
  };
  private loaded = false;
  private isShutdown = false;
  private importingCount = 0;
  private analyzingCount = 0;
  private autoVisionEnabled = false;
  private visionConfigProvider: () => AssetVisionRuntimeConfig;
  private resolveWikiNameFn?: (wikiId?: string | null) => string | undefined;
  private visionLlmRunner?: AssetVisionLlmRunner;
  private visionQueue: AssetVisionQueue;
  private idleSweepTimer: ReturnType<typeof setTimeout> | null = null;
  private visionManifestDirty = false;
  private visionManifestFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private visionManifestFlushPromise: Promise<void> | null = null;
  private readonly visionManifestFlushMs = 250;
  private readonly trashItemFn: (filePath: string) => Promise<void>;
  private readonly listStudioProjectsFn?: () => Promise<StudioProject[]>;
  private readonly listValidWikiIdsFn?: () => Promise<Set<string> | null>;
  private readonly idleSweepDelayMs: number;

  constructor(opts?: AssetLibraryServiceOptions) {
    super();
    this.trashItemFn = opts?.trashItem ?? defaultTrashAssetFile;
    this.listStudioProjectsFn = opts?.listStudioProjects;
    this.listValidWikiIdsFn = opts?.listValidWikiIds;
    this.idleSweepDelayMs = opts?.idleSweepDelayMs ?? 15_000;
    this.autoVisionEnabled = Boolean(opts?.enableAutoVision);
    this.visionConfigProvider = opts?.visionConfigProvider ?? resolveDefaultVisionRuntimeConfig;
    this.resolveWikiNameFn = opts?.resolveWikiName;
    this.visionLlmRunner = opts?.visionLlmRunner;
    this.visionQueue = this.createVisionQueue();
  }

  private createVisionQueue(): AssetVisionQueue {
    return new AssetVisionQueue({
      getRecord: (assetId) => this.getRecord(assetId),
      getAllRecordsWithSha: (sha256) => this.manifest.items.filter((item) => item.sha256 === sha256),
      resolveWikiName: (wikiId) => this.resolveWikiNameFn?.(wikiId),
      getConfig: () => {
        const cfg = this.visionConfigProvider();
        return {
          ...cfg,
          enabled: this.autoVisionEnabled && Boolean(cfg.enabled),
        };
      },
      llmRunner: this.visionLlmRunner,
      onQueueBusyChange: (pendingCount) => {
        if (this.analyzingCount !== pendingCount) {
          this.analyzingCount = pendingCount;
          this.emitChanged();
        }
        if (pendingCount === 0 && this.visionManifestDirty) {
          void this.flushVisionManifestSave().catch(() => {});
        }
      },
      onStatusChange: async (assetIds, status, opts) => {
        if (this.isShutdown) return;
        const targetSet = new Set(assetIds);
        const expectedSha = opts?.expectedSha;
        if (status === 'pending') {
          let changed = false;
          for (const item of this.manifest.items) {
            if (!targetSet.has(item.id)) continue;
            if (expectedSha && item.sha256 !== expectedSha) continue;
            if (opts?.skipDone && item.aiStatus === 'done') continue;
            if (item.aiStatus !== 'pending') {
              item.aiStatus = 'pending';
              changed = true;
            }
          }
          if (changed) this.emitChanged();
          return;
        }
        if (status === 'idle' && opts?.onlyIfPending) {
          let changed = false;
          for (const item of this.manifest.items) {
            if (!targetSet.has(item.id)) continue;
            if (expectedSha && item.sha256 !== expectedSha) continue;
            if (item.aiStatus === 'pending') {
              item.aiStatus = 'idle';
              changed = true;
            }
          }
          if (changed) this.emitChanged();
          return;
        }
        const mutated = await serializeAssetStoreWrite(async () => {
          await this.ensureLoaded();
          let changed = false;
          for (const item of this.manifest.items) {
            if (!targetSet.has(item.id)) continue;
            if (expectedSha && item.sha256 !== expectedSha) continue;
            if (item.aiStatus === 'done') continue;
            if (item.aiStatus !== status) {
              item.aiStatus = status;
              changed = true;
            }
          }
          if (changed) {
            this.scheduleVisionManifestFlush();
          }
          return changed;
        });
        if (mutated) this.emitChanged();
      },
      onSemanticMetaReady: async (sha256, meta: AssetAiSemanticMeta, targetAssetIds, opts) => {
        if (this.isShutdown) return;
        const shareable = opts?.shareable !== false;
        const persistCache = shareable && opts?.persistCache !== false;
        const targetSet = new Set(targetAssetIds);
        const resetPendingSet = new Set(opts?.resetPendingIds ?? []);
        const mutated = await serializeAssetStoreWrite(async () => {
          await this.ensureLoaded();
          const hasAnyMatchingRecord = this.manifest.items.some((cur) => cur.sha256 === sha256);
          if (!hasAnyMatchingRecord) {
            return false;
          }
          if (persistCache) {
            await writeAssetAiCacheSemanticMeta(sha256, meta).catch((err) => {
              console.warn('[assets:vision] failed to persist semantic cache:', err);
            });
          }
          const now = new Date().toISOString();
          let changed = false;
          for (let i = 0; i < this.manifest.items.length; i += 1) {
            const cur = this.manifest.items[i];
            if (cur.sha256 !== sha256) continue; // Discard stale result if file was replaced mid-flight
            if (!shareable) {
              if (targetSet.has(cur.id)) {
                await writeAssetRecordAiMeta(cur.id, sha256, meta).catch((err) => {
                  console.warn('[assets:vision] failed to persist per-record semantic meta:', err);
                });
                const merged = applyAiSemanticMetaToRecord(cur, meta);
                merged.updatedAt = now;
                this.manifest.items[i] = merged;
                changed = true;
              } else if (resetPendingSet.has(cur.id) && cur.aiStatus === 'pending') {
                cur.aiStatus = 'idle';
                changed = true;
              }
              continue; // Never broadcast non-shareable fallback
            }
            // Shareable result upgraded/applied: remove any stale per-record fallback file
            await deleteAssetRecordAiMeta(cur.id).catch(() => {});
            const merged = applyAiSemanticMetaToRecord(cur, meta);
            merged.updatedAt = now;
            this.manifest.items[i] = merged;
            changed = true;
          }
          if (changed) {
            this.scheduleVisionManifestFlush();
          }
          return changed;
        });
        if (mutated) this.emitChanged();
      },
    });
  }

  configureVision(opts: AssetVisionConfigureOptions): void {
    const autoTurnedOff = opts.autoTag === false;
    if (opts.autoTag !== undefined) {
      this.autoVisionEnabled = Boolean(opts.autoTag);
    }
    if (opts.configProvider) {
      this.visionConfigProvider = opts.configProvider;
    }
    if (opts.resolveWikiName) {
      this.resolveWikiNameFn = opts.resolveWikiName;
    }
    if (autoTurnedOff) {
      this.visionQueue.cancelAutoJobs();
    }
    if (opts.llmRunner !== undefined) {
      this.visionLlmRunner = opts.llmRunner;
      if (!this.visionQueue.isBusy()) {
        this.visionQueue = this.createVisionQueue();
      }
    }
  }

  private maybeAutoEnqueueVision(assetIds: string[]): void {
    if (this.isShutdown || !this.autoVisionEnabled) return;
    let cfg: AssetVisionRuntimeConfig;
    try {
      cfg = this.visionConfigProvider();
    } catch {
      return;
    }
    if (!cfg.enabled) return;
    const toQueue = assetIds.filter((id) => {
      const rec = this.getRecord(id);
      return Boolean(rec && rec.aiStatus !== 'done');
    });
    if (toQueue.length > 0) {
      void this.visionQueue.enqueue(toQueue, { origin: 'auto' });
    }
  }

  private async persistManifestUnlocked(): Promise<void> {
    this.visionManifestDirty = false;
    if (this.visionManifestFlushTimer) {
      clearTimeout(this.visionManifestFlushTimer);
      this.visionManifestFlushTimer = null;
    }
    await saveAssetManifestUnlocked(this.manifest);
  }

  private scheduleVisionManifestFlush(): void {
    this.visionManifestDirty = true;
    if (this.visionManifestFlushTimer || this.isShutdown) return;
    this.visionManifestFlushTimer = setTimeout(() => {
      this.visionManifestFlushTimer = null;
      void this.flushVisionManifestSave().catch((err) => {
        console.warn('[assets:vision] debounced manifest flush failed:', err);
      });
    }, this.visionManifestFlushMs);
    this.visionManifestFlushTimer.unref?.();
  }

  async flushVisionManifestSave(opts?: { forceDuringShutdown?: boolean }): Promise<void> {
    if (this.visionManifestFlushTimer) {
      clearTimeout(this.visionManifestFlushTimer);
      this.visionManifestFlushTimer = null;
    }
    if (!this.visionManifestDirty) {
      if (this.visionManifestFlushPromise) {
        await this.visionManifestFlushPromise;
      }
      return;
    }
    const task = serializeAssetStoreWrite(async () => {
      if (!this.visionManifestDirty) return;
      if (this.isShutdown && !opts?.forceDuringShutdown) return;
      await this.persistManifestUnlocked();
    });
    this.visionManifestFlushPromise = task;
    try {
      await task;
    } finally {
      if (this.visionManifestFlushPromise === task) {
        this.visionManifestFlushPromise = null;
      }
    }
  }

  isBusy(): boolean {
    return this.importingCount > 0 || this.analyzingCount > 0 || this.visionQueue.isBusy();
  }

  async waitForVisionIdle(): Promise<void> {
    await this.visionQueue.waitForIdle();
    await this.flushVisionManifestSave();
  }

  async init(): Promise<AssetLibraryState> {
    this.manifest = await loadAssetManifest();
    this.loaded = true;

    // Reconcile orphan project-scoped records whose wiki was removed while app was closed.
    // Skip reconciliation when listValidWikiIdsFn returns null (e.g. wiki.init() failed transiently).
    if (this.listValidWikiIdsFn) {
      try {
        const validIds = await this.listValidWikiIdsFn();
        if (validIds !== null) {
          let migrated = false;
          const now = new Date().toISOString();
          for (const item of this.manifest.items) {
            if (item.scope === 'project' && item.wikiId && !validIds.has(item.wikiId)) {
              item.scope = 'global';
              item.wikiId = null;
              if (item.isBrandDefault && this.hasBrandDefaultInSlot('global', null, logoVariantSlot(item.logoVariant), item.id)) {
                item.isBrandDefault = false;
              }
              item.updatedAt = now;
              migrated = true;
            }
          }
          if (migrated) {
            await serializeAssetStoreWrite(() => this.persistManifestUnlocked());
          }
        }
      } catch (err) {
        console.warn('[assets] orphan wiki reconciliation skipped:', err);
      }
    }

    this.scheduleIdleSweep();
    const snapshot = this.getAssetsState();
    this.emitChanged(snapshot);
    return snapshot;
  }

  async reloadFromDisk(): Promise<AssetLibraryState> {
    if (this.isBusy()) return this.getAssetsState();
    await this.flushVisionManifestSave();
    this.manifest = await loadAssetManifest();
    this.loaded = true;
    const snapshot = this.getAssetsState();
    this.emitChanged(snapshot);
    return snapshot;
  }

  async shutdown(): Promise<void> {
    this.isShutdown = true;
    this.visionQueue.stop();
    if (this.idleSweepTimer) {
      clearTimeout(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    if (this.visionManifestFlushTimer) {
      clearTimeout(this.visionManifestFlushTimer);
      this.visionManifestFlushTimer = null;
    }
    if (this.visionManifestDirty || this.visionManifestFlushPromise) {
      await this.flushVisionManifestSave({ forceDuringShutdown: true }).catch((err) => {
        console.warn('[assets] shutdown manifest flush failed:', err);
      });
    }
  }

  private scheduleIdleSweep(): void {
    if (this.idleSweepDelayMs <= 0) return;
    if (this.idleSweepTimer) clearTimeout(this.idleSweepTimer);
    this.idleSweepTimer = setTimeout(() => {
      this.idleSweepTimer = null;
      if (this.isBusy()) return;
      void sweepOrphanBlobsAndTemps({ manifest: this.manifest }).catch((err) => {
        console.warn('[assets] idle orphan sweep failed:', err);
      });
    }, this.idleSweepDelayMs);
    this.idleSweepTimer.unref?.();
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.loaded) {
      this.manifest = await loadAssetManifest();
      this.loaded = true;
    }
  }

  getAssetsState(): AssetLibraryState {
    const assets = [...this.manifest.items]
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
      .map(toAssetSummary);
    return {
      assets,
      busy:
        this.importingCount > 0 || this.analyzingCount > 0
          ? { importing: this.importingCount, analyzing: this.analyzingCount }
          : null,
    };
  }

  state(): AssetLibraryState {
    return this.getAssetsState();
  }

  getRecord(id: string): LibraryAssetRecord | null {
    if (!isSafeAssetId(id)) return null;
    return this.manifest.items.find((item) => item.id === id) ?? null;
  }

  getVisibleRecordsForWiki(wikiId?: string | null): LibraryAssetRecord[] {
    return this.manifest.items.filter((item) => isAssetVisibleForWiki(item, wikiId));
  }

  async cacheVisionSummaryBySha256(
    sha256: string,
    summary: StudioMediaVisionSummary,
  ): Promise<number> {
    if (!isSafeSha256(sha256)) {
      throw new Error(tr('无效的资源哈希（sha256）'));
    }
    const normalizedSummary: StudioMediaVisionSummary = {
      ...summary,
      contentHash: summary.contentHash || sha256.slice(0, 16),
      analyzedAt: summary.analyzedAt || new Date().toISOString(),
    };
    const updatedCount = await serializeAssetStoreWrite(async () => {
      await this.ensureLoaded();
      await writeAssetAiCacheVisionSummary(sha256, normalizedSummary);
      const now = new Date().toISOString();
      let count = 0;
      for (const item of this.manifest.items) {
        if (item.sha256 !== sha256) continue;
        item.visionSummary = normalizedSummary;
        if (normalizedSummary.width && !item.width) item.width = normalizedSummary.width;
        if (normalizedSummary.height && !item.height) item.height = normalizedSummary.height;
        item.updatedAt = now;
        count += 1;
      }
      if (count > 0) {
        await this.persistManifestUnlocked();
      }
      return count;
    });
    if (updatedCount > 0) {
      this.emitChanged();
    }
    return updatedCount;
  }

  async cacheVisionSummary(
    sha256: string,
    summary: StudioMediaVisionSummary,
  ): Promise<number> {
    return this.cacheVisionSummaryBySha256(sha256, summary);
  }

  getSummary(id: string): AssetSummary | null {
    const rec = this.getRecord(id);
    return rec ? toAssetSummary(rec) : null;
  }

  getBlobPath(id: string): string | null {
    const rec = this.getRecord(id);
    if (!rec) return null;
    const abs = assetBlobAbsPath(rec.sha256, rec.ext);
    return existsSync(abs) ? abs : null;
  }

  getBrandDefaults(wikiId?: string | null): { light?: LibraryAssetRecord; dark?: LibraryAssetRecord } {
    const targetWiki = typeof wikiId === 'string' && isSafeWikiId(wikiId) ? wikiId : null;

    const findSlot = (slot: 'light' | 'dark'): LibraryAssetRecord | undefined => {
      if (targetWiki) {
        const proj = this.manifest.items.find(
          (item) =>
            item.kind === 'logo' &&
            item.isBrandDefault &&
            item.scope === 'project' &&
            item.wikiId === targetWiki &&
            logoVariantSlot(item.logoVariant) === slot,
        );
        if (proj) return proj;
      }
      return this.manifest.items.find(
        (item) =>
          item.kind === 'logo' &&
          item.isBrandDefault &&
          item.scope === 'global' &&
          logoVariantSlot(item.logoVariant) === slot,
      );
    };

    return {
      light: findSlot('light'),
      dark: findSlot('dark'),
    };
  }

  getPairedBrandLogo(record: LibraryAssetRecord): LibraryAssetRecord | null {
    if (record.kind !== 'logo') return null;
    const oppositeSlot = logoVariantSlot(record.logoVariant) === 'dark' ? 'light' : 'dark';
    const normWiki = record.scope === 'project' ? (record.wikiId ?? null) : null;
    const exactDefault = this.manifest.items.find(
      (item) =>
        item.id !== record.id &&
        item.kind === 'logo' &&
        item.scope === record.scope &&
        (item.wikiId ?? null) === normWiki &&
        item.isBrandDefault &&
        logoVariantSlot(item.logoVariant) === oppositeSlot,
    );
    return exactDefault ?? null;
  }

  private hasBrandDefaultInSlot(
    scope: AssetScope,
    wikiId: string | null,
    slot: 'light' | 'dark',
    excludeId?: string,
  ): boolean {
    return this.manifest.items.some(
      (item) =>
        item.id !== excludeId &&
        item.kind === 'logo' &&
        item.isBrandDefault &&
        item.scope === scope &&
        (item.wikiId ?? null) === wikiId &&
        logoVariantSlot(item.logoVariant) === slot,
    );
  }

  private clearOtherBrandDefaultsInSlot(
    scope: AssetScope,
    wikiId: string | null,
    slot: 'light' | 'dark',
    keepId: string,
  ): void {
    for (const item of this.manifest.items) {
      if (
        item.id !== keepId &&
        item.kind === 'logo' &&
        item.isBrandDefault &&
        item.scope === scope &&
        (item.wikiId ?? null) === wikiId &&
        logoVariantSlot(item.logoVariant) === slot
      ) {
        item.isBrandDefault = false;
      }
    }
  }

  private emitChanged(snapshot?: AssetLibraryState): void {
    this.emit('changed', snapshot ?? this.getAssetsState());
  }

  private notify(kind: 'success' | 'info' | 'warning' | 'error', text: string): void {
    this.emit('notice', { kind, text });
  }

  private async ingestSingleBufferInternal(
    rawBytes: Buffer,
    rawName: string,
    opts: AssetIngestOptions,
    internalOpts?: { deferManifestSave?: boolean },
  ): Promise<{ record: LibraryAssetRecord; duplicated: boolean }> {
    const { scope, wikiId } = normalizeScopeAndWiki(opts.scope, opts.wikiId);
    const originalFileName = path.basename(String(rawName || 'asset').trim()).slice(0, 180) || 'asset';

    const sniffed = sniffAssetFormat(rawBytes);
    if (!sniffed) {
      throw new Error(tr('不支持的文件格式（仅允许真实 PNG / JPG / WebP / GIF / AVIF / SVG）'));
    }

    const ext = sniffed.ext;
    const mime = sniffed.mime;

    let finalBytes = rawBytes;
    let width: number | undefined;
    let height: number | undefined;
    let aspectRatio: number | undefined;
    let hasAlpha = false;
    let svgMeta: LibraryAssetRecord['svgMeta'];
    let pixelMeta: LibraryAssetRecord['pixelMeta'];

    if (ext === 'svg') {
      if (rawBytes.length > MAX_ASSET_SVG_BYTES) {
        throw new Error(tr('SVG 文件体积超过 {0} MB 安全上限', Math.round(MAX_ASSET_SVG_BYTES / 1048576)));
      }
      const analyzed = analyzeAndNormalizeSvg(rawBytes.toString('utf8'));
      finalBytes = Buffer.from(analyzed.normalizedSvg, 'utf8');
      width = analyzed.width;
      height = analyzed.height;
      aspectRatio = analyzed.aspectRatio;
      hasAlpha = true;
      svgMeta = analyzed.svgMeta;
      pixelMeta = analyzed.pixelMeta;
    } else {
      if (rawBytes.length > MAX_ASSET_RASTER_BYTES) {
        throw new Error(tr('图片体积超过 {0} MB 上限', Math.round(MAX_ASSET_RASTER_BYTES / 1048576)));
      }
      const dims = readRasterDimensions(rawBytes, ext);
      if (!dims && ext !== 'avif') {
        throw new Error(tr('无法解析图片尺寸，文件可能已损坏或格式无效'));
      }
      if (dims) {
        assertSafePixelDimensions(dims.width, dims.height);
        width = dims.width;
        height = dims.height;
        aspectRatio = Number((dims.width / dims.height).toFixed(4));
      }
      pixelMeta = analyzeRasterPixelMeta(rawBytes, ext, width, height);
      hasAlpha = pixelMeta.hasAlpha;
    }

    const sha256 = createHash('sha256').update(finalBytes).digest('hex');

    return serializeAssetStoreWrite(async () => {
      await this.ensureLoaded();

      // Logical deduplication within the same (scope, wikiId)
      const existing = this.manifest.items.find(
        (item) =>
          item.scope === scope &&
          (item.wikiId ?? null) === wikiId &&
          item.sha256 === sha256,
      );
      if (existing) {
        // Ensure physical blob still exists on disk
        await writeAssetBlob(finalBytes, ext, sha256);
        return { record: existing, duplicated: true };
      }

      // Write physical CAS blob (deduped across all scopes)
      await writeAssetBlob(finalBytes, ext, sha256);

      // Generate derived 320px thumbnail when appropriate
      const thumbRelPath = await generateAssetThumbnail(
        finalBytes,
        ext,
        sha256,
        { width, height },
        hasAlpha,
      );

      const kind: AssetKind = isValidAssetKind(opts.kind)
        ? opts.kind
        : inferDefaultAssetKind(originalFileName, ext, { width, height });

      const iconColorMode: IconColorMode | undefined =
        isValidIconColorMode(opts.iconColorMode)
          ? opts.iconColorMode
          : ext === 'svg'
            ? svgMeta?.isMonochrome
              ? 'monochrome'
              : 'multicolor'
            : kind === 'icon'
              ? 'multicolor'
              : undefined;

      const logoVariant: LogoVariant | undefined =
        kind === 'logo'
          ? isValidLogoVariant(opts.logoVariant)
            ? opts.logoVariant
            : inferDefaultLogoVariant(originalFileName, pixelMeta?.recommendedBg)
          : undefined;

      const now = new Date().toISOString();
      const id = newAssetId();
      const displayName = opts.displayName
        ? normalizeAssetName(opts.displayName, deriveAssetDisplayName(originalFileName))
        : deriveAssetDisplayName(originalFileName);
      const cachedEnvelope = await readAssetAiCache(sha256).catch(() => null);
      const cachedVisionSummary = opts.visionSummary ?? cachedEnvelope?.visionSummary ?? undefined;
      const cachedSemanticMeta = cachedEnvelope?.semanticMeta ?? undefined;

      const explicitLocked: AssetLockedField[] = [];
      if (opts.displayName) explicitLocked.push('name');
      if (isValidAssetKind(opts.kind)) explicitLocked.push('kind');
      if (opts.description && opts.description.trim()) explicitLocked.push('description');
      if (opts.tags && opts.tags.length > 0) explicitLocked.push('tags');
      if (isValidLogoVariant(opts.logoVariant)) explicitLocked.push('logoVariant');
      if (isValidIconColorMode(opts.iconColorMode)) explicitLocked.push('iconColorMode');

      let record: LibraryAssetRecord = {
        id,
        name: displayName,
        originalFileName,
        kind,
        scope,
        wikiId,
        tags: normalizeAssetTags(opts.tags),
        description: normalizeAssetDescription(opts.description),
        ...(explicitLocked.length > 0 ? { lockedFields: normalizeLockedFields(explicitLocked) } : {}),
        ...(logoVariant ? { logoVariant } : {}),
        ...(iconColorMode ? { iconColorMode } : {}),
        ...(kind === 'logo' && opts.isBrandDefault ? { isBrandDefault: true } : {}),
        sha256,
        ext,
        mime,
        sizeBytes: finalBytes.length,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(aspectRatio !== undefined ? { aspectRatio } : {}),
        hasAlpha,
        ...(thumbRelPath ? { thumbRelPath } : {}),
        ...(svgMeta ? { svgMeta } : {}),
        ...(pixelMeta ? { pixelMeta } : {}),
        ...(cachedVisionSummary ? { visionSummary: cachedVisionSummary } : {}),
        usageCount: 0,
        createdAt: now,
        updatedAt: now,
      };

      if (cachedSemanticMeta) {
        record = applyAiSemanticMetaToRecord(record, cachedSemanticMeta);
      }

      if (record.isBrandDefault && record.kind === 'logo') {
        this.clearOtherBrandDefaultsInSlot(scope, wikiId, logoVariantSlot(record.logoVariant), record.id);
      }

      this.manifest.items.unshift(record);
      if (!internalOpts?.deferManifestSave) {
        await this.persistManifestUnlocked();
      }
      return { record, duplicated: false };
    });
  }

  async pickFiles(
    filePaths: string[],
    opts?: AssetPickFilesOptions,
  ): Promise<AssetImportResult> {
    return this.ingestPaths(filePaths, {
      scope: opts?.scope,
      wikiId: opts?.wikiId,
      kind: opts?.defaultKind,
      tags: opts?.tags,
    });
  }

  async ingestPaths(
    filePaths: string[],
    opts?: AssetIngestOptions,
  ): Promise<AssetImportResult> {
    const cleanPaths = Array.isArray(filePaths)
      ? filePaths.map((p) => String(p || '').trim()).filter(Boolean)
      : [];
    if (cleanPaths.length === 0) {
      return { added: [], duplicates: [], skipped: [] };
    }

    const added: AssetSummary[] = [];
    const duplicates: AssetSummary[] = [];
    const skipped: AssetImportSkippedItem[] = [];
    let anyAdded = false;

    this.importingCount += cleanPaths.length;
    this.emitChanged();
    try {
      // Validate scope/wikiId upfront
      normalizeScopeAndWiki(opts?.scope, opts?.wikiId);

      for (const fp of cleanPaths) {
        const name = path.basename(fp) || fp;
        try {
          const st = await stat(fp).catch(() => null);
          if (!st || !st.isFile()) {
            skipped.push({ name, reason: tr('找不到文件或不是普通文件') });
            continue;
          }
          if (st.size <= 0) {
            skipped.push({ name, reason: tr('文件内容为空') });
            continue;
          }
          if (st.size > MAX_ASSET_RASTER_BYTES) {
            skipped.push({
              name,
              reason: tr('文件超过 {0} MB 上限', Math.round(MAX_ASSET_RASTER_BYTES / 1048576)),
            });
            continue;
          }
          const rawBytes = await readFile(fp);
          const res = await this.ingestSingleBufferInternal(rawBytes, name, opts ?? {}, {
            deferManifestSave: true,
          });
          const summary = toAssetSummary(res.record);
          if (res.duplicated) duplicates.push(summary);
          else {
            added.push(summary);
            anyAdded = true;
          }
        } catch (err) {
          skipped.push({ name, reason: errorMessage(err) });
        }
      }
    } finally {
      if (anyAdded) {
        await serializeAssetStoreWrite(() => this.persistManifestUnlocked());
      }
      this.importingCount = Math.max(0, this.importingCount - cleanPaths.length);
      this.emitChanged();
    }

    if (added.length > 0) {
      this.maybeAutoEnqueueVision(added.map((a) => a.id));
    }

    return { added, duplicates, skipped };
  }

  async ingestBytes(
    payload: AssetIngestBytesPayload,
    extra?: { visionSummary?: StudioMediaVisionSummary },
  ): Promise<{ asset: AssetSummary; duplicated: boolean }> {
    if (!payload || typeof payload !== 'object') {
      throw new Error(tr('无效的素材导入参数'));
    }
    this.importingCount += 1;
    this.emitChanged();
    let result: { asset: AssetSummary; duplicated: boolean };
    try {
      const rawBytes = decodeIngestBytesPayload(payload);
      const res = await this.ingestSingleBufferInternal(rawBytes, payload.name || 'clipboard-asset', {
        scope: payload.scope,
        wikiId: payload.wikiId,
        kind: payload.kind,
        tags: payload.tags,
        description: payload.description,
        logoVariant: payload.logoVariant,
        iconColorMode: payload.iconColorMode,
        isBrandDefault: payload.isBrandDefault,
        visionSummary: extra?.visionSummary,
      });
      result = { asset: toAssetSummary(res.record), duplicated: res.duplicated };
    } finally {
      this.importingCount = Math.max(0, this.importingCount - 1);
      this.emitChanged();
    }
    if (!result.duplicated) {
      this.maybeAutoEnqueueVision([result.asset.id]);
    }
    return result;
  }

  async updateMeta(id: string, patch: AssetUpdateMetaPatch): Promise<AssetSummary | null> {
    if (!isSafeAssetId(id)) return null;
    const updated = await serializeAssetStoreWrite(async () => {
      await this.ensureLoaded();
      const rec = this.manifest.items.find((item) => item.id === id);
      if (!rec) return null;

      const newlyLocked: AssetLockedField[] = [];
      if (typeof patch.name === 'string') {
        const nextName = normalizeAssetName(patch.name, '');
        if (nextName) {
          rec.name = nextName;
          newlyLocked.push('name');
        }
      }
      if (patch.kind !== undefined && isValidAssetKind(patch.kind)) {
        rec.kind = patch.kind;
        newlyLocked.push('kind');
        if (rec.kind !== 'logo') {
          rec.isBrandDefault = false;
          delete rec.logoVariant;
        } else if (!rec.logoVariant) {
          rec.logoVariant = inferDefaultLogoVariant(rec.originalFileName, rec.pixelMeta?.recommendedBg);
        }
      }
      if (patch.scope !== undefined || patch.wikiId !== undefined) {
        const targetScope = patch.scope !== undefined ? patch.scope : rec.scope;
        const targetWiki = patch.wikiId !== undefined ? patch.wikiId : rec.wikiId;
        const norm = normalizeScopeAndWiki(targetScope, targetWiki);
        rec.scope = norm.scope;
        rec.wikiId = norm.wikiId;
      }
      if (patch.tags !== undefined) {
        rec.tags = normalizeAssetTags(patch.tags);
        newlyLocked.push('tags');
      }
      if (patch.description !== undefined) {
        rec.description = normalizeAssetDescription(patch.description);
        newlyLocked.push('description');
      }
      if (patch.logoVariant !== undefined && rec.kind === 'logo' && isValidLogoVariant(patch.logoVariant)) {
        rec.logoVariant = patch.logoVariant;
        newlyLocked.push('logoVariant');
      }
      if (patch.iconColorMode !== undefined && isValidIconColorMode(patch.iconColorMode)) {
        rec.iconColorMode = patch.iconColorMode;
        newlyLocked.push('iconColorMode');
      }

      if (newlyLocked.length > 0) {
        rec.lockedFields = normalizeLockedFields([...(rec.lockedFields ?? []), ...newlyLocked]);
      }

      // Maintain brand-default slot exclusivity if scope/wiki/variant changed on a brand default
      if (rec.isBrandDefault && rec.kind === 'logo') {
        this.clearOtherBrandDefaultsInSlot(
          rec.scope,
          rec.wikiId ?? null,
          logoVariantSlot(rec.logoVariant),
          rec.id,
        );
      }

      rec.updatedAt = new Date().toISOString();
      await this.persistManifestUnlocked();
      return rec;
    });

    if (updated) {
      this.emitChanged();
      return toAssetSummary(updated);
    }
    return null;
  }

  async batchUpdateMeta(ids: string[], patch: AssetBatchUpdatePatch): Promise<AssetSummary[]> {
    const uniqueIds = [...new Set((Array.isArray(ids) ? ids : []).filter(isSafeAssetId))];
    if (uniqueIds.length === 0 || !patch || typeof patch !== 'object') return [];

    const addTags = patch.addTags !== undefined ? normalizeAssetTags(patch.addTags) : [];
    const removeTagKeys = new Set(
      (Array.isArray(patch.removeTags) ? patch.removeTags : [])
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean),
    );
    const hasScopeChange = patch.scope !== undefined || patch.wikiId !== undefined;
    const normalizedTargetScope = hasScopeChange
      ? normalizeScopeAndWiki(patch.scope ?? 'global', patch.wikiId)
      : null;

    const updatedRecords = await serializeAssetStoreWrite(async () => {
      await this.ensureLoaded();
      const now = new Date().toISOString();
      const updated: LibraryAssetRecord[] = [];

      for (const id of uniqueIds) {
        const rec = this.manifest.items.find((item) => item.id === id);
        if (!rec) continue;
        const newlyLocked: AssetLockedField[] = [];
        let touched = false;

        if (addTags.length > 0 || removeTagKeys.size > 0) {
          const filtered = rec.tags.filter((t) => !removeTagKeys.has(t.toLowerCase()));
          rec.tags = normalizeAssetTags([...filtered, ...addTags]);
          newlyLocked.push('tags');
          touched = true;
        }
        if (patch.kind !== undefined && isValidAssetKind(patch.kind)) {
          rec.kind = patch.kind;
          newlyLocked.push('kind');
          touched = true;
          if (rec.kind !== 'logo') {
            rec.isBrandDefault = false;
            delete rec.logoVariant;
          } else if (!rec.logoVariant) {
            rec.logoVariant = inferDefaultLogoVariant(rec.originalFileName, rec.pixelMeta?.recommendedBg);
          }
        }
        if (normalizedTargetScope) {
          rec.scope = normalizedTargetScope.scope;
          rec.wikiId = normalizedTargetScope.wikiId;
          touched = true;
        }

        if (!touched) continue;
        if (newlyLocked.length > 0) {
          rec.lockedFields = normalizeLockedFields([...(rec.lockedFields ?? []), ...newlyLocked]);
        }
        if (rec.isBrandDefault && rec.kind === 'logo') {
          this.clearOtherBrandDefaultsInSlot(
            rec.scope,
            rec.wikiId ?? null,
            logoVariantSlot(rec.logoVariant),
            rec.id,
          );
        }
        rec.updatedAt = now;
        updated.push(rec);
      }

      if (updated.length > 0) {
        await this.persistManifestUnlocked();
      }
      return updated;
    });

    if (updatedRecords.length > 0) {
      this.emitChanged();
    }
    return updatedRecords.map(toAssetSummary);
  }

  async replaceAssetFile(
    id: string,
    source: AssetReplaceFileSource,
    opts?: { reanalyze?: boolean },
  ): Promise<AssetSummary | null> {
    if (!isSafeAssetId(id)) return null;
    if (!source || typeof source !== 'object') {
      throw new Error(tr('缺少替换素材内容'));
    }

    let rawBytes: Buffer;
    let sourceFileName = (source.name || '').trim();
    if (typeof source.filePath === 'string' && source.filePath.trim()) {
      const fp = source.filePath.trim();
      const st = await stat(fp).catch(() => null);
      if (!st || !st.isFile()) throw new Error(tr('找不到指定的替换文件'));
      if (st.size <= 0) throw new Error(tr('替换文件内容为空'));
      if (st.size > MAX_ASSET_RASTER_BYTES) {
        throw new Error(tr('替换文件超过 {0} MB 上限', Math.round(MAX_ASSET_RASTER_BYTES / 1048576)));
      }
      rawBytes = await readFile(fp);
      if (!sourceFileName) sourceFileName = path.basename(fp);
    } else {
      rawBytes = decodeIngestBytesPayload({
        name: sourceFileName || 'replacement-asset',
        bytes: source.bytes,
        dataUrl: source.dataUrl,
        svgText: source.svgText,
      });
    }

    const sniffed = sniffAssetFormat(rawBytes);
    if (!sniffed) {
      throw new Error(tr('不支持的文件格式（仅允许真实 PNG / JPG / WebP / GIF / AVIF / SVG）'));
    }
    const ext = sniffed.ext;
    const mime = sniffed.mime;

    let finalBytes = rawBytes;
    let width: number | undefined;
    let height: number | undefined;
    let aspectRatio: number | undefined;
    let hasAlpha = false;
    let svgMeta: LibraryAssetRecord['svgMeta'];
    let pixelMeta: LibraryAssetRecord['pixelMeta'];

    if (ext === 'svg') {
      if (rawBytes.length > MAX_ASSET_SVG_BYTES) {
        throw new Error(tr('SVG 文件体积超过 {0} MB 安全上限', Math.round(MAX_ASSET_SVG_BYTES / 1048576)));
      }
      const analyzed = analyzeAndNormalizeSvg(rawBytes.toString('utf8'));
      finalBytes = Buffer.from(analyzed.normalizedSvg, 'utf8');
      width = analyzed.width;
      height = analyzed.height;
      aspectRatio = analyzed.aspectRatio;
      hasAlpha = true;
      svgMeta = analyzed.svgMeta;
      pixelMeta = analyzed.pixelMeta;
    } else {
      if (rawBytes.length > MAX_ASSET_RASTER_BYTES) {
        throw new Error(tr('图片体积超过 {0} MB 上限', Math.round(MAX_ASSET_RASTER_BYTES / 1048576)));
      }
      const dims = readRasterDimensions(rawBytes, ext);
      if (!dims && ext !== 'avif') {
        throw new Error(tr('无法解析图片尺寸，文件可能已损坏或格式无效'));
      }
      if (dims) {
        assertSafePixelDimensions(dims.width, dims.height);
        width = dims.width;
        height = dims.height;
        aspectRatio = Number((dims.width / dims.height).toFixed(4));
      }
      pixelMeta = analyzeRasterPixelMeta(rawBytes, ext, width, height);
      hasAlpha = pixelMeta.hasAlpha;
    }

    const sha256 = createHash('sha256').update(finalBytes).digest('hex');

    let shaChanged = false;
    let previousSha = '';
    const updated = await serializeAssetStoreWrite(async () => {
      await this.ensureLoaded();
      const idx = this.manifest.items.findIndex((item) => item.id === id);
      if (idx < 0) return null;
      const rec = this.manifest.items[idx];
      const oldSha = rec.sha256;
      const oldExt = rec.ext;
      previousSha = oldSha;
      shaChanged = oldSha !== sha256;

      await writeAssetBlob(finalBytes, ext, sha256);
      const thumbRelPath = await generateAssetThumbnail(
        finalBytes,
        ext,
        sha256,
        { width, height },
        hasAlpha,
      );

      const locked = new Set<AssetLockedField>(normalizeLockedFields(rec.lockedFields));
      rec.sha256 = sha256;
      rec.ext = ext;
      rec.mime = mime;
      rec.sizeBytes = finalBytes.length;
      if (sourceFileName) {
        rec.originalFileName = path.basename(sourceFileName).slice(0, 180) || rec.originalFileName;
      }
      if (width !== undefined) rec.width = width;
      else delete rec.width;
      if (height !== undefined) rec.height = height;
      else delete rec.height;
      if (aspectRatio !== undefined) rec.aspectRatio = aspectRatio;
      else delete rec.aspectRatio;
      rec.hasAlpha = hasAlpha;
      if (thumbRelPath) rec.thumbRelPath = thumbRelPath;
      else delete rec.thumbRelPath;
      if (svgMeta) rec.svgMeta = svgMeta;
      else delete rec.svgMeta;
      rec.pixelMeta = pixelMeta;

      if (!locked.has('iconColorMode')) {
        if (ext === 'svg') {
          rec.iconColorMode = svgMeta?.isMonochrome ? 'monochrome' : 'multicolor';
        } else if (rec.kind === 'icon') {
          rec.iconColorMode = 'multicolor';
        } else {
          delete rec.iconColorMode;
        }
      }

      if (shaChanged) {
        // Remove any previous per-record non-shareable AI metadata for the replaced file
        await deleteAssetRecordAiMeta(id).catch(() => {});

        const cached = await readAssetAiCache(sha256).catch(() => null);
        if (cached?.visionSummary) rec.visionSummary = cached.visionSummary;
        else delete rec.visionSummary;

        if (cached?.semanticMeta) {
          const merged = applyAiSemanticMetaToRecord(rec, cached.semanticMeta);
          this.manifest.items[idx] = merged;
        } else {
          delete rec.aiMeta;
          delete rec.aiDescription;
          rec.aiStatus = 'idle';
        }
      }

      this.manifest.items[idx].updatedAt = new Date().toISOString();
      await this.persistManifestUnlocked();

      // Garbage-collect zero-referenced old blob, thumbs, and ai-cache
      if (shaChanged && !this.manifest.items.some((item) => item.sha256 === oldSha)) {
        const oldBlob = assetBlobAbsPath(oldSha, oldExt);
        if (existsSync(oldBlob)) {
          await this.trashItemFn(oldBlob).catch(() => {});
        }
        for (const tExt of ['png', 'jpg'] as const) {
          const oldThumb = assetThumbAbsPath(oldSha, tExt);
          if (existsSync(oldThumb)) {
            await rm(oldThumb, { force: true }).catch(() => {});
          }
        }
        const oldAiCache = assetAiCacheAbsPath(oldSha);
        if (existsSync(oldAiCache)) {
          await rm(oldAiCache, { force: true }).catch(() => {});
        }
      }

      return this.manifest.items[idx];
    });

    if (!updated) return null;
    if (shaChanged && previousSha) {
      this.visionQueue.notifyAssetReplaced(id, previousSha);
    }
    this.emitChanged();

    if (shaChanged && opts?.reanalyze !== false) {
      if (opts?.reanalyze === true) {
        void this.visionQueue.enqueue([id], { origin: 'manual' });
      } else {
        this.maybeAutoEnqueueVision([id]);
      }
    }
    return toAssetSummary(updated);
  }

  async analyzeAssets(
    ids: string[],
    opts?: { force?: boolean; background?: boolean },
  ): Promise<AssetSummary[]> {
    await this.ensureLoaded();
    const validIds = [...new Set((Array.isArray(ids) ? ids : []).filter((id) => isSafeAssetId(id) && Boolean(this.getRecord(id))))];
    if (validIds.length === 0) return [];
    const task = this.visionQueue.enqueue(validIds, { force: Boolean(opts?.force), origin: 'manual' });
    if (!opts?.background) {
      await task;
      await this.flushVisionManifestSave();
    }
    return validIds
      .map((id) => this.getSummary(id))
      .filter((s): s is AssetSummary => Boolean(s));
  }

  async exportAssetZip(
    outPath: string,
    ids?: string[],
    opts?: ExportAssetsToZipOptions,
  ): Promise<AssetZipExportResult> {
    await this.ensureLoaded();
    let targets = this.manifest.items;
    if (Array.isArray(ids) && ids.length > 0) {
      const want = new Set(ids.filter(isSafeAssetId));
      targets = this.manifest.items.filter((item) => want.has(item.id));
    }
    return exportAssetsToZip(targets, outPath, opts);
  }

  async importAssetZip(
    zipPath: string,
    opts?: ImportAssetsFromZipOptions,
  ): Promise<AssetZipImportResult> {
    if (opts?.scope !== undefined || opts?.wikiId !== undefined) {
      normalizeScopeAndWiki(opts.scope, opts.wikiId);
    }
    this.importingCount += 1;
    this.emitChanged();
    let result: AssetZipImportResult;
    let anyAdded = false;
    try {
      result = await importAssetsFromZip(
        zipPath,
        {
          ingestBuffer: async (input) => {
            const res = await this.ingestSingleBufferInternal(
              input.bytes,
              input.fileName,
              {
                scope: input.scope,
                wikiId: input.wikiId,
                kind: input.kind,
                tags: input.tags,
                description: input.description,
                displayName: input.displayName,
                logoVariant: input.logoVariant,
                iconColorMode: input.iconColorMode,
                isBrandDefault: input.isBrandDefault,
              },
              { deferManifestSave: true },
            );
            if (!res.duplicated) anyAdded = true;
            return { asset: toAssetSummary(res.record), duplicated: res.duplicated };
          },
        },
        opts,
      );
    } finally {
      if (anyAdded) {
        await serializeAssetStoreWrite(() => this.persistManifestUnlocked());
      }
      this.importingCount = Math.max(0, this.importingCount - 1);
      this.emitChanged();
    }

    if (result.added.length > 0) {
      this.maybeAutoEnqueueVision(result.added.map((a) => a.id));
    }
    return result;
  }

  async setBrandDefault(id: string, enabled: boolean): Promise<AssetSummary | null> {
    if (!isSafeAssetId(id)) return null;
    const updated = await serializeAssetStoreWrite(async () => {
      await this.ensureLoaded();
      const rec = this.manifest.items.find((item) => item.id === id);
      if (!rec) return null;

      if (enabled) {
        if (rec.kind !== 'logo') {
          throw new Error(tr('仅品牌 Logo 类型素材可设为默认品牌 Logo'));
        }
        if (!rec.logoVariant) {
          rec.logoVariant = inferDefaultLogoVariant(rec.originalFileName, rec.pixelMeta?.recommendedBg);
        }
        const slot = logoVariantSlot(rec.logoVariant);
        this.clearOtherBrandDefaultsInSlot(rec.scope, rec.wikiId ?? null, slot, rec.id);
        rec.isBrandDefault = true;
      } else {
        rec.isBrandDefault = false;
      }

      rec.updatedAt = new Date().toISOString();
      await this.persistManifestUnlocked();
      return rec;
    });

    if (updated) {
      this.emitChanged();
      return toAssetSummary(updated);
    }
    return null;
  }

  async recordUsage(ids: string[]): Promise<void> {
    const valid = [...new Set((ids ?? []).filter(isSafeAssetId))];
    if (valid.length === 0) return;
    let mutated = false;
    await serializeAssetStoreWrite(async () => {
      await this.ensureLoaded();
      const now = new Date().toISOString();
      for (const id of valid) {
        const rec = this.manifest.items.find((item) => item.id === id);
        if (!rec) continue;
        rec.usageCount = (rec.usageCount || 0) + 1;
        rec.lastUsedAt = now;
        mutated = true;
      }
      if (mutated) {
        await this.persistManifestUnlocked();
      }
    });
    if (mutated) {
      this.emitChanged();
    }
  }

  async getUsages(id: string): Promise<AssetUsageRef[]> {
    if (!isSafeAssetId(id)) return [];
    await this.ensureLoaded();

    let projects: StudioProject[] = [];
    if (this.listStudioProjectsFn) {
      projects = await this.listStudioProjectsFn();
    } else {
      projects = await loadAllStudioProjects().catch(() => []);
    }

    const shortId = id.slice(4);
    const libPrefix = `assets/lib-${shortId}-`;
    const attrRe = new RegExp(`\\bdata-asset-id\\s*=\\s*["']${escapeRegExp(id)}["']`, 'i');
    const results: AssetUsageRef[] = [];

    for (const proj of projects) {
      const matchedRelPaths = new Set<string>();
      for (const img of proj.uploadedImages ?? []) {
        if (img.sourceAssetId === id) {
          matchedRelPaths.add(img.assetRelPath);
        }
      }

      const logoRel = (proj.outline?.logoAsset || '').trim();
      const logoDarkRel = (proj.outline?.logoAssetDark || '').trim();
      const asLogo = Boolean(logoRel && (matchedRelPaths.has(logoRel) || logoRel.startsWith(libPrefix)));
      const asLogoDark = Boolean(
        logoDarkRel && (matchedRelPaths.has(logoDarkRel) || logoDarkRel.startsWith(libPrefix)),
      );
      if (asLogo) matchedRelPaths.add(logoRel);
      if (asLogoDark) matchedRelPaths.add(logoDarkRel);

      const slideNumbers: number[] = [];
      (proj.slides ?? []).forEach((slide, idx) => {
        const html = slide.sectionHtml || '';
        if (!html) return;
        let hit = attrRe.test(html) || html.includes(libPrefix);
        if (!hit) {
          for (const rel of matchedRelPaths) {
            if (html.includes(rel)) {
              hit = true;
              break;
            }
          }
        }
        if (hit) slideNumbers.push(idx + 1);
      });

      if (slideNumbers.length > 0 || asLogo || asLogoDark || matchedRelPaths.size > 0) {
        results.push({
          studioId: proj.id,
          studioTitle: proj.title || tr('未命名方案'),
          wikiId: proj.wikiId ?? null,
          slideNumbers,
          ...(asLogo ? { asLogo: true } : {}),
          ...(asLogoDark ? { asLogoDark: true } : {}),
          updatedAt: proj.updatedAt,
        });
      }
    }

    return results.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  async getInlineSvg(
    id: string,
    opts?: { colorMode?: IconColorMode; stripDimensions?: boolean },
  ): Promise<AssetInlineSvgResult | null> {
    if (!isSafeAssetId(id)) return null;
    await this.ensureLoaded();
    const rec = this.manifest.items.find((item) => item.id === id);
    if (!rec || rec.ext !== 'svg') return null;

    const blobPath = assetBlobAbsPath(rec.sha256, 'svg');
    if (!existsSync(blobPath)) return null;
    const rawSvg = await readFile(blobPath, 'utf8');
    const colorMode = opts?.colorMode ?? rec.iconColorMode;
    const built = buildNormalizedInlineSvg(rawSvg, {
      colorMode,
      stripDimensions: opts?.stripDimensions,
    });

    return {
      svg: built.svg,
      viewBox: built.viewBox ?? rec.svgMeta?.viewBox,
      isMonochrome: built.svgMeta.isMonochrome,
      isSimpleVector: built.svgMeta.isSimpleVector,
      svgTintable: computeSvgTintable({
        ext: 'svg',
        iconColorMode: colorMode,
        svgMeta: built.svgMeta,
      }),
    };
  }

  async delete(ids: string[]): Promise<AssetDeleteResult> {
    const uniqueIds = [...new Set((Array.isArray(ids) ? ids : []).filter(isSafeAssetId))];
    if (uniqueIds.length === 0) {
      return { deleted: [], freedBytes: 0 };
    }

    const removedPairs: Array<{ id: string; sha256: string }> = [];
    const result = await serializeAssetStoreWrite(async () => {
      await this.ensureLoaded();
      const targetSet = new Set(uniqueIds);
      const removedRecords: LibraryAssetRecord[] = [];
      const keptRecords: LibraryAssetRecord[] = [];

      for (const item of this.manifest.items) {
        if (targetSet.has(item.id)) removedRecords.push(item);
        else keptRecords.push(item);
      }
      if (removedRecords.length === 0) {
        return { deleted: [], freedBytes: 0 };
      }

      for (const rec of removedRecords) {
        removedPairs.push({ id: rec.id, sha256: rec.sha256 });
      }

      this.manifest.items = keptRecords;
      await this.persistManifestUnlocked();

      const remainingShas = new Set(keptRecords.map((r) => r.sha256));
      const checkedShas = new Set<string>();
      let freedBytes = 0;

      // Always clean up isolated per-record ai-meta files for deleted records
      for (const rec of removedRecords) {
        const recordAiMetaAbs = assetRecordAiMetaAbsPath(rec.id);
        if (existsSync(recordAiMetaAbs)) {
          const mst = await stat(recordAiMetaAbs).catch(() => null);
          if (mst?.isFile()) freedBytes += mst.size;
          await deleteAssetRecordAiMeta(rec.id).catch(() => {});
        }
      }

      for (const rec of removedRecords) {
        if (checkedShas.has(rec.sha256)) continue;
        checkedShas.add(rec.sha256);
        if (remainingShas.has(rec.sha256)) continue;

        const blobPath = assetBlobAbsPath(rec.sha256, rec.ext);
        if (existsSync(blobPath)) {
          const st = await stat(blobPath).catch(() => null);
          if (st?.isFile()) freedBytes += st.size;
          await this.trashItemFn(blobPath);
        }

        // Remove derived thumbnails and reserved ai-cache entries for zero-ref blobs
        for (const thumbExt of ['png', 'jpg'] as const) {
          const thumbAbs = assetThumbAbsPath(rec.sha256, thumbExt);
          if (existsSync(thumbAbs)) {
            const tst = await stat(thumbAbs).catch(() => null);
            if (tst?.isFile()) freedBytes += tst.size;
            await rm(thumbAbs, { force: true }).catch(() => {});
          }
        }
        const aiCacheAbs = assetAiCacheAbsPath(rec.sha256);
        if (existsSync(aiCacheAbs)) {
          await rm(aiCacheAbs, { force: true }).catch(() => {});
        }
      }

      return {
        deleted: removedRecords.map((r) => r.id),
        freedBytes,
      };
    });

    if (result.deleted.length > 0) {
      for (const pair of removedPairs) {
        this.visionQueue.notifyAssetReplaced(pair.id, pair.sha256);
      }
      this.emitChanged();
      // Non-blocking cleanup of any stale .tmp or aged orphan blobs
      void sweepOrphanBlobsAndTemps({ manifest: this.manifest }).catch(() => {});
    }
    return result;
  }

  async openInFinder(id?: string): Promise<void> {
    await this.ensureLoaded();
    if (id && isSafeAssetId(id)) {
      const rec = this.manifest.items.find((item) => item.id === id);
      if (rec) {
        const blobPath = assetBlobAbsPath(rec.sha256, rec.ext);
        if (existsSync(blobPath) && shell && typeof shell.showItemInFolder === 'function') {
          shell.showItemInFolder(blobPath);
          return;
        }
      }
    }
    const root = assetsRootDir();
    await mkdir(root, { recursive: true });
    if (shell && typeof shell.openPath === 'function') {
      const err = await shell.openPath(root);
      if (err) throw new Error(tr('打开资源库目录失败：{0}', err));
    }
  }

  /**
   * Soft-downgrades all project-scoped assets belonging to a deleted wiki space
   * to `scope: 'global', wikiId: null`, appending the former wiki name as a tag.
   */
  async handleWikiDeleted(wikiId: string, wikiName?: string): Promise<number> {
    if (!isSafeWikiId(wikiId)) return 0;
    const migratedCount = await serializeAssetStoreWrite(async () => {
      await this.ensureLoaded();
      const now = new Date().toISOString();
      const cleanWikiTag = typeof wikiName === 'string' ? wikiName.trim().slice(0, 32) : '';
      let count = 0;

      for (const item of this.manifest.items) {
        if (item.scope !== 'project' || item.wikiId !== wikiId) continue;
        item.scope = 'global';
        item.wikiId = null;
        if (cleanWikiTag) {
          item.tags = normalizeAssetTags([...item.tags, cleanWikiTag]);
        }
        if (
          item.isBrandDefault &&
          item.kind === 'logo' &&
          this.hasBrandDefaultInSlot('global', null, logoVariantSlot(item.logoVariant), item.id)
        ) {
          item.isBrandDefault = false;
        }
        item.updatedAt = now;
        count += 1;
      }

      if (count > 0) {
        await this.persistManifestUnlocked();
      }
      return count;
    });

    if (migratedCount > 0) {
      this.notify(
        'info',
        tr('项目空间已删除，{0} 项项目素材已自动转入全局资源库{1}', migratedCount, wikiName ? tr('（已附加标签「{0}」）', wikiName) : ''),
      );
      this.emitChanged();
    }
    return migratedCount;
  }
}
