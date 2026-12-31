import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import type { AssetLibraryState, AssetSummary } from '../../../electron/types';
import { api } from '../../api';
import { cleanAssetRpcError } from './assetUrl';

export interface AssetLibraryContextValue {
  assets: AssetSummary[];
  busy: AssetLibraryState['busy'];
  loaded: boolean;
  error: string | null;
  assetById: ReadonlyMap<string, AssetSummary>;
  getAssetById(id: string): AssetSummary | undefined;
  refresh(): Promise<void>;
}

const EMPTY_MAP: ReadonlyMap<string, AssetSummary> = new Map();

const AssetLibraryContext = createContext<AssetLibraryContextValue | null>(null);

export function AssetLibraryProvider({ children }: { children: ReactNode }): ReactElement {
  const [assets, setAssets] = useState<AssetSummary[]>([]);
  const [busy, setBusy] = useState<AssetLibraryState['busy']>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyState = useCallback((next: AssetLibraryState | null | undefined) => {
    if (!next) return;
    setAssets(Array.isArray(next.assets) ? next.assets : []);
    setBusy(next.busy ?? null);
    setLoaded(true);
    setError(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let gotPush = false;

    const off = api.onAssetsState?.((next) => {
      if (cancelled) return;
      gotPush = true;
      applyState(next);
    });

    api
      .getAssetsState?.()
      .then((initial) => {
        if (!cancelled && !gotPush) {
          applyState(initial);
        }
      })
      .catch((err) => {
        if (!cancelled && !gotPush) {
          setError(cleanAssetRpcError(err));
          setLoaded(true);
        }
      });

    return () => {
      cancelled = true;
      off?.();
    };
  }, [applyState]);

  const refresh = useCallback(async () => {
    try {
      const next = await api.getAssetsState();
      applyState(next);
    } catch (err) {
      setError(cleanAssetRpcError(err));
    }
  }, [applyState]);

  const assetById = useMemo<ReadonlyMap<string, AssetSummary>>(() => {
    if (assets.length === 0) return EMPTY_MAP;
    const map = new Map<string, AssetSummary>();
    for (const item of assets) {
      map.set(item.id, item);
    }
    return map;
  }, [assets]);

  const getAssetById = useCallback(
    (id: string): AssetSummary | undefined => assetById.get(id),
    [assetById],
  );

  const value = useMemo<AssetLibraryContextValue>(
    () => ({
      assets,
      busy,
      loaded,
      error,
      assetById,
      getAssetById,
      refresh,
    }),
    [assets, busy, loaded, error, assetById, getAssetById, refresh],
  );

  return <AssetLibraryContext.Provider value={value}>{children}</AssetLibraryContext.Provider>;
}

export function useAssetLibraryContext(): AssetLibraryContextValue {
  const ctx = useContext(AssetLibraryContext);
  if (!ctx) {
    throw new Error('useAssetLibraryContext must be used within an AssetLibraryProvider');
  }
  return ctx;
}

/** Optional variant that safely returns `null` when rendered outside `AssetLibraryProvider` (e.g. isolated tests). */
export function useOptionalAssetLibraryContext(): AssetLibraryContextValue | null {
  return useContext(AssetLibraryContext);
}
