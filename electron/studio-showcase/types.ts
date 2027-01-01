/**
 * Zero-Node type contracts for Studio Showcase visual primitives
 * (`window-frame`, `ui-callout`, `step-rail`, `bento-showcase`).
 *
 * Kept 100% free of Node/Electron runtime imports so `electron/types.ts`
 * remains safe for browser renderer compilation (`src/tsconfig.json`).
 */

import type { Message, UiLocale } from '../i18n';
import type { SlideChromeMode } from '../types';

export type StudioThemeOverrides = Record<string, string>;

export const SHOWCASE_RENDERER_VERSION = 'showcase.v1' as const;

/** Maximum allowed height-to-width ratio before rejecting tall scrolling screenshots. */
export const TALL_ASSET_MAX_ASPECT = 1.8;

export type ShowcaseErrorCode =
  | 'SPEC'
  | 'SHELL'
  | 'TALL_ASSET'
  | 'STALE'
  | 'PROTECTED'
  | 'SCOPE';

export class ShowcaseError extends Error {
  constructor(
    public readonly code: ShowcaseErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ShowcaseError';
  }
}

export type WindowChromeKind = 'macos' | 'windows' | 'browser' | 'clean';

export type CalloutBadgeAnchor = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

/** Normalized `[nx, ny, nw, nh]` bounding box in `[0, 1]` relative to original image dimensions. */
export type NormalizedBox = [number, number, number, number];

export type ShowcaseLayout = 'full' | 'split-7-5' | 'split-8-4' | 'split-6-6';

export type BentoPreset = 'hero-left-3' | 'top-2-bottom-3' | 'mosaic-4';

export interface ShowcaseMediaAssetRef {
  /** Relative asset path under `deck/`, e.g. `assets/01-login.png` or `assets/demo.mp4`. */
  asset: string;
  mediaType?: 'image' | 'video';
  /** Poster image relative path when `mediaType === 'video'`. */
  poster?: string;
  /** Real pixel width of the image or video frame. */
  assetWidth?: number;
  /** Real pixel height of the image or video frame. */
  assetHeight?: number;
}

export interface WindowFrameBlock extends ShowcaseMediaAssetRef {
  id: string;
  kind: 'window-frame';
  chrome: WindowChromeKind;
  windowTitle?: string;
  urlText?: string;
  shadow?: boolean;
  caption?: string;
  /** Explicit opt-in when the user insists on fitting a tall screenshot without splitting. */
  allowTallAsset?: boolean;
}

export interface ShowcaseCalloutMarker {
  /** 1-based callout sequence number (`1`, `2`, `3`, ...). */
  num: number;
  /** Short UI control or action label (must match real UI text when visionSummary exists). */
  label: string;
  /** Normalized `[nx, ny, nw, nh]` in `[0, 1]`. Omit when coordinates are uncertain for safe boxless degradation. */
  box?: NormalizedBox;
  /** Preferred badge corner relative to the highlight box. */
  anchor?: CalloutBadgeAnchor;
}

export interface UiCalloutBlock extends ShowcaseMediaAssetRef {
  id: string;
  kind: 'ui-callout';
  chrome: WindowChromeKind;
  windowTitle?: string;
  urlText?: string;
  shadow?: boolean;
  caption?: string;
  markers: ShowcaseCalloutMarker[];
  /** Derive the main viewport and magnified details from original-image marker coordinates. */
  autoFocus?: boolean;
  allowTallAsset?: boolean;
}

export interface ShowcaseStepItem {
  /** Step number (`1`, `2`, `3`, ...), aligned 1:1 with `ui-callout` markers when paired. */
  num: number;
  /** Imperative operational instruction, e.g. `点击【新建密钥】并复制生成的 Token`. */
  action: string;
  /** Optional menu breadcrumb path rendered as compact breadcrumb chips (`设置 ▸ 模型服务 ▸ API Key`). */
  menuPath?: string[];
  /** Optional keyboard shortcut tokens rendered as physical `<kbd>` caps (`['Cmd', 'Shift', 'P']`). */
  keys?: string[];
  /** Expected visual feedback or verification state after completing the step. */
  expected?: string;
}

