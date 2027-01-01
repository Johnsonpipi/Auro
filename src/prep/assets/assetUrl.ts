import { tr } from '../../../electron/i18n';
import type {
  AssetKind,
  AssetScope,
  AssetSummary,
  IconColorMode,
  LogoVariant,
  StudioAssetRef,
  StudioHubAttachment,
} from '../../../electron/types';

export type AssetPreviewBg = 'checker' | 'light' | 'dark';
export type AssetKindTab = 'all' | 'logo' | 'icon' | 'product' | 'media';

export const ASSET_ACCEPTED_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg'] as const;
export const ASSET_FILE_INPUT_ACCEPT =
  '.png,.jpg,.jpeg,.webp,.gif,.avif,.svg,image/png,image/jpeg,image/webp,image/gif,image/avif,image/svg+xml';

export const MAX_ASSET_RASTER_BYTES = 20 * 1024 * 1024;
export const MAX_ASSET_SVG_BYTES = 2 * 1024 * 1024;

export const ASSET_KIND_META: Record<
  AssetKind,
  { label: string; shortLabel: string; hint: string }
> = {
  logo: {
    get label() { return tr('品牌 Logo'); },
    shortLabel: 'Logo',
    get hint() { return tr('公司/项目标准徽标，支持浅底标准版与深底反白版自动匹配'); },
  },
  icon: {
    get label() { return tr('自定义图标'); },
    get shortLabel() { return tr('图标'); },
    get hint() { return tr('单色 SVG 图标可随模板主题色自动换色'); },
  },
  product: {
    get label() { return tr('产品素材'); },
    get shortLabel() { return tr('产品'); },
    get hint() { return tr('产品 UI 截图、系统界面、方案架构图'); },
  },
  photo: {
    get label() { return tr('照片实拍'); },
    get shortLabel() { return tr('照片'); },
    get hint() { return tr('团队、场景、客户案例与现场实拍图'); },
  },
  illustration: {
    get label() { return tr('插画装饰'); },
    get shortLabel() { return tr('插画'); },
    get hint() { return tr('品牌插画、主视觉与封面配图'); },
  },
};

export const ASSET_KIND_ORDER: readonly AssetKind[] = [
  'logo',
  'icon',
  'product',
  'photo',
  'illustration',
];

export const LOGO_VARIANT_LABELS: Record<LogoVariant, { label: string; slotHint: string }> = {
  default: { get label() { return tr('标准版'); }, get slotHint() { return tr('浅底默认槽'); } },
  'light-bg': { get label() { return tr('浅底深色版'); }, get slotHint() { return tr('浅底默认槽'); } },
  'dark-bg': { get label() { return tr('深底反白版'); }, get slotHint() { return tr('深底默认槽'); } },
  mark: { get label() { return tr('徽标简标'); }, get slotHint() { return tr('浅底默认槽'); } },
};

export const ICON_COLOR_MODE_LABELS: Record<IconColorMode, { label: string; hint: string }> = {
  monochrome: { get label() { return tr('单色自适应'); }, get hint() { return tr('随模板主色/文字色自动变色'); } },
  multicolor: { get label() { return tr('多色原样'); }, get hint() { return tr('保留原始配色不自动染色'); } },
};

const SAFE_STUDIO_ASSET_URL_RE =
  /^studio:\/\/assets\/ast_[a-f0-9]{12}\/(?:thumb|file)(?:\?v=[a-f0-9]{1,64})?$/i;

const SAFE_RASTER_DATA_URL_RE =
  /^data:image\/(?:png|jpe?g|webp|gif|avif|bmp);base64,[a-z0-9+/]+={0,2}$/i;

const SAFE_CSS_HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const SAFE_CSS_RGB_COLOR_RE =
  /^rgba?\(\s*\d{1,3}(?:\s*,\s*|\s+)\d{1,3}(?:\s*,\s*|\s+)\d{1,3}(?:\s*(?:,|\/)\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\)$/i;

/**
 * Whitelist-validates an asset URL before assigning to `<img src={...} />`.
 *
 * Strictly allows ONLY:
 *  1. Controlled custom-protocol asset URLs: `studio://assets/ast_<12hex>/(thumb|file)[?v=<hex>]`
 *  2. Safe raster base64 data URLs: `data:image/(png|jpe?g|webp|gif|avif|bmp);base64,...`
 *
 * Rejects `javascript:`, `file:`, `http:`, `https:`, `blob:`, `asset:`, untrusted
 * `data:image/svg+xml`, path traversal, fragments, and control characters.
 */
export function resolveSafeAssetUrl(rawUrl?: string | null): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return '';

  if (SAFE_STUDIO_ASSET_URL_RE.test(trimmed)) {
    return trimmed;
  }

  if (/^data:/i.test(trimmed)) {
    const compact = trimmed.replace(/\s+/g, '');
    return SAFE_RASTER_DATA_URL_RE.test(compact) ? compact : '';
  }

  return '';
}

/**
 * Validates a preview tint color (hex or rgb/rgba) used strictly for monochrome SVG preview.
 */
