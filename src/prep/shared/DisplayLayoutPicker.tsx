import { tr, uiLocale } from '../../../electron/i18n';
import {
  RiArrowGoBackLine,
  RiCheckLine,
  RiComputerLine,
  RiCursorLine,
  RiErrorWarningLine,
  RiFocus3Line,
  RiLoader4Line,
  RiRefreshLine,
  RiRestartLine,
} from '@remixicon/react';
import { App as AntApp, Button, Segmented, Select, Switch, Tooltip } from 'antd';
import type { HookAPI as ModalHookAPI } from 'antd/es/modal/useModal';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type {
  DisplayTopologyInfo,
  DisplayTopologyItem,
  LiveState,
  MirrorProtectionPolicy,
  PresentationDisplayConfig,
  PrompterMode,
  StagePointerMode,
  StagePointerStyle,
} from '../../../electron/types';
import { api } from '../../api';
import { useUiLocale } from '../../shared/useUiLocale';
import './display-layout-picker.css';

const t = (zh: string, en: string) => (uiLocale() === 'en' ? en : zh);

function cleanError(err: unknown): string {
  return String(err instanceof Error ? err.message : err ?? tr('操作失败')).replace(
    /^Error invoking remote method '[^']+': (\w*Error: )?/,
    '',
  );
}

export function displayFriendlyName(display: DisplayTopologyItem, indexOneBased: number): string {
  const raw = typeof display.label === 'string' ? display.label.trim() : '';
  if (raw) return raw;
  return display.internal ? tr('内置屏幕') : tr('屏幕 {0}', indexOneBased);
}

export function findDisplayById(
  displays: readonly DisplayTopologyItem[] | undefined,
  displayId: number | null | undefined,
): { display: DisplayTopologyItem; index: number; name: string } | null {
  if (displayId == null || !displays?.length) return null;
  const idx = displays.findIndex((d) => d.id === displayId);
  if (idx < 0) return null;
  const display = displays[idx];
  return { display, index: idx + 1, name: displayFriendlyName(display, idx + 1) };
}

export function confirmMirrorOverrideModal(
  modal: ModalHookAPI,
  targetLabel: string | null,
  onConfirm: () => Promise<void> | void,
): void {
  modal.confirm({
    title: targetLabel
      ? t(`确认在「${targetLabel}」临时显示提词？`, `Allow prompter on "${targetLabel}"?`)
      : t('确认在镜像屏临时显示提词？', 'Allow prompter on mirrored display?'),
    content: t(
      '该屏幕当前处于系统镜像状态，观众投影可能会看到提词内容。此临时放行仅在当前会话有效，插拔显示器后会自动撤销。',
      'This display is currently mirrored, so your audience on the projector may see your prompter. This override applies only to the current session and is automatically revoked when displays change.',
    ),
    okText: t('我已确认安全，临时显示', 'Allow for this session'),
    okButtonProps: { danger: true },
    cancelText: tr('取消'),
    centered: true,
    zIndex: 1200,
    className: 'settings-portal-scope',
    onOk: async () => {
      await onConfirm();
    },
  });
}

// ── Proportional Physical Monitor Map Layout Engine ──────────────────────────

export interface CardBox {
  display: DisplayTopologyItem;
  index: number; // 1-based matching DisplayIdentifier
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ComputedMapLayout {
  height: number;
  boxes: CardBox[];
}

interface NormalizedDisplay {
  display: DisplayTopologyItem;
  index: number;
  bx: number;
  by: number;
  bw: number;
  bh: number;
}

function rectsOverlap(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }, gap: number): boolean {
  return !(
    a.x + a.w + gap <= b.x ||
    b.x + b.w + gap <= a.x ||
    a.y + a.h + gap <= b.y ||
    b.y + b.h + gap <= a.y
  );
}

function groupDisplaysIntoPhysicalRows(normalized: readonly NormalizedDisplay[]): NormalizedDisplay[][] {
  const byTop = [...normalized].sort((a, b) => (a.by !== b.by ? a.by - b.by : a.bx - b.bx));
  const rows: NormalizedDisplay[][] = [];
  for (const item of byTop) {
    let matchedRow: NormalizedDisplay[] | null = null;
    for (const row of rows) {
      const anchor = row[0];
      const rowTol = Math.min(anchor.bh, item.bh) * 0.45;
      const topDiff = Math.abs(anchor.by - item.by);
      const centerDiff = Math.abs(anchor.by + anchor.bh / 2 - (item.by + item.bh / 2));
      if (topDiff <= rowTol || centerDiff <= rowTol) {
        matchedRow = row;
        break;
      }
    }
    if (matchedRow) {
      matchedRow.push(item);
    } else {
      rows.push([item]);
    }
  }
  for (const row of rows) {
    row.sort((a, b) => (a.bx !== b.bx ? a.bx - b.bx : a.by - b.by));
  }
  rows.sort((a, b) => {
    const aMinY = Math.min(...a.map((d) => d.by));
    const bMinY = Math.min(...b.map((d) => d.by));
    return aMinY - bMinY;
  });
  return rows;
}