export interface ShowcaseStepNotice {
  tone: 'tip' | 'warn';
  text: string;
}

export interface StepRailBlock {
  id: string;
  kind: 'step-rail';
  title?: string;
  steps: ShowcaseStepItem[];
  notice?: ShowcaseStepNotice;
}

export interface ShowcaseBentoCell {
  title: string;
  metric?: string;
  tag?: string;
  caption: string;
  /** Optional embedded media screenshot or video (primarily used on the hero cell). */
  asset?: string;
  mediaType?: 'image' | 'video';
  poster?: string;
  assetWidth?: number;
  assetHeight?: number;
  chrome?: WindowChromeKind;
  windowTitle?: string;
  urlText?: string;
  allowTallAsset?: boolean;
}

export interface BentoShowcaseBlock {
  id: string;
  kind: 'bento-showcase';
  preset: BentoPreset;
  cells: ShowcaseBentoCell[];
}

export type ShowcaseBlock =
  | WindowFrameBlock
  | UiCalloutBlock
  | StepRailBlock
  | BentoShowcaseBlock;

export type ShowcaseBlockKind = ShowcaseBlock['kind'];

export const SHOWCASE_BLOCK_NAMES = {
  'window-frame': '应用窗口框',
  'ui-callout': '界面序号标注框',
  'step-rail': '操作步骤轨',
  'bento-showcase': 'Bento 特性矩阵',
} as const satisfies Record<ShowcaseBlockKind, Message>;

export interface ShowcaseSpec {
  locale?: UiLocale;
  version: typeof SHOWCASE_RENDERER_VERSION;
  layout: ShowcaseLayout;
  blocks: ShowcaseBlock[];
}

export interface StudioShowcaseComposition {
  domain: 'showcase';
  rendererVersion: typeof SHOWCASE_RENDERER_VERSION;
  revision: number;
  themeKey: string;
  specKey: string;
  bodyKey: string;
  blockKeys: Record<string, string>;
  warnings?: string[];
  spec: ShowcaseSpec;
}

export interface ShowcasePage {
  styleId: string;
  themeOverrides?: StudioThemeOverrides;
  projectName: string;
  brandName: string;
  slideIndex: number;
  totalSlides: number;
  slideId: string;
  chapter: string;
  title: string;
  conclusion: string;
  chromeMode?: SlideChromeMode;
  shellHtml?: string;
  revision?: number;
  spec: ShowcaseSpec;
}

export type ShowcaseEditOperation =
  | {
      op: 'setChrome';
      chrome: WindowChromeKind;
      windowTitle?: string;
      urlText?: string;
      shadow?: boolean;
      caption?: string;
    }
  | {
      op: 'setAsset';
      asset: string;
      caption?: string;
      allowTallAsset?: boolean;
    }
  | {
      op: 'upsertMarker';
      num: number;
      label: string;
      box?: NormalizedBox | null;
      anchor?: CalloutBadgeAnchor;
    }
  | {
      op: 'moveMarker';
      num: number;
      box?: NormalizedBox | null;
      anchor?: CalloutBadgeAnchor;
      label?: string;
    }
  | {
      op: 'removeMarker';
      num: number;
    }
  | {
      op: 'upsertStep';
      num: number;
      action: string;
      menuPath?: string[];
      keys?: string[];
      expected?: string;
    }
  | {
      op: 'removeStep';
      num: number;
    }
  | {
      op: 'setNotice';
      tone?: 'tip' | 'warn' | null;
      text?: string;
    }
  | {
      op: 'updateCell';
      /** 1-based index into `cells` (`1..N`). */
      cellIndex: number;
      title?: string;
      metric?: string;
      tag?: string;
      caption?: string;
      asset?: string;
      chrome?: WindowChromeKind;
      windowTitle?: string;
    };

export interface ShowcaseEditArgs {
  slideNumber: number;
  slideId: string;
  blockId: string;
  revision: number;
  key: string;
  operations: ShowcaseEditOperation[];
  title?: string;
  conclusion?: string;
}