export function resolveSafeTintColor(rawColor?: string | null): string | null {
  if (typeof rawColor !== 'string') return null;
  const trimmed = rawColor.trim();
  if (!trimmed) return null;
  if (SAFE_CSS_HEX_COLOR_RE.test(trimmed) || SAFE_CSS_RGB_COLOR_RE.test(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * Converts a backend-sanitized inline SVG string (from `api.assetGetInlineSvg`) into a
 * sandboxed `data:image/svg+xml` URL for `<img src={...} />`.
 *
 * Never uses `dangerouslySetInnerHTML` and never uses CSS `mask-image: url(studio://...)`.
 */
export function buildSafeInlineSvgDataUrl(
  sanitizedSvg: string,
  tintColor?: string | null,
): string {
  if (typeof sanitizedSvg !== 'string') return '';
  const trimmed = sanitizedSvg.trim();
  if (!trimmed || !/^<svg\b/i.test(trimmed)) return '';
  // Defense-in-depth check in renderer even though main process already sanitized the SVG
  if (/<script\b|<foreignObject\b|\bon[a-z]+\s*=|javascript:/i.test(trimmed)) {
    return '';
  }

  let output = trimmed;
  if (!/\bxmlns\s*=/i.test(output)) {
    output = output.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }

  const safeColor = resolveSafeTintColor(tintColor);
  if (safeColor) {
    // Inject explicit `color` on root <svg> and substitute explicit currentColor attributes
    // so sandboxed <img> renders the exact requested preview tint reliably.
    if (/\bcolor\s*=/i.test(output.slice(0, output.indexOf('>') + 1))) {
      output = output.replace(/^(<svg\b[^>]*?)\bcolor\s*=\s*["'][^"']*["']/i, `$1color="${safeColor}"`);
    } else {
      output = output.replace(/^<svg\b/i, `<svg color="${safeColor}"`);
    }
    output = output.replace(/\bcurrentColor\b/g, safeColor);
  }

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(output)}`;
}

/**
 * Converts an `AssetSummary` into a `StudioHubAttachment` compatible with `InlineAttachmentEditor`
 * and `studioStartFromHub` / `studioSendChat`.
 */
export function assetToHubAttachment(
  asset: AssetSummary,
  customId?: string,
): StudioHubAttachment {
  const thumb = resolveSafeAssetUrl(asset.thumbUrl || asset.rawUrl);
  return {
    id: customId ?? `asset:${asset.id}`,
    kind: 'image',
    name: asset.name,
    sizeBytes: asset.sizeBytes,
    ...(thumb ? { dataUrl: thumb } : {}),
    assetId: asset.id,
    assetKind: asset.kind,
    assetScope: asset.scope,
  };
}

/**
 * Converts an `AssetSummary` into a `StudioAssetRef` for explicit prompt / Hub / Composer attachment.
 */
export function assetToStudioRef(
  asset: AssetSummary,
  roleHint?: 'mandatory' | 'reference',
): StudioAssetRef {
  return {
    assetId: asset.id,
    name: asset.name,
    kind: asset.kind,
    scope: asset.scope,
    wikiId: asset.wikiId ?? null,
    ...(roleHint !== undefined ? { roleHint } : {}),
  };
}

export function formatAssetBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 1 : 2)} MB`;
}

export function formatAssetDimensions(width?: number, height?: number): string {
  if (!width || !height || width <= 0 || height <= 0) return '';
  return `${Math.round(width)}×${Math.round(height)}`;
}

export function formatAssetRelativeTime(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMs = Date.now() - ts;
  if (diffMs < 0) return tr('刚刚');
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return tr('刚刚');
  if (mins < 60) return tr('{0} 分钟前', mins);
  const hours = Math.floor(mins / 60);
  const d = new Date(ts);
  const today = new Date();
  if (
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate()
  ) {
    return tr('{0} 小时前', hours);
  }
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return tr('昨天');
  }
  const days = Math.floor(diffMs / 86_400_000);
  if (days < 7) return tr('{0} 天前', days);
  const m = d.getMonth() + 1;
  const day = d.getDate();
  if (d.getFullYear() === today.getFullYear()) return `${m}/${day}`;
  return `${d.getFullYear()}/${m}/${day}`;
}

export function inferAssetKindFromFileName(fileName: string): AssetKind {
  const lower = fileName.toLowerCase();
  if (/logo|院徽|台标|标识|商标|brand/i.test(lower)) return 'logo';
  if (lower.endsWith('.svg')) return 'icon';
  if (/icon|ico|图标/i.test(lower)) return 'icon';
  if (/screen|ui|dash|arch|架构|界面|截图|产品/i.test(lower)) return 'product';
  if (/illust|插画|矢量|banner/i.test(lower)) return 'illustration';
  return 'photo';
}

export function isAssetKindMatchTab(kind: AssetKind, tab: AssetKindTab | AssetKind): boolean {
  if (tab === 'all') return true;
  if (tab === 'media') return kind === 'photo' || kind === 'illustration';
  return kind === tab;
}

export function assetKindToTab(kind?: AssetKind | 'all' | 'media'): AssetKindTab {
  if (!kind || kind === 'all') return 'all';
  if (kind === 'photo' || kind === 'illustration' || kind === 'media') return 'media';
  return kind;
}

export function deriveDisplayNameFromFilename(fileName: string): string {
  const base = fileName.replace(/^.*[/\\]/, '').replace(/\.[^.]+$/, '');
  const cleaned = base.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (cleaned || tr('未命名素材')).slice(0, 80);
}

export function isLogoDarkSlot(variant?: LogoVariant): boolean {
  return variant === 'dark-bg';
}

export function describeAssetScope(
  asset: Pick<AssetSummary, 'scope' | 'wikiId'>,
  wikiNameMap?: ReadonlyMap<string, string>,
): string {
  if (asset.scope === 'project' && asset.wikiId) {
    return wikiNameMap?.get(asset.wikiId) ?? tr('项目专属');
  }
  return tr('全局');
}

export function cleanAssetRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? tr('操作失败'));
  return raw.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '');
}