export function computeDisplayBoxes(
  displays: readonly DisplayTopologyItem[],
  containerWidth: number,
  compact = false,
): ComputedMapLayout {
  const safeW = Math.max(240, Math.round(containerWidth));
  const pad = compact ? 10 : 18;
  const gap = compact ? 6 : 8;
  const minW = compact ? 96 : 156;
  const minH = compact ? 74 : 88;

  if (displays.length === 0) {
    return { height: compact ? 96 : 114, boxes: [] };
  }

  if (displays.length === 1) {
    const d = displays[0];
    const aspect =
      d.bounds.height > 0 && d.bounds.width > 0 ? d.bounds.width / d.bounds.height : 16 / 10;
    const clampedAspect = Math.max(0.65, Math.min(2.2, aspect));
    const canvasH = compact ? 108 : 132;
    const availH = canvasH - pad * 2;
    const availW = safeW - pad * 2;
    let h = availH;
    let w = h * clampedAspect;
    if (w > availW * (compact ? 0.72 : 0.48)) {
      w = availW * (compact ? 0.72 : 0.48);
      h = Math.max(minH, Math.min(availH, w / clampedAspect));
    }
    w = Math.max(minW, Math.min(availW, w));
    h = Math.max(minH, Math.min(availH, h));
    return {
      height: canvasH,
      boxes: [
        {
          display: d,
          index: 1,
          x: Math.round((safeW - w) / 2),
          y: Math.round((canvasH - h) / 2),
          w: Math.round(w),
          h: Math.round(h),
        },
      ],
    };
  }

  const normalized: NormalizedDisplay[] = displays.map((d, idx) => ({
    display: d,
    index: idx + 1,
    bx: Number.isFinite(d.bounds?.x) ? d.bounds.x : idx * 1920,
    by: Number.isFinite(d.bounds?.y) ? d.bounds.y : 0,
    bw: Math.max(320, Number.isFinite(d.bounds?.width) ? d.bounds.width : 1920),
    bh: Math.max(240, Number.isFinite(d.bounds?.height) ? d.bounds.height : 1080),
  }));

  const physicalRows = groupDisplaysIntoPhysicalRows(normalized);

  const minX = Math.min(...normalized.map((d) => d.bx));
  const minY = Math.min(...normalized.map((d) => d.by));
  const maxX = Math.max(...normalized.map((d) => d.bx + d.bw));
  const maxY = Math.max(...normalized.map((d) => d.by + d.bh));
  const spanW = Math.max(1, maxX - minX);
  const spanH = Math.max(1, maxY - minY);

  const availW = safeW - pad * 2;
  const minCanvasH = compact ? 112 : 138;
  const baseMaxCanvasH = compact ? 186 : 212;
  const minNeededH =
    physicalRows.length * minH + Math.max(0, physicalRows.length - 1) * gap + pad * 2;
  const maxCanvasH =
    physicalRows.length >= 2
      ? Math.max(baseMaxCanvasH, Math.min(compact ? 276 : 320, minNeededH + 24))
      : baseMaxCanvasH;
  const naturalH = (availW * spanH) / spanW + pad * 2;
  const canvasH = Math.round(
    Math.max(
      minCanvasH,
      physicalRows.length >= 2
        ? Math.max(minNeededH, Math.min(maxCanvasH, naturalH))
        : Math.min(maxCanvasH, naturalH),
    ),
  );
  const availH = canvasH - pad * 2;

  const scale = Math.min(availW / spanW, availH / spanH);
  const scaledW = spanW * scale;
  const scaledH = spanH * scale;
  const ox = pad + (availW - scaledW) / 2;
  const oy = pad + (availH - scaledH) / 2;

  const rawBoxes: CardBox[] = normalized.map((item) => {
    const rawW = item.bw * scale;
    const rawH = item.bh * scale;
    const cx = ox + (item.bx - minX) * scale + rawW / 2;
    const cy = oy + (item.by - minY) * scale + rawH / 2;
    const inset = gap / 2;
    const w = Math.max(minW, rawW - inset * 2);
    const h = Math.max(minH, rawH - inset * 2);
    return {
      display: item.display,
      index: item.index,
      x: Math.round(Math.max(pad, Math.min(safeW - pad - w, cx - w / 2))),
      y: Math.round(Math.max(pad, Math.min(canvasH - pad - h, cy - h / 2))),
      w: Math.round(Math.min(availW, w)),
      h: Math.round(Math.min(availH, h)),
    };
  });

  // Check if enforcing legible minimum sizes caused any overlap (e.g. 4 ultrawide or extreme ratios).
  let hasCollision = false;
  for (let i = 0; i < rawBoxes.length && !hasCollision; i += 1) {
    for (let j = i + 1; j < rawBoxes.length; j += 1) {
      if (rectsOverlap(rawBoxes[i], rawBoxes[j], 3)) {
        hasCollision = true;
        break;
      }
    }
  }

  if (!hasCollision) {
    return { height: canvasH, boxes: rawBoxes };
  }

  // Fallback: preserve physical OS rows (never flatten stacked vertical rows into a single horizontal row).
  const maxCols = Math.max(1, Math.floor((availW + gap) / (minW + gap)));
  const visualRows: NormalizedDisplay[][] = [];
  for (const physRow of physicalRows) {
    for (let i = 0; i < physRow.length; i += maxCols) {
      visualRows.push(physRow.slice(i, i + maxCols));
    }
  }
  const cellH = compact ? 76 : 92;
  const gridH = visualRows.length * cellH + Math.max(0, visualRows.length - 1) * gap + pad * 2;
  const boxes: CardBox[] = [];
  visualRows.forEach((row, rowIdx) => {
    const colsInRow = row.length;
    const maxCellW = Math.floor((availW - gap * (colsInRow - 1)) / colsInRow);
    const widths = row.map((item) => {
      if (colsInRow === 1) {
        const aspect = Math.max(1.25, Math.min(2.3, item.bw / item.bh));
        return Math.min(maxCellW, Math.max(Math.min(minW, maxCellW), Math.round(cellH * aspect)));
      }
      return maxCellW;
    });
    const rowTotalW =
      widths.reduce((sum, width) => sum + width, 0) + Math.max(0, colsInRow - 1) * gap;
    let curX = Math.round((safeW - rowTotalW) / 2);
    const y = pad + rowIdx * (cellH + gap);
    row.forEach((item, colIdx) => {
      const w = widths[colIdx];
      boxes.push({
        display: item.display,
        index: item.index,
        x: curX,
        y,
        w,
        h: cellH,
      });
      curX += w + gap;
    });
  });
  return { height: gridH, boxes };
}

export const computeMonitorMapLayout = computeDisplayBoxes;

// ── Mirror Policy Options ────────────────────────────────────────────────────

const POLICY_OPTIONS: readonly {
  value: MirrorProtectionPolicy;
  title: () => string;
  desc: () => string;
  isDefault?: boolean;
}[] = [
  {
    value: 'smart-isolate',
    title: () => t('智能隔离', 'Smart Isolate'),
    desc: () =>
      t(
        '只拦截镜像屏，其他屏幕照常提词',
        'Block mirrored displays only; others keep showing the prompter',
      ),
    isDefault: true,
  },
  {
    value: 'strict-all',
    title: () => t('严格全熔断', 'Strict All'),
    desc: () =>
      t(
        '只要有任何屏幕在镜像，就暂停提词',
        'Pause the prompter whenever any display is mirrored',
      ),
  },
  {
    value: 'warn-only',
    title: () => t('仅警告不隐藏', 'Warn Only'),
    desc: () =>
      t(
        '照常提词并在顶栏警示，用于应急',
        'Keep showing with a warning banner, for emergencies',
      ),
  },
];

// ── Component ────────────────────────────────────────────────────────────────

export interface DisplayLayoutPickerProps {
  /** Optional external DisplayTopologyInfo; if omitted, loads and stays synced via IPC. */
  info?: DisplayTopologyInfo | null;
  /** Optional external LiveState for presenting-vs-idle status copy; falls back to IPC live state. */
  live?: LiveState | null;
  /** Compact variant for 「放映 ▾」 popovers; the full variant renders a whole SettingsPage group. */
  compact?: boolean;
  /** Show Presenter → Stage Live Pointer settings (full variant only). */
  showPointerControls?: boolean;
  /** Show 3-tier Mirror Protection Policy selector (full variant only). */
  showPolicyControls?: boolean;
  /** Callback invoked after any successful mutation. */
  onChange?(next: DisplayTopologyInfo): void;
  /** Highlight id when jumped from Settings global search. */
  flashId?: string | null;
}

