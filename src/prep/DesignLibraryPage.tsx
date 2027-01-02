import { tr } from '../../electron/i18n';
import { App as AntApp } from 'antd';
import { memo, useCallback, useMemo, useState } from 'react';
import type {
  PptStyleId,
  StudioAgentSettingsView,
  StudioProjectSummary,
  StyleCatalog,
  WikiSummary,
} from '../../electron/types';
import { useUiLocale } from '../shared/useUiLocale';
import { AssetsPage, type AssetsFocusRequest } from './assets/AssetsPage';
import { useAssetLibraryContext } from './assets/AssetLibraryContext';
import { TopbarPageIcon } from './shared/TopbarPageIcon';
import { TemplatesPage } from './studio/TemplatesPage';
import './design-library.css';

export type DesignLibraryTab = 'templates' | 'assets';

export interface DesignLibraryPageProps {
  activeTab: DesignLibraryTab;
  onTabChange(tab: DesignLibraryTab): void;
  // TemplatesPage props
  catalogs: StyleCatalog[];
  projects: StudioProjectSummary[];
  hasKey: boolean;
  studioAgent?: StudioAgentSettingsView;
  extractPlaybookWithTemplate?: boolean;
  running: boolean;
  onOpenSettings(): void;
  onPlaybooksChanged?(): void;
  onUseStyleForNewPpt(styleId: PptStyleId): void;
  onOpenTemplateWorkbench(projectId: string, autoStarted?: boolean): void;
  // AssetsPage props
  wikis: WikiSummary[];
  focusRequest?: AssetsFocusRequest | null;
  onConsumeFocusRequest?(seq: number): void;
  onOpenStudioProject?(studioId: string, wikiId?: string | null): void;
  // Shared chrome props
  inShow?: boolean;
  sidebarCollapsed?: boolean;
  onCollapseMini?(): void;
}

/**
 * Scheme A unified Design Assets hub (`设计资产`):
 * - Promotes `模板 | 素材` into the 56px topbar so Row 2 remains a single, clean filter bar.
 * - Switches right-side contextual actions automatically per active tab.
 * - Routes cross-tab drag-and-drop seamlessly (PNG/SVG -> Assets; PDF/HTML/PPTX -> Templates).
 * - Bundles both sub-views in one lazy chunk so switching tabs is 0ms synchronous.
 */
export const DesignLibraryPage = memo(function DesignLibraryPage({
  activeTab,
  onTabChange,
  catalogs,
  projects,
  hasKey,
  studioAgent,
  extractPlaybookWithTemplate = false,
  running,
  onOpenSettings,
  onPlaybooksChanged,
  onUseStyleForNewPpt,
  onOpenTemplateWorkbench,
  wikis,
  focusRequest = null,
  onConsumeFocusRequest,
  onOpenStudioProject,
  inShow = false,
  sidebarCollapsed = false,
  onCollapseMini,
}: DesignLibraryPageProps) {
  useUiLocale();
  const { message } = AntApp.useApp();
  const { assets } = useAssetLibraryContext();

  const [pendingAssetDrop, setPendingAssetDrop] = useState<{
    paths: string[];
    images: File[];
    seq: number;
  } | null>(null);
  const [pendingTemplateDrop, setPendingTemplateDrop] = useState<{
    paths: string[];
    seq: number;
  } | null>(null);

  const templateCount = useMemo(() => {
    const draftCount = projects.filter((p) => p.kind === 'template' && !p.templatePublished).length;
    return catalogs.length + draftCount;
  }, [catalogs.length, projects]);
  const assetCount = assets.length;

  const handleCrossTabDropAssets = useCallback(
    (batch: { paths: string[]; images: File[] }) => {
      if (batch.paths.length === 0 && batch.images.length === 0) return;
      setPendingAssetDrop((prev) => ({
        paths: batch.paths,
        images: batch.images,
        seq: (prev?.seq ?? 0) + 1,
      }));
      onTabChange('assets');
      message.info(tr('已识别图片/SVG，已自动切至「素材」导入'));
    },
    [message, onTabChange],
  );

  const handleCrossTabDropTemplates = useCallback(
    (paths: string[]) => {
      if (paths.length === 0) return;
      setPendingTemplateDrop((prev) => ({
        paths,
        seq: (prev?.seq ?? 0) + 1,
      }));
      onTabChange('templates');
      message.info(tr('已识别设计文档，已自动切至「模板」提取版式'));
    },
    [message, onTabChange],
  );

  const consumePendingAssetDrop = useCallback((seq: number) => {
    setPendingAssetDrop((cur) => (cur && cur.seq === seq ? null : cur));
  }, []);

  const consumePendingTemplateDrop = useCallback((seq: number) => {
    setPendingTemplateDrop((cur) => (cur && cur.seq === seq ? null : cur));
  }, []);

  const headerLeft = (
    <div className="dl-topbar-left">
      <div className="dl-topbar__brand">
        <span className="dl-topbar__badge" aria-hidden="true">
          <TopbarPageIcon kind="library" />
        </span>
        <h1 className="dl-topbar__title">{tr('设计资产')}</h1>
      </div>
      <span className="dl-topbar__sep" aria-hidden="true" />
      <div className="dl-topbar__tabs no-drag" role="tablist" aria-label={tr('设计资产分区')}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'templates'}
          className={`dl-topbar__tab${activeTab === 'templates' ? ' is-active' : ''}`}
          onClick={() => onTabChange('templates')}
        >
          <span>{tr('模板')}</span>
          <span className="dl-topbar__count">{templateCount}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'assets'}
          className={`dl-topbar__tab${activeTab === 'assets' ? ' is-active' : ''}`}
          onClick={() => onTabChange('assets')}
        >
          <span>{tr('素材')}</span>
          <span className="dl-topbar__count">{assetCount}</span>
        </button>
      </div>
    </div>
  );

  if (activeTab === 'assets') {
    return (
      <AssetsPage
        wikis={wikis}
        inShow={inShow}
        sidebarCollapsed={sidebarCollapsed}
        focusRequest={focusRequest}
        onConsumeFocusRequest={onConsumeFocusRequest}
        onCollapseMini={onCollapseMini}
        onOpenStudioProject={onOpenStudioProject}
        headerLeft={headerLeft}
        incomingDrop={pendingAssetDrop}
        onConsumeIncomingDrop={consumePendingAssetDrop}
        onCrossTabDropTemplates={handleCrossTabDropTemplates}
      />
    );
  }

  return (
    <TemplatesPage
      catalogs={catalogs}
      projects={projects}
      hasKey={hasKey}
      studioAgent={studioAgent}
      extractPlaybookWithTemplate={extractPlaybookWithTemplate}
      running={running}
      inShow={inShow}
      sidebarCollapsed={sidebarCollapsed}
      onCollapseMini={onCollapseMini}
      onOpenSettings={onOpenSettings}
      onPlaybooksChanged={onPlaybooksChanged}
      onUseStyleForNewPpt={onUseStyleForNewPpt}
      onOpenTemplateWorkbench={onOpenTemplateWorkbench}
      headerLeft={headerLeft}
      incomingDrop={pendingTemplateDrop}
      onConsumeIncomingDrop={consumePendingTemplateDrop}
      onCrossTabDropAssets={handleCrossTabDropAssets}
    />
  );
});
