// Public exports of the PPT Asset Library frontend module (`src/prep/assets/`).
// Designed for direct consumption by App shell, Project Space, and Studio Workbench (`frontend-studio`).

export {
  AssetLibraryProvider,
  useAssetLibraryContext,
  useOptionalAssetLibraryContext,
  type AssetLibraryContextValue,
} from './AssetLibraryContext';

export {
  useAssetLibrary,
  rankAssetsForWiki,
  matchesAssetQuery,
  resolveBrandDefaultsForWiki,
  type AssetScopeFilter,
  type AssetBrandDefaults,
  type UseAssetLibraryOptions,
  type UseAssetLibraryResult,
} from './useAssetLibrary';

export {
  ASSET_ACCEPTED_EXTENSIONS,
  ASSET_FILE_INPUT_ACCEPT,
  ASSET_KIND_META,
  ASSET_KIND_ORDER,
  ICON_COLOR_MODE_LABELS,
  LOGO_VARIANT_LABELS,
  MAX_ASSET_RASTER_BYTES,
  MAX_ASSET_SVG_BYTES,
  assetKindToTab,
  assetToHubAttachment,
  assetToStudioRef,
  buildSafeInlineSvgDataUrl,
  cleanAssetRpcError,
  deriveDisplayNameFromFilename,
  describeAssetScope,
  formatAssetBytes,
  formatAssetDimensions,
  formatAssetRelativeTime,
  inferAssetKindFromFileName,
  isAssetKindMatchTab,
  isLogoDarkSlot,
  resolveSafeAssetUrl,
  resolveSafeTintColor,
  type AssetKindTab,
  type AssetPreviewBg,
} from './assetUrl';

export { AssetCard, type AssetCardMode, type AssetCardProps } from './AssetCard';
export {
  AssetBrowser,
  DEFAULT_ASSETS_UI,
  type AssetBrowserMode,
  type AssetBrowserProps,
  type AssetViewMode,
  type AssetsUiSession,
} from './AssetBrowser';
export { AssetsPage, type AssetsFocusRequest, type AssetsPageProps } from './AssetsPage';
export { AssetDetailModal, type AssetDetailModalProps } from './AssetDetailModal';
export {
  AssetUploadModal,
  buildStagedUploadItems,
  type AssetUploadModalProps,
  type StagedUploadItem,
} from './AssetUploadModal';
export { AssetPickerModal, type AssetPickerModalProps } from './AssetPickerModal';
export {
  AssetSelect,
  findEdgeEnabledOptionIndex,
  findNextEnabledOptionIndex,
  resolveInitialActiveOptionIndex,
  resolveSelectMenuZIndex,
  type AssetSelectOption,
  type AssetSelectProps,
} from './AssetSelect';
export { AssetMentionMenu, type AssetMentionMenuProps } from './AssetMentionMenu';
export {
  useAssetMention,
  extractAssetMentionTrigger,
  stripAssetMentionTrigger,
  type AssetMentionTrigger,
  type UseAssetMentionOptions,
  type UseAssetMentionResult,
} from './useAssetMention';