export function DisplayLayoutPicker({
  info: externalInfo,
  live: externalLive,
  compact = false,
  showPointerControls = false,
  showPolicyControls = false,
  onChange,
  flashId = null,
}: DisplayLayoutPickerProps) {
  useUiLocale();
  const { message, modal } = AntApp.useApp();
  const [localInfo, setLocalInfo] = useState<DisplayTopologyInfo | null>(externalInfo ?? null);
  const [localIsPresenting, setLocalIsPresenting] = useState(
    Boolean(externalLive?.stageActive || externalLive?.ppt?.kind === 'show'),
  );
  const [loading, setLoading] = useState(!externalInfo);
  const [refreshing, setRefreshing] = useState(false);
  const [identifying, setIdentifying] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [switchingExtend, setSwitchingExtend] = useState(false);
  const [restoringMirror, setRestoringMirror] = useState(false);
  const [selectedDisplayId, setSelectedDisplayId] = useState<number | null>(null);
  const mapHostRef = useRef<HTMLDivElement>(null);
  const [mapWidth, setMapWidth] = useState(compact ? 336 : 620);
  const mountedRef = useRef(true);
  const liveSigRef = useRef('');
  const actionLockRef = useRef(false);

  const busy = mutating || switchingExtend || restoringMirror;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (externalInfo) {
      setLocalInfo(externalInfo);
      setLoading(false);
    }
  }, [externalInfo]);

  useEffect(() => {
    if (externalLive) {
      setLocalIsPresenting(Boolean(externalLive.stageActive || externalLive.ppt?.kind === 'show'));
    }
  }, [externalLive]);

  const fetchTopology = useCallback(async (refresh = false) => {
    if (refresh) setRefreshing(true);
    try {
      const next = await api.getDisplayTopology(refresh ? { refresh: true } : undefined);
      if (!mountedRef.current) return;
      setLocalInfo(next);
      setLoading(false);
    } catch (err) {
      if (mountedRef.current && refresh) {
        message.error(cleanError(err));
      }
      if (mountedRef.current) setLoading(false);
    } finally {
      if (mountedRef.current && refresh) setRefreshing(false);
    }
  }, [message]);

  useEffect(() => {
    if (!externalInfo) {
      void fetchTopology(false);
    }
    if (!externalLive) {
      void api
        .getLiveState()
        .then((live) => {
          if (!mountedRef.current || !live) return;
          setLocalIsPresenting(Boolean(live.stageActive || live.ppt?.kind === 'show'));
        })
        .catch(() => {});
    }
    const off = api.onLiveState((live) => {
      if (!externalLive) {
        setLocalIsPresenting(Boolean(live.stageActive || live.ppt?.kind === 'show'));
      }
      const sig = [
        live.topology?.fingerprint ?? '',
        live.displayTopology ?? '',
        live.statusCode ?? '',
        live.resolvedStageDisplayId ?? '',
        live.resolvedPrompterDisplayId ?? '',
        live.effectivePrompterMode ?? '',
        live.prompterSafety?.reason ?? '',
        live.prompterSafety?.fused ? '1' : '0',
        live.prompterSafety?.warnOnly ? '1' : '0',
        live.prompterSafety?.overrideActive ? '1' : '0',
        live.pointer?.mode ?? '',
        live.pointer?.style ?? '',
        live.autoExtendOnFullMirror === false ? '0' : '1',
        live.tempUnmirrorActive ? '1' : '0',
        live.canAutoExtendMirror ? '1' : '0',
      ].join('|');
      if (sig !== liveSigRef.current) {
        liveSigRef.current = sig;
        void fetchTopology(false);
      }
    });
    return () => {
      off();
    };
  }, [externalInfo, externalLive, fetchTopology]);

  useEffect(() => {
    const el = mapHostRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 0) setMapWidth(w);
    };
    update();
    const obs = new ResizeObserver(update);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const info = localInfo;
  const displays = info?.topology.displays ?? [];
  const probeUnknown = info?.topology.probeStatus === 'unknown';
  const hasAnyMirrored = (info?.topology.mirroredDisplayIds.length ?? 0) > 0;

  // Clear selection if selected monitor was unplugged.
  useEffect(() => {
    if (selectedDisplayId !== null && !displays.some((d) => d.id === selectedDisplayId)) {
      setSelectedDisplayId(null);
    }
  }, [displays, selectedDisplayId]);

  const mapLayout = useMemo(
    () => computeDisplayBoxes(displays, mapWidth, compact),
    [displays, mapWidth, compact],
  );

  const selectedMonitor = useMemo(
    () => findDisplayById(displays, selectedDisplayId),
    [displays, selectedDisplayId],
  );

  const resolvedStageEntry = useMemo(
    () => findDisplayById(displays, info?.resolvedStageDisplayId),
    [displays, info?.resolvedStageDisplayId],
  );
  const resolvedPrompterEntry = useMemo(
    () => findDisplayById(displays, info?.resolvedPrompterDisplayId),
    [displays, info?.resolvedPrompterDisplayId],
  );
  const suggestedSafeEntry = useMemo(
    () => findDisplayById(displays, info?.prompterSafety.suggestedSafeDisplayId),
    [displays, info?.prompterSafety.suggestedSafeDisplayId],
  );

  const applyConfig = useCallback(
    async (patch: Partial<PresentationDisplayConfig> & { reset?: boolean }) => {
      if (busyRef.current || actionLockRef.current) return;
      actionLockRef.current = true;
      setMutating(true);
      try {
        const next = await api.setDisplayConfig(patch);
        if (!mountedRef.current) return;
        setLocalInfo(next);
        onChange?.(next);
        if (patch.reset) {
          message.success(t('已恢复自动分配', 'Reset to automatic display layout'));
        }
      } catch (err) {
        if (mountedRef.current) message.error(cleanError(err));
      } finally {
        actionLockRef.current = false;
        if (mountedRef.current) setMutating(false);
      }
    },
    [message, onChange],
  );

  const handleIdentify = useCallback(async () => {
    if (busyRef.current || actionLockRef.current || identifying) return;
    setIdentifying(true);
    try {
      await api.identifyDisplays();
    } catch (err) {
      if (mountedRef.current) message.error(cleanError(err));
    } finally {
      window.setTimeout(() => {
        if (mountedRef.current) setIdentifying(false);
      }, 600);
    }
  }, [identifying, message]);

  const handleOverride = useCallback(
    async (displayId: number | null) => {
      if (busyRef.current || actionLockRef.current) return;
      actionLockRef.current = true;
      setMutating(true);
      try {
        const next = await api.setMirrorOverride(displayId);
        if (!mountedRef.current) return;
        setLocalInfo(next);
        onChange?.(next);
      } catch (err) {
        if (mountedRef.current) message.error(cleanError(err));
      } finally {
        actionLockRef.current = false;
        if (mountedRef.current) setMutating(false);
      }
    },
    [message, onChange],
  );

  const handlePointerPatch = useCallback(
    async (patch: { mode?: StagePointerMode; style?: StagePointerStyle }) => {
      if (busyRef.current || actionLockRef.current) return;
      actionLockRef.current = true;
      setMutating(true);
      try {
        const updated = await api.setStagePointerPrefs(patch);
        if (!mountedRef.current) return;
        setLocalInfo((cur) => (cur ? { ...cur, pointer: updated } : cur));
      } catch (err) {
        if (mountedRef.current) message.error(cleanError(err));
      } finally {
        actionLockRef.current = false;
        if (mountedRef.current) setMutating(false);
      }
    },
    [message],
  );

  const handlePolicyChange = useCallback(
    async (policy: MirrorProtectionPolicy) => {
      if (busyRef.current || actionLockRef.current) return;
      actionLockRef.current = true;
      setMutating(true);
      try {
        await api.updateSettings({ displayPolicy: policy });
        const next = await api.getDisplayTopology();
        if (!mountedRef.current) return;
        setLocalInfo(next);
        onChange?.(next);
      } catch (err) {
        if (mountedRef.current) message.error(cleanError(err));
      } finally {
        actionLockRef.current = false;
        if (mountedRef.current) setMutating(false);
      }
    },
    [message, onChange],
  );

  const handleToggleAutoExtend = useCallback(
    async (checked: boolean) => {
      if (busyRef.current || actionLockRef.current) return;
      actionLockRef.current = true;
      setMutating(true);
      try {
        await api.updateSettings({ autoExtendOnFullMirror: checked });
        const next = await api.getDisplayTopology();
        if (!mountedRef.current) return;
        setLocalInfo(next);
        onChange?.(next);
      } catch (err) {
        if (mountedRef.current) message.error(cleanError(err));
      } finally {
        actionLockRef.current = false;
        if (mountedRef.current) setMutating(false);
      }
    },
    [message, onChange],
  );

  const handleEnterTempExtend = useCallback(async () => {
    if (busyRef.current || actionLockRef.current) return;
    actionLockRef.current = true;
    setSwitchingExtend(true);
    try {
      const res = await api.enterTempExtendMode();
      if (!mountedRef.current) return;
      if (res?.info) {
        setLocalInfo(res.info);
        onChange?.(res.info);
      } else {
        void fetchTopology(true);
      }
    } catch (err) {
      if (mountedRef.current) {
        message.error(tr('切换扩展模式失败：{0}', cleanError(err)));
      }
    } finally {
      actionLockRef.current = false;
      if (mountedRef.current) setSwitchingExtend(false);
    }
  }, [fetchTopology, message, onChange]);

  const handleRestoreTempMirror = useCallback(async () => {
    if (busyRef.current || actionLockRef.current) return;
    actionLockRef.current = true;
    setRestoringMirror(true);
    try {
      const res = await api.restoreTempMirrorMode();
      if (!mountedRef.current) return;
      if (res?.info) {
        setLocalInfo(res.info);
        onChange?.(res.info);
      } else {
        void fetchTopology(true);
      }
    } catch (err) {
      if (mountedRef.current) {
        message.error(tr('恢复屏幕镜像失败：{0}', cleanError(err)));
      }
    } finally {
      actionLockRef.current = false;
      if (mountedRef.current) setRestoringMirror(false);
    }
  }, [fetchTopology, message, onChange]);

  const isPresenting = externalLive
    ? Boolean(externalLive.stageActive || externalLive.ppt?.kind === 'show')
    : localIsPresenting;
  const canAutoExtend = Boolean(info?.canAutoExtendMirror && !info?.tempUnmirrorActive);
  const autoExtendEnabled = info?.autoExtendOnFullMirror !== false;

  const sameScreen = Boolean(
    info &&
      ((info.resolvedStageDisplayId !== null &&
        info.resolvedPrompterDisplayId === info.resolvedStageDisplayId) ||
        displays.length <= 1),
  );

  const config = info?.config ?? {
    stageDisplayId: 'auto' as const,
    prompterMode: 'console' as PrompterMode,
    prompterDisplayId: 'auto' as const,
  };
  const effectiveMode = info?.effectivePrompterMode ?? config.prompterMode;
  const displayedMode: PrompterMode =
    sameScreen && config.prompterMode === 'console' ? 'hud' : config.prompterMode;
  const safety = info?.prompterSafety;
  const pointer = info?.pointer ?? { mode: 'hover' as StagePointerMode, style: 'laser' as StagePointerStyle };
  const policy = info?.policy ?? 'smart-isolate';

  const selectPopupContainer = useCallback((triggerNode: HTMLElement) => {
    return (triggerNode.closest('.dlp-root') as HTMLElement | null) ?? document.body;
  }, []);

  const stageSelectOptions = useMemo(() => {
    const autoHint = resolvedStageEntry
      ? `${resolvedStageEntry.index} · ${resolvedStageEntry.name}`
      : '';
    return [
      {
        value: 'auto' as const,
        label: autoHint
          ? `${tr('自动分配')}（${autoHint}）`
          : tr('自动分配'),
        isAuto: true,
      },
      ...displays.map((d, idx) => {
        const name = displayFriendlyName(d, idx + 1);
        const mirrorLabel = d.isMirrored
          ? t(`镜像×${Math.max(2, d.mirrorCount)}`, `Mirrored ×${Math.max(2, d.mirrorCount)}`)
          : null;
        return {
          value: d.id,
          label: `${idx + 1} · ${name}${mirrorLabel ? ` (${mirrorLabel})` : ''}`,
          display: d,
          index: idx + 1,
          name,
          mirrorLabel,
        };
      }),
    ];
  }, [displays, resolvedStageEntry]);

  const prompterSelectOptions = useMemo(() => {
    const autoHint = resolvedPrompterEntry
      ? `${resolvedPrompterEntry.index} · ${resolvedPrompterEntry.name}`
      : '';
    return [
      {
        value: 'auto' as const,
        label: autoHint
          ? `${tr('自动分配')}（${autoHint}）`
          : tr('自动分配'),
        isAuto: true,
      },
      ...displays.map((d, idx) => {
        const name = displayFriendlyName(d, idx + 1);
        const warnSuffix = d.isMirrored
          ? compact
            ? t('⚠ 镜像中 · 观众可见', '⚠ Mirrored · Audience Visible')
            : t('⚠ 镜像中', '⚠ Mirrored')
          : null;
        return {
          value: d.id,
          label: `${idx + 1} · ${name}${warnSuffix ? ` · ${warnSuffix}` : ''}`,
          display: d,
          index: idx + 1,
          name,
          warnSuffix,
        };
      }),
    ];
  }, [compact, displays, resolvedPrompterEntry]);

  const activePolicyIdx = Math.max(
    0,
    POLICY_OPTIONS.findIndex((o) => o.value === policy),
  );

  const handlePolicyKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    let nextIdx = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (activePolicyIdx + 1) % POLICY_OPTIONS.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (activePolicyIdx - 1 + POLICY_OPTIONS.length) % POLICY_OPTIONS.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = POLICY_OPTIONS.length - 1;
    }
    if (nextIdx < 0) return;
    e.preventDefault();
    if (busy) return;
    void handlePolicyChange(POLICY_OPTIONS[nextIdx].value);
    const radios = e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]');
    radios[nextIdx]?.focus();
  };

  const blockedMessage = useMemo(() => {
    if (!safety?.fused) return null;
    switch (safety.reason) {
      case 'strict-policy-blocked':
        return t(
          '当前为「严格全熔断」策略，检测到镜像屏幕已暂停提词。',
          'Strict All policy active: mirroring detected, prompter paused.',
        );
      case 'probe-unknown-blocked':
        return t(
          '无法确认屏幕镜像状态，为防投屏泄露已暂停提词。',
          'Unable to verify display mirroring status; prompter paused for safety.',
        );
      case 'all-mirrored-blocked':
        return t(
          '所有屏幕均处于镜像状态，为防观众看到提词已自动拦截。',
          'All connected displays are mirrored; prompter blocked to protect your notes.',
        );
      default:
        return t(
          '所选提词屏处于镜像状态（观众可见），为防泄露已自动拦截提词。',
          'Selected prompter display is mirrored (audience visible); prompter blocked for privacy.',
        );
    }
  }, [safety]);

  const overrideTargetId =
    safety?.targetDisplayId ??
    info?.resolvedPrompterDisplayId ??
    displays.find((d) => d.isMirrored)?.id ??
    displays[0]?.id ??
    null;
  const overrideTargetEntry = findDisplayById(displays, overrideTargetId);

  const isAutoDefault =
    config.stageDisplayId === 'auto' &&
    config.prompterDisplayId === 'auto' &&
    config.prompterMode === 'console';

  const rolesOf = (display: DisplayTopologyItem) => {
    const isStage = info?.resolvedStageDisplayId === display.id;
    const isPrompter =
      effectiveMode !== 'none' &&
      info?.resolvedPrompterDisplayId === display.id &&
      !safety?.fused;
    const isBlockedPrompter =
      effectiveMode !== 'none' &&
      Boolean(safety?.fused) &&
      (safety?.targetDisplayId === display.id ||
        info?.resolvedPrompterDisplayId === display.id);
    const isOverriddenPrompter =
      isPrompter && Boolean(safety?.overrideActive) && safety?.targetDisplayId === display.id;
    return { isStage, isPrompter, isBlockedPrompter, isOverriddenPrompter };
  };

  const stageSelect = (
    <Select<number | 'auto'>
      size={compact ? 'small' : undefined}
      className={compact ? 'dlp-row__select' : 'dlp-full__select'}
      aria-label={tr('放映屏幕')}
      value={config.stageDisplayId}
      disabled={busy || displays.length === 0}
      getPopupContainer={compact ? selectPopupContainer : undefined}
      onChange={(val) => {
        if (busy) return;
        void applyConfig({ stageDisplayId: val });
      }}
      options={stageSelectOptions.map((opt) => ({
        value: opt.value,
        label: opt.label,
      }))}
      optionRender={(option) => {
        const raw = stageSelectOptions.find((o) => o.value === option.value);
        if (!raw || 'isAuto' in raw) {
          return <span className="dlp-select-opt__name">{option.label}</span>;
        }
        return (
          <div className="dlp-select-opt">
            <span className="dlp-select-opt__name">
              {raw.index} · {raw.name}
            </span>
            {raw.mirrorLabel && (
              <span className="dlp-select-opt__tag dlp-select-opt__tag--warn">
                {raw.mirrorLabel}
              </span>
            )}
          </div>
        );
      }}
    />
  );

  const prompterSelect = (
    <Select<number | 'auto'>
      size={compact ? 'small' : undefined}
      className={compact ? 'dlp-row__select' : 'dlp-full__select'}
      aria-label={tr('提词屏幕')}
      value={config.prompterDisplayId}
      disabled={busy || displays.length === 0}
      getPopupContainer={compact ? selectPopupContainer : undefined}
      onChange={(val) => {
        if (busy) return;
        void applyConfig({ prompterDisplayId: val });
      }}
      options={prompterSelectOptions.map((opt) => ({
        value: opt.value,
        label: opt.label,
      }))}
      optionRender={(option) => {
        const raw = prompterSelectOptions.find((o) => o.value === option.value);
        if (!raw || 'isAuto' in raw) {
          return <span className="dlp-select-opt__name">{option.label}</span>;
        }
        return (
          <div className="dlp-select-opt">
            <span className="dlp-select-opt__name">
              {raw.index} · {raw.name}
            </span>
            {raw.warnSuffix ? (
              <span className="dlp-select-opt__tag dlp-select-opt__tag--warn">
                {raw.warnSuffix}
              </span>
            ) : hasAnyMirrored ? (
              <span className="dlp-select-opt__tag dlp-select-opt__tag--safe">
                {t('独立安全', 'Safe')}
              </span>
            ) : null}
          </div>
        );
      }}
    />
  );

  // Approved Decision #1: Console is unavailable while Stage and Prompter share one screen.
  const modeControl = (
    <Segmented<PrompterMode>
      size={compact ? 'small' : undefined}
      aria-label={tr('提词方式')}
      value={displayedMode}
      disabled={busy}
      onChange={(mode) => {
        if (busy) return;
        void applyConfig({ prompterMode: mode });
      }}
      options={[
        {
          value: 'console',
          disabled: sameScreen,
          label: sameScreen ? (
            <Tooltip
              title={t(
                '放映与提词在同一块屏时仅支持防录屏悬浮窗或不显示',
                'When Stage and Prompter share one screen, only stealth Floating HUD or Off is supported.',
              )}
            >
              <span>{tr('演讲工作台')}</span>
            </Tooltip>
          ) : (
            tr('演讲工作台')
          ),
        },
        {
          value: 'hud',
          label: t('悬浮窗', 'Floating HUD'),
        },
        {
          value: 'none',
          label: t('不显示', 'Off'),
        },
      ]}
    />
  );

  // Inline mirror safety recovery / override / temporary-extend banners.
  const safetyAlerts = (
    <>
      {info?.tempUnmirrorActive && (
        <div className="dlp-alert dlp-alert--calm" role="status">
          <div className="dlp-alert__head">
            <RiComputerLine size={14} className="dlp-alert__icon" aria-hidden="true" />
            <span>
              {isPresenting
                ? tr('已临时切扩展 · 结束放映自动还原镜像')
                : t(
                    '已临时切扩展 · 可随时手动恢复镜像',
                    'Temporarily extended · restore mirroring anytime',
                  )}
            </span>
          </div>
          <div className="dlp-alert__actions">
            <Button
              size="small"
              loading={restoringMirror}
              disabled={mutating || switchingExtend}
              onClick={() => void handleRestoreTempMirror()}
            >
              {tr('立即恢复镜像')}
            </Button>
          </div>
        </div>
      )}

      {config.prompterMode !== 'none' && safety?.fused && blockedMessage && (
        <div className="dlp-alert" role="status">
          <div className="dlp-alert__head">
            <RiErrorWarningLine size={14} className="dlp-alert__icon" aria-hidden="true" />
            <span>{blockedMessage}</span>
          </div>
          <div className="dlp-alert__actions">
            {canAutoExtend && (
              <Button
                size="small"
                type="primary"
                loading={switchingExtend}
                disabled={mutating || restoringMirror}
                onClick={() => void handleEnterTempExtend()}
              >
                {switchingExtend
                  ? tr('正在临时切换为扩展模式…')
                  : tr('临时切扩展并开启提词')}
              </Button>
            )}
            {suggestedSafeEntry && (
              <Button
                size="small"
                type="primary"
                disabled={busy}
                onClick={() =>
                  void applyConfig({ prompterDisplayId: suggestedSafeEntry.display.id })
                }
              >
                {t(
                  `移至安全屏「${suggestedSafeEntry.name}」`,
                  `Move to safe screen "${suggestedSafeEntry.name}"`,
                )}
              </Button>
            )}
            {overrideTargetId != null && (
              <Button
                size="small"
                disabled={busy}
                onClick={() =>
                  confirmMirrorOverrideModal(modal, overrideTargetEntry?.name ?? null, () =>
                    handleOverride(overrideTargetId),
                  )
                }
              >
                {t('我已确认安全，临时显示', 'Confirm safe, show temporarily')}
              </Button>
            )}
          </div>
        </div>
      )}

      {config.prompterMode !== 'none' && safety?.overrideActive && (
        <div className="dlp-alert" role="status">
          <div className="dlp-alert__head">
            <RiErrorWarningLine size={14} className="dlp-alert__icon" aria-hidden="true" />
            <span>
              {t(
                '镜像屏临时放行中 · 注意投影隐私（仅当前会话有效，插拔显示器将自动撤销）',
                'Mirror override active · Check projector privacy (session only; auto-revokes on display change)',
              )}
            </span>
          </div>
          <div className="dlp-alert__actions">
            {canAutoExtend && (
              <Button
                size="small"
                type="primary"
                loading={switchingExtend}
                disabled={mutating || restoringMirror}
                onClick={() => void handleEnterTempExtend()}
              >
                {switchingExtend
                  ? tr('正在临时切换为扩展模式…')
                  : tr('临时切扩展并开启提词')}
              </Button>
            )}
            <Button size="small" disabled={busy} onClick={() => void handleOverride(null)}>
              {t('恢复保护', 'Restore protection')}
            </Button>
          </div>
        </div>
      )}

      {config.prompterMode !== 'none' && safety?.warnOnly && !safety.overrideActive && (
        <div className="dlp-alert" role="status">
          <div className="dlp-alert__head">
            <RiErrorWarningLine size={14} className="dlp-alert__icon" aria-hidden="true" />
            <span>
              {t(
                '当前为「仅警告不隐藏」策略，所选提词屏处于镜像状态，请注意观众投影隐私。',
                'Warn Only policy is active while the prompter display is mirrored. Check projector visibility.',
              )}
            </span>
          </div>
          {canAutoExtend && (
            <div className="dlp-alert__actions">
              <Button
                size="small"
                type="primary"
                loading={switchingExtend}
                disabled={mutating || restoringMirror}
                onClick={() => void handleEnterTempExtend()}
              >
                {switchingExtend
                  ? tr('正在临时切换为扩展模式…')
                  : tr('临时切扩展并开启提词')}
              </Button>
            </div>
          )}
        </div>
      )}
    </>
  );

  if (!compact) {
    const isSingle = displays.length === 1;
    const showsPrompter = config.prompterMode !== 'none';

    const modeHint = !showsPrompter
      ? t('只放映，不显示提词。', 'Present only, without the prompter.')
      : isSingle
        ? t(
            '只有一块屏幕时，提词显示在防录屏悬浮窗里。',
            'With one display, the prompter shows in a capture-protected floating HUD.',
          )
        : sameScreen
          ? t(
              '放映和提词在同一块屏幕，自动使用防录屏悬浮窗。',
              'Stage and prompter share one screen, so the capture-protected HUD is used.',
            )
          : config.prompterMode === 'console'
            ? t(
                '在提词屏打开演讲工作台，可预览下一页并控制翻页。',
                'Opens presenter view on the prompter screen, with next-slide preview and controls.',
              )
            : t(
                '在提词屏显示防录屏悬浮窗。',
                'Shows the capture-protected floating HUD on the prompter screen.',
              );

    const renderScreen = (display: DisplayTopologyItem, index: number) => {
      const { isStage, isPrompter, isBlockedPrompter, isOverriddenPrompter } = rolesOf(display);
      const mirrorText = probeUnknown
        ? t('镜像未知', 'Mirroring unknown')
        : display.isMirrored
          ? display.mirrorCount >= 2
            ? t(`镜像中 ×${display.mirrorCount}`, `Mirrored ×${display.mirrorCount}`)
            : t('镜像中', 'Mirrored')
          : null;
      return (
        <>
          <span className="dlp-screen__top">
            <span className="dlp-screen__num">{index}</span>
            <span className="dlp-screen__roles">
              {isStage && (
                <span className="dlp-role dlp-role--stage">{t('放映', 'Stage')}</span>
              )}
              {isOverriddenPrompter ? (
                <span className="dlp-role dlp-role--warn">{t('提词·放行', 'Override')}</span>
              ) : isPrompter ? (
                <span className="dlp-role dlp-role--prompter">{tr('提词')}</span>
              ) : isBlockedPrompter ? (
                <span className="dlp-role dlp-role--warn">{t('提词已拦截', 'Blocked')}</span>
              ) : null}
            </span>
          </span>
          <span className="dlp-screen__info">
            <span className="dlp-screen__name">{displayFriendlyName(display, index)}</span>
            <span className="dlp-screen__meta">
              {mirrorText ? (
                <span className="dlp-screen__mirror">{mirrorText}</span>
              ) : (
                <span>{display.internal ? t('内置', 'Built-in') : t('外接', 'External')}</span>
              )}
              <span>
                {Math.round(display.bounds.width)}×{Math.round(display.bounds.height)}
              </span>
            </span>
          </span>
        </>
      );
    };

    const only = isSingle ? displays[0] : null;
    const onlyAspect =
      only && only.bounds.width > 0 && only.bounds.height > 0
        ? Math.max(1.3, Math.min(2, only.bounds.width / only.bounds.height))
        : 1.6;

    return (
      <section className="settings-group dlp-full" data-setting-id="display-layout">
        <div className="dlp-full__head">
          <h2>{tr('放映与提词屏设置')}</h2>
          {displays.length > 0 && (
            <span className="dlp-full__count">
              {t(
                `${displays.length} 块屏幕`,
                `${displays.length} display${displays.length > 1 ? 's' : ''}`,
              )}
            </span>
          )}
          <div className="dlp-full__actions">
            {info && !isAutoDefault && (
              <Tooltip
                title={t(
                  '屏幕分配和提词方式恢复为自动，不影响激光笔和镜像策略',
                  'Resets screen assignment and prompter mode only; pointer and mirror policy stay as they are',
                )}
              >
                <button
                  type="button"
                  className="dlp-text-btn"
                  disabled={busy}
                  onClick={() => {
                    if (busy) return;
                    void applyConfig({ reset: true });
                  }}
                >
                  <RiArrowGoBackLine size={13} aria-hidden="true" />
                  <span>{t('恢复自动', 'Reset to Auto')}</span>
                </button>
              </Tooltip>
            )}
            {displays.length > 1 && (
              <Tooltip
                title={t(
                  '在每块屏幕上短暂显示编号，方便核对',
                  'Briefly show a number on each screen so you can match them',
                )}
              >
                <button
                  type="button"
                  className="dlp-text-btn"
                  disabled={busy || identifying}
                  onClick={() => {
                    if (busy) return;
                    void handleIdentify();
                  }}
                >
                  <RiFocus3Line size={13} aria-hidden="true" />
                  <span>{tr('识别屏幕')}</span>
                </button>
              </Tooltip>
            )}
            <Tooltip title={t('重新检测屏幕', 'Detect displays again')}>
              <button
                type="button"
                className="dlp-icon-btn"
                aria-label={t('重新检测屏幕', 'Detect displays again')}
                disabled={busy || refreshing}
                onClick={() => {
                  if (busy) return;
                  void fetchTopology(true);
                }}
              >
                <RiRefreshLine size={13} className={refreshing ? 'spin' : undefined} />
              </button>
            </Tooltip>
          </div>
        </div>

        <div className={`settings-group__body ${flashId === 'display-layout' ? 'is-flash' : ''}`}>
          <div className="dlp-stage" ref={mapHostRef}>
            {displays.length === 0 ? (
              <div className="dlp-map-empty">
                {loading ? (
                  <>
                    <RiLoader4Line size={14} className="spin" />
                    <span>{tr('正在检测屏幕拓扑…')}</span>
                  </>
                ) : (
                  <span>{t('未检测到可用显示器', 'No displays detected')}</span>
                )}
              </div>
            ) : only ? (
              <div className="dlp-solo">
                <div
                  className={`dlp-screen dlp-screen--solo ${only.isMirrored || probeUnknown ? 'is-mirrored' : ''}`}
                  style={{ aspectRatio: onlyAspect }}
                >
                  {renderScreen(only, 1)}
                </div>
                <div className="dlp-solo__text">
                  <p className="dlp-solo__lead">
                    {only.isMirrored
                      ? t(
                          '屏幕正在镜像，观众会看到和你一样的画面',
                          'This screen is mirrored: your audience sees what you see',
                        )
                      : showsPrompter
                        ? t('放映和提词共用这块屏幕', 'Stage and prompter share this screen')
                        : t('这块屏幕只用于放映', 'This screen is used for presenting only')}
                  </p>
                  <p>
                    {t(
                      '接上第二块屏幕后，可以分别指定放映屏和提词屏。',
                      'Connect a second display to assign stage and prompter separately.',
                    )}
                  </p>
                </div>
              </div>
            ) : (
              <>
                <div
                  className="dlp-map-canvas"
                  style={{ height: mapLayout.height }}
                  role="group"
                  aria-label={t('物理显示器排列图', 'Physical display arrangement')}
                >
                  {mapLayout.boxes.map(({ display, index, x, y, w, h }) => {
                    const isSelected = selectedDisplayId === display.id;
                    return (
                      <button
                        key={display.id}
                        type="button"
                        className={[
                          'dlp-screen',
                          display.isMirrored || probeUnknown ? 'is-mirrored' : '',
                          isSelected ? 'is-selected' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        style={{ left: x, top: y, width: w, height: h }}
                        disabled={busy}
                        aria-pressed={isSelected}
                        onClick={() => {
                          if (busy) return;
                          setSelectedDisplayId((cur) => (cur === display.id ? null : display.id));
                        }}
                      >
                        {renderScreen(display, index)}
                      </button>
                    );
                  })}
                </div>
                {/* Always present, so selecting a screen never shifts the rows below. */}
                <div className="dlp-stage__bar">
                  {selectedMonitor ? (
                    <>
                      <span className="dlp-stage__picked">
                        {selectedMonitor.index} · {selectedMonitor.name}
                      </span>
                      <span className="dlp-stage__btns">
                        <Button
                          size="small"
                          disabled={
                            busy || info?.resolvedStageDisplayId === selectedMonitor.display.id
                          }
                          onClick={() => {
                            if (busy) return;
                            void applyConfig({ stageDisplayId: selectedMonitor.display.id });
                          }}
                        >
                          {t('设为放映屏', 'Set as stage')}
                        </Button>
                        {showsPrompter && (
                          <Button
                            size="small"
                            disabled={
                              busy ||
                              info?.resolvedPrompterDisplayId === selectedMonitor.display.id
                            }
                            onClick={() => {
                              if (busy) return;
                              void applyConfig({ prompterDisplayId: selectedMonitor.display.id });
                            }}
                          >
                            {t('设为提词屏', 'Set as prompter')}
                          </Button>
                        )}
                      </span>
                    </>
                  ) : (
                    <span>
                      {t(
                        '点击屏幕可指定用途，设置会按显示器组合自动记住',
                        'Click a screen to assign it. Settings are remembered for each display setup',
                      )}
                    </span>
                  )}
                </div>
              </>
            )}
          </div>

          {safetyAlerts}

          {displays.length > 1 && (
            <div className="settings-row">
              <div className="settings-row__text">
                <h3>{tr('放映屏幕')}</h3>
                <p>{t('观众看到的那块屏幕。', 'The screen your audience sees.')}</p>
              </div>
              <div className="settings-row__control">{stageSelect}</div>
            </div>
          )}

          <div className="settings-row">
            <div className="settings-row__text">
              <h3>{tr('提词方式')}</h3>
              <p>{modeHint}</p>
            </div>
            <div className="settings-row__control">{modeControl}</div>
          </div>

          {displays.length > 1 && showsPrompter && (
            <div className="settings-row">
              <div className="settings-row__text">
                <h3>{tr('提词屏幕')}</h3>
                <p>{t('演讲时你自己看的那块屏幕。', 'The screen you read from while presenting.')}</p>
              </div>
              <div className="settings-row__control">{prompterSelect}</div>
            </div>
          )}

          {showPointerControls && (
            <>
              <div
                className={`settings-row ${flashId === 'display-pointer' ? 'is-flash' : ''}`}
                data-setting-id="display-pointer"
              >
                <div className="settings-row__text">
                  <h3>{tr('同步激光笔')}</h3>
                  <p>
                    {t(
                      '在演讲工作台的当前页预览上移动鼠标，大屏会同步显示指针。放映中按 L 键切换。',
                      'Point at the current slide in presenter view to show a pointer on stage. Press L while presenting to toggle.',
                    )}
                  </p>
                </div>
                <div className="settings-row__control">
                  <Segmented<StagePointerMode>
                    aria-label={tr('同步激光笔')}
                    value={pointer.mode}
                    disabled={busy}
                    onChange={(mode) => {
                      if (busy) return;
                      void handlePointerPatch({ mode });
                    }}
                    options={[
                      { value: 'hover', label: t('移入自动显示', 'Auto on hover') },
                      { value: 'press', label: t('按住左键', 'Hold click') },
                      { value: 'off', label: t('关闭', 'Off') },
                    ]}
                  />
                </div>
              </div>
              {pointer.mode !== 'off' && (
                <div className="settings-row">
                  <div className="settings-row__text">
                    <h3>{t('指针样式', 'Pointer style')}</h3>
                  </div>
                  <div className="settings-row__control">
                    <Segmented<StagePointerStyle>
                      aria-label={t('指针样式', 'Pointer style')}
                      value={pointer.style}
                      disabled={busy}
                      onChange={(style) => {
                        if (busy) return;
                        void handlePointerPatch({ style });
                      }}
                      options={[
                        {
                          value: 'laser',
                          label: (
                            <span className="settings-seg-opt">
                              <span className="dlp-laser-dot" aria-hidden="true" />
                              {tr('激光红点')}
                            </span>
                          ),
                        },
                        {
                          value: 'cursor',
                          label: (
                            <span className="settings-seg-opt">
                              <RiCursorLine size={13} aria-hidden="true" />
                              {t('经典光标', 'Classic Cursor')}
                            </span>
                          ),
                        },
                      ]}
                    />
                  </div>
                </div>
              )}
            </>
          )}

          {showPolicyControls && (
            <>
              <div
                className={`settings-row settings-row--stacked ${flashId === 'display-policy' ? 'is-flash' : ''}`}
                data-setting-id="display-policy"
              >
                <div className="settings-row__text">
                  <h3>{tr('镜像防泄露策略')}</h3>
                  <p>
                    {t(
                      '屏幕镜像时，观众会看到和你一样的画面。选择这时如何处理提词。',
                      'When a screen is mirrored, your audience sees what you see. Choose what happens to the prompter.',
                    )}
                  </p>
                </div>
                <div className="settings-row__control">
                  <div
                    className="style-picker style-picker--3col dlp-policy"
                    role="radiogroup"
                    aria-label={tr('镜像防泄露策略')}
                    onKeyDown={handlePolicyKeyDown}
                  >
                    {POLICY_OPTIONS.map((opt, idx) => {
                      const active = policy === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          tabIndex={idx === activePolicyIdx ? 0 : -1}
                          aria-checked={active}
                          disabled={busy}
                          className={`style-option ${active ? 'is-active' : ''}`}
                          onClick={() => {
                            if (!busy && !active) void handlePolicyChange(opt.value);
                          }}
                        >
                          <span className="style-option__head">
                            <strong>
                              {opt.title()}
                              {opt.isDefault && (
                                <span className="dlp-policy__default">{t('默认', 'Default')}</span>
                              )}
                            </strong>
                            {active && <span className="style-option__dot" aria-hidden="true" />}
                          </span>
                          <span className="style-option__desc">{opt.desc()}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div
                className={`settings-row dlp-auto-extend ${flashId === 'display-auto-extend' ? 'is-flash' : ''} ${policy !== 'smart-isolate' ? 'is-disabled' : ''}`}
                data-setting-id="display-auto-extend"
              >
                <div className="settings-row__text">
                  <h3>{tr('双屏镜像放映时自动临时切扩展')}</h3>
                  <p>
                    {tr('全镜像放映时自动切换为扩展模式（大屏放 PPT、笔记本看工作台），结束放映自动还原镜像')}
                  </p>
                  {policy === 'strict-all' && (
                    <p className="dlp-auto-extend__hint">
                      {t(
                        '当前为「严格全熔断」策略，已停用自动临时切扩展。',
                        'Disabled while Strict All mirror protection is active.',
                      )}
                    </p>
                  )}
                  {policy === 'warn-only' && (
                    <p className="dlp-auto-extend__hint">
                      {t(
                        '当前为「仅警告不隐藏」策略，放映时不会自动切换扩展模式；改回「智能隔离」后生效。',
                        'Auto-extend is inactive under Warn Only; switch back to Smart Isolate to enable it.',
                      )}
                    </p>
                  )}
                </div>
                <div className="settings-row__control">
                  <Switch
                    checked={autoExtendEnabled}
                    disabled={busy || policy !== 'smart-isolate'}
                    aria-label={tr('双屏镜像放映时自动临时切扩展')}
                    onChange={(checked) => {
                      if (busy || policy !== 'smart-isolate') return;
                      void handleToggleAutoExtend(checked);
                    }}
                  />
                </div>
              </div>
            </>
          )}
        </div>
      </section>
    );
  }

  return (
    <div
      className={`dlp-root dlp-root--compact ${flashId === 'display-layout' ? 'is-flash' : ''}`}
      data-setting-id="display-layout"
    >
      {/* Header */}
      <div className="dlp-head">
        <div className="dlp-head__title">
          <RiComputerLine size={14} aria-hidden="true" />
          <span>{tr('放映与提词屏设置')}</span>
          {displays.length > 0 && (
            <span className="dlp-head__count">
              {t(`· ${displays.length} 块屏幕`, `· ${displays.length} display${displays.length > 1 ? 's' : ''}`)}
            </span>
          )}
        </div>
        <div className="dlp-head__actions">
          <Tooltip title={t('刷新屏幕拓扑', 'Refresh display topology')}>
            <button
              type="button"
              className="dlp-icon-btn"
              aria-label={t('刷新屏幕拓扑', 'Refresh display topology')}
              disabled={busy || refreshing}
              onClick={() => {
                if (busy) return;
                void fetchTopology(true);
              }}
            >
              <RiRefreshLine size={13} className={refreshing ? 'spin' : undefined} />
            </button>
          </Tooltip>
        </div>
      </div>

      {/* Physical Monitor Map */}
      <div className="dlp-map-shell" ref={mapHostRef}>
        {loading && displays.length === 0 ? (
          <div className="dlp-map-empty">
            <RiLoader4Line size={14} className="spin" />
            <span>{tr('正在检测屏幕拓扑…')}</span>
          </div>
        ) : displays.length === 0 ? (
          <div className="dlp-map-empty">
            <span>{t('未检测到可用显示器', 'No displays detected')}</span>
          </div>
        ) : (
          <>
            <div
              className="dlp-map-canvas"
              style={{ height: mapLayout.height }}
              role="group"
              aria-label={t('物理显示器排列图', 'Physical display arrangement')}
            >
              {mapLayout.boxes.map((box) => {
                const { display, index } = box;
                const name = displayFriendlyName(display, index);
                const { isStage, isPrompter, isBlockedPrompter, isOverriddenPrompter } =
                  rolesOf(display);
                const isSelected = selectedDisplayId === display.id;

                const securityTag = probeUnknown
                  ? { kind: 'warn' as const, text: t('镜像未知', 'Unknown') }
                  : display.isMirrored
                    ? {
                        kind: 'warn' as const,
                        text:
                          display.mirrorCount >= 2
                            ? t(`镜像组 ×${display.mirrorCount}`, `Mirror ×${display.mirrorCount}`)
                            : t('镜像中', 'Mirrored'),
                      }
                    : hasAnyMirrored
                      ? { kind: 'safe' as const, text: t('独立安全', 'Safe') }
                      : {
                          kind: 'neutral' as const,
                          text: display.internal ? t('内置屏', 'Built-in') : t('外接屏', 'External'),
                        };

                const res = `${Math.round(display.bounds.width)}×${Math.round(display.bounds.height)}`;
                const tooltipTitle = `${index} · ${name} (${res}) · ${securityTag.text}`;

                return (
                  <Tooltip key={display.id} title={tooltipTitle} mouseEnterDelay={0.35}>
                    <button
                      type="button"
                      className={[
                        'dlp-monitor',
                        display.isMirrored || probeUnknown ? 'is-mirrored' : '',
                        isStage ? 'is-stage' : '',
                        isPrompter ? 'is-prompter' : '',
                        isSelected ? 'is-selected' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      style={{
                        left: box.x,
                        top: box.y,
                        width: box.w,
                        height: box.h,
                      }}
                      disabled={busy}
                      aria-pressed={isSelected}
                      aria-label={tooltipTitle}
                      onClick={() => {
                        if (busy) return;
                        setSelectedDisplayId((cur) => (cur === display.id ? null : display.id));
                      }}
                    >
                      <div className="dlp-monitor__top">
                        <span className="dlp-monitor__num">{index}</span>
                        <span className={`dlp-pill dlp-pill--${securityTag.kind}`}>
                          {securityTag.text}
                        </span>
                      </div>

                      <div className="dlp-monitor__name">{name}</div>

                      <div className="dlp-monitor__roles">
                        {isStage && (
                          <span className="dlp-pill dlp-pill--stage">
                            {t('放映', 'Stage')}
                          </span>
                        )}
                        {isOverriddenPrompter ? (
                          <span className="dlp-pill dlp-pill--warn">
                            {t('提词·放行', 'Prompter · Override')}
                          </span>
                        ) : isPrompter ? (
                          <span className="dlp-pill dlp-pill--prompter">
                            {tr('提词')}
                          </span>
                        ) : isBlockedPrompter ? (
                          <span className="dlp-pill dlp-pill--blocked">
                            {t('提词已拦截', 'Blocked')}
                          </span>
                        ) : null}
                      </div>
                    </button>
                  </Tooltip>
                );
              })}
            </div>

            {selectedMonitor && (
              <div className="dlp-map-inspect">
                <div className="dlp-map-inspect__meta">
                  <strong>
                    {selectedMonitor.index} · {selectedMonitor.name}
                  </strong>
                  <span className="dlp-map-inspect__res">
                    {Math.round(selectedMonitor.display.bounds.width)}×
                    {Math.round(selectedMonitor.display.bounds.height)}
                  </span>
                </div>
                <div className="dlp-map-inspect__btns">
                  <Button
                    size="small"
                    disabled={busy || info?.resolvedStageDisplayId === selectedMonitor.display.id}
                    onClick={() => {
                      if (busy) return;
                      void applyConfig({ stageDisplayId: selectedMonitor.display.id });
                    }}
                  >
                    {t('设为放映屏', 'Set Stage')}
                  </Button>
                  {config.prompterMode !== 'none' && (
                    <Button
                      size="small"
                      disabled={
                        busy || info?.resolvedPrompterDisplayId === selectedMonitor.display.id
                      }
                      onClick={() => {
                        if (busy) return;
                        void applyConfig({ prompterDisplayId: selectedMonitor.display.id });
                      }}
                    >
                      {t('设为提词屏', 'Set Prompter')}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* 3-Row Decoupled Controls */}
      <div className="dlp-controls">
        {/* Row 1: Stage Display + Identify Displays */}
        <div className="dlp-row">
          <span className="dlp-row__label">{tr('放映屏幕')}</span>
          <div className="dlp-row__ctrl">
            {stageSelect}
            <Tooltip title={t('在每块物理屏幕上短暂显示大号数字角标以核对位置', 'Flash numbered badges on each screen to verify layout')}>
              <Button
                size="small"
                icon={<RiFocus3Line size={13} />}
                loading={identifying}
                disabled={busy || displays.length === 0}
                onClick={() => {
                  if (busy) return;
                  void handleIdentify();
                }}
              >
                {tr('识别屏幕')}
              </Button>
            </Tooltip>
          </div>
        </div>

        {/* Row 2: Prompter Mode (Approved Decision #1: disable Console on same/single screen) */}
        <div className="dlp-row">
          <span className="dlp-row__label">{tr('提词方式')}</span>
          <div className="dlp-row__ctrl">
            {modeControl}
          </div>
          {sameScreen && config.prompterMode !== 'none' && (
            <p className="dlp-row__note">
              {t(
                '放映与提词在同一块屏时，自动使用防录屏悬浮窗。',
                'Using stealth Floating HUD automatically while Stage and Prompter share one screen.',
              )}
            </p>
          )}
        </div>

        {/* Row 3: Prompter Screen (hidden when prompterMode === 'none') */}
        {config.prompterMode !== 'none' && (
          <div className="dlp-row">
            <span className="dlp-row__label">{tr('提词屏幕')}</span>
            <div className="dlp-row__ctrl">
              {prompterSelect}
            </div>
          </div>
        )}
      </div>

      {safetyAlerts}

      {/* Footer */}
      <div className="dlp-foot">
        <span className="dlp-foot__status">
          <RiCheckLine size={12} aria-hidden="true" />
          <span>
            {t(
              '已自动记住当前显示器组合配置',
              'Automatically remembered for this display setup',
            )}
          </span>
        </span>
        <Button
          size="small"
          type="text"
          icon={<RiRestartLine size={12} />}
          disabled={busy || isAutoDefault}
          onClick={() => {
            if (busy) return;
            void applyConfig({ reset: true });
          }}
        >
          {t('恢复自动', 'Reset to Auto')}
        </Button>
      </div>
    </div>
  );
}
