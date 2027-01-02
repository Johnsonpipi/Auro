import type { PptState } from './types';

// Pure, orthogonal window visibility state machine for Auro.
// Zero Electron runtime imports so `node --test` verifies every invariant directly.

export type LegacyDisplayTopology = 'single' | 'dual-extended' | 'mirrored' | 'probing';
export type DisplayTopology = LegacyDisplayTopology | 'multi-extended' | 'partial-mirrored';
export type PresentationPlayer = 'none' | 'stage' | 'powerpoint';
export type DualSurface = 'console' | 'hud';
export type ActivePrompterSurface = 'none' | 'console' | 'hud';
export type PrepCollapsedMode = 'none' | 'auto' | 'manual';
export type LegacyPrompterStatusCode = 'mirror-fused' | 'no-stealth' | 'console-live' | 'hud-live' | 'ready';
export type PrompterStatusCode = LegacyPrompterStatusCode | 'mirror-override' | 'partial-mirrored-safe';

export type MirrorProbeStatus = 'ok' | 'unknown';
export type PrompterMode = 'console' | 'hud' | 'none';
export type MirrorProtectionPolicy = 'smart-isolate' | 'strict-all' | 'warn-only';

export interface PresentationDisplayConfig {
  stageDisplayId: number | 'auto';
  prompterMode: PrompterMode;
  prompterDisplayId: number | 'auto';
}

export const DEFAULT_PRESENTATION_DISPLAY_CONFIG: Readonly<PresentationDisplayConfig> = Object.freeze({
  stageDisplayId: 'auto',
  prompterMode: 'console',
  prompterDisplayId: 'auto',
});

export type PrompterSafetyReason =
  | 'safe'
  | 'partial-mirrored-safe'
  | 'mirrored-display-blocked'
  | 'all-mirrored-blocked'
  | 'strict-policy-blocked'
  | 'probe-unknown-blocked'
  | 'override-active'
  | 'prompter-disabled';

export interface PrompterSafetyAssessment {
  allowed: boolean;
  fused: boolean;
  warnOnly: boolean;
  reason: PrompterSafetyReason;
  targetDisplayId: number | null;
  suggestedSafeDisplayId: number | null;
  /** True when the user explicitly activated a session-scoped mirror override on the target display. */
  overrideActive: boolean;
}

export interface DisplayDescriptor {
  id: number;
  internal: boolean;
  primary?: boolean;
  isMirrored?: boolean;
  mirrorCount?: number;
  label?: string;
}

export interface DerivedContext {
  presentation: {
    active: boolean;
    player: PresentationPlayer;
  };
  display: {
    topology: LegacyDisplayTopology;
    mirrorFused: boolean;
    stageDisplayId: number | null;
    speakerDisplayId: number | null;
  };
  stealth: boolean;
}

export interface RuntimeControlState {
  /** Whether the user manually opened the floating HUD outside a presentation (default false). */
  idleHudOpen: boolean;
  /** Prompter visibility during an active presentation; initialized on entry, reset to null on exit. */
  sessionPrompterVisible: boolean | null;
  /** Dual-extended Stage surface during an active show; initialized to 'console', reset to null on exit. */
  sessionDualSurface: DualSurface | null;
  /** Whether dual-extended audience/speaker displays are swapped; reset to false on exit. */
  swapped: boolean;
  /** Main Prep window state: normal / auto-collapsed for show / manually collapsed to Mini. */
  prepCollapsed: PrepCollapsedMode;
  /** Floating HUD click-through lock (default true, toggled via Alt+Cmd+M). */
  hudClickThrough: boolean;
}

export interface ResolvedVisibility<TStatus extends PrompterStatusCode = LegacyPrompterStatusCode> {
  prompterActive: boolean;
  activePrompterSurface: ActivePrompterSurface;
  showPresenterConsole: boolean;
  showFloatingHud: boolean;
  showMiniController: boolean;
  showPrepWindow: boolean;
  /** Hard placement boundary: locks cardsHud & miniWindow onto this display during dual-extended shows (never stageDisplayId). */
  safeOverlayDisplayId: number | null;
  statusCode: TStatus;
}

export interface AutoDisplayAssignment {
  stageDisplayId: number | null;
  prompterDisplayId: number | null;
  defaultPrompterMode: PrompterMode;
}

export interface DecoupledDisplayInput {
  displays: readonly DisplayDescriptor[];
  probeStatus: MirrorProbeStatus;
  /** Legacy master switch (default true). When false, mirror safety checks are bypassed. */
  mirrorFuseEnabled: boolean;
  policy: MirrorProtectionPolicy;
  config: PresentationDisplayConfig;
  /** Session-scoped explicit user override for a specific mirrored display ID (cleared on any display change). */
  mirrorOverrideDisplayId: number | null;
  optimisticHideActive: boolean;
  player: PresentationPlayer;
}

export interface DecoupledDisplayContext {
  topology: DisplayTopology;
  probeStatus: MirrorProbeStatus;
  mirroredDisplayIds: number[];
  safeDisplayIds: number[];
  stageDisplayId: number | null;
  prompterDisplayId: number | null;
  effectivePrompterMode: PrompterMode;
  safety: PrompterSafetyAssessment;
  /** Hard fence of display IDs where prompter/mini overlays are permitted to appear or be dragged. */
  allowedOverlayDisplayIds: number[];
  mirrorFused: boolean;
}

export interface DecoupledVisibilityMeta {
  presentationActive: boolean;
  player: PresentationPlayer;
  stealth: boolean;
}

export interface DecoupledVisibilityResult extends ResolvedVisibility<PrompterStatusCode> {
  prompterDisplayId: number | null;
  stageDisplayId: number | null;
  effectivePrompterMode: PrompterMode;
  allowedOverlayDisplayIds: number[];
  safety: PrompterSafetyAssessment;
  pointerSyncEligible: boolean;
}

export interface ClampedOverlayDisplay {
  displayId: number | null;
  clamped: boolean;
}

export interface DisplayContextInput {
  displays: readonly DisplayDescriptor[];
  mirrorFused: boolean;
  optimisticHideActive: boolean;
  swapped: boolean;
  player: PresentationPlayer;
}

export interface PresentationTransitionParams {
  wasPresenting: boolean;
  prevPlayer: PresentationPlayer;
  nextPptKind: PptState['kind'];
  nextStageActive: boolean;
  prepVisible: boolean;
  mirrorFused: boolean;
  autoShowOnPresent: boolean;
}

export type PrepWindowAction = 'none' | 'collapse' | 'restore';

export interface PresentationTransitionResult {
  state: RuntimeControlState;
  presentationActive: boolean;
  player: PresentationPlayer;
  prepAction: PrepWindowAction;
}

export function createRuntimeControlState(): RuntimeControlState {
  return {
    idleHudOpen: false,
    sessionPrompterVisible: null,
    sessionDualSurface: null,
    swapped: false,
    prepCollapsed: 'none',
    hudClickThrough: true,
  };
}

/**
 * Derives read-only display topology and stage/speaker display IDs from OS displays and probe flags.
 * - `optimisticHideActive` -> `topology = 'probing'` (0ms fail-closed hide without flashing Prep)
 * - `mirrorFused` -> `topology = 'mirrored'` (all overlays blocked)
 * - 2+ displays (extended):
 *   - PowerPoint: audience is external, speaker overlays default to internal laptop display
 *   - Stage / idle: default audience = first external, speaker = internal; `swapped` flips them
 * - 1 display -> `topology = 'single'`
 */
export function deriveDisplayContext(input: DisplayContextInput): DerivedContext['display'] {
  const internal = input.displays.find((d) => d.internal) ?? input.displays[0] ?? null;
  const external = internal ? (input.displays.find((d) => d.id !== internal.id) ?? null) : null;

  if (input.optimisticHideActive) {
    return {
      topology: 'probing',
      mirrorFused: input.mirrorFused,
      stageDisplayId: null,
      speakerDisplayId: null,
    };
  }

  if (input.mirrorFused) {
    return {
      topology: 'mirrored',
      mirrorFused: true,
      stageDisplayId: null,
      speakerDisplayId: null,
    };
  }

  if (internal && external) {
    if (input.player === 'powerpoint') {
      return {
        topology: 'dual-extended',
        mirrorFused: false,
        stageDisplayId: external.id,
        speakerDisplayId: internal.id,
      };
    }
    return {
      topology: 'dual-extended',
      mirrorFused: false,
      stageDisplayId: input.swapped ? internal.id : external.id,
      speakerDisplayId: input.swapped ? external.id : internal.id,
    };
  }

  return {
    topology: 'single',
    mirrorFused: false,
    stageDisplayId: null,
    speakerDisplayId: null,
  };
}

/**
 * Pure single-source-of-truth visibility resolver mapping `(DerivedContext, RuntimeControlState)`
 * to exact window visibility, active prompter surface, overlay display lock, and status code.
 */
export function resolveWindowVisibility(
  ctx: DerivedContext,
  state: RuntimeControlState,
): ResolvedVisibility {
  // 1. Topology probing (optimistic hide): hide all overlays synchronously with 0 debounce,
  //    NEVER flash or restore prepWindow mid-probe.
  if (ctx.display.topology === 'probing') {
    return {
      prompterActive: false,
      activePrompterSurface: 'none',
      showPresenterConsole: false,
      showFloatingHud: false,
      showMiniController: false,
      showPrepWindow: state.prepCollapsed === 'none',
      safeOverlayDisplayId: null,
      statusCode: ctx.display.mirrorFused ? 'mirror-fused' : !ctx.stealth ? 'no-stealth' : 'ready',
    };
  }

  // 2. Mirror fuse active: strictly hide all overlays to prevent projector leak.
  //    - Idle (!presentation.active): auto-restore prepWindow so Windows never locks out with 0 windows.
  //    - Presenting (presentation.active): NEVER pop prepWindow onto a mirrored projector.
  if (ctx.display.mirrorFused || ctx.display.topology === 'mirrored') {
    return {
      prompterActive: false,
      activePrompterSurface: 'none',
      showPresenterConsole: false,
      showFloatingHud: false,
      showMiniController: false,
      showPrepWindow: !ctx.presentation.active ? true : state.prepCollapsed === 'none',
      safeOverlayDisplayId: null,
      statusCode: 'mirror-fused',
    };
  }

  // 3. Active presentation (single-screen or dual-extended).
  if (ctx.presentation.active) {
    const wantsPrompter = state.sessionPrompterVisible ?? false;
    const isDualStage =
      ctx.presentation.player === 'stage' && ctx.display.topology === 'dual-extended';
    const dualSurface: DualSurface = state.sessionDualSurface ?? 'console';

    const showPresenterConsole = isDualStage && dualSurface === 'console' && wantsPrompter;
    const showFloatingHud = wantsPrompter && !showPresenterConsole;
    const showMiniController = state.prepCollapsed !== 'none' && !showPresenterConsole;
    const showPrepWindow = state.prepCollapsed === 'none';
    const safeOverlayDisplayId =
      ctx.display.topology === 'dual-extended' ? ctx.display.speakerDisplayId : null;
    const activePrompterSurface: ActivePrompterSurface = showPresenterConsole
      ? 'console'
      : showFloatingHud
        ? 'hud'
        : 'none';
    const prompterActive = showPresenterConsole || showFloatingHud;
    const statusCode: LegacyPrompterStatusCode = !ctx.stealth
      ? 'no-stealth'
      : showPresenterConsole
        ? 'console-live'
        : showFloatingHud
          ? 'hud-live'
          : 'ready';

    return {
      prompterActive,
      activePrompterSurface,
      showPresenterConsole,
      showFloatingHud,
      showMiniController,
      showPrepWindow,
      safeOverlayDisplayId,
      statusCode,
    };
  }

  // 4. Idle / preparation mode.
  const showFloatingHud = state.idleHudOpen;
  const showMiniController = state.prepCollapsed !== 'none';
  const showPrepWindow = state.prepCollapsed === 'none';
  const activePrompterSurface: ActivePrompterSurface = showFloatingHud ? 'hud' : 'none';
  const statusCode: LegacyPrompterStatusCode = !ctx.stealth
    ? 'no-stealth'
    : showFloatingHud
      ? 'hud-live'
      : 'ready';

  return {
    prompterActive: showFloatingHud,
    activePrompterSurface,
    showPresenterConsole: false,
    showFloatingHud,
    showMiniController,
    showPrepWindow,
    safeOverlayDisplayId: null,
    statusCode,
  };
}

/**
 * Enforces the `safeOverlayDisplayId` audience-privacy boundary for both `cardsHud` and `miniWindow`
 * (placement and drag clamping).
 * - Dual-extended Stage: redirects any candidate equal to `stageDisplayId` (or missing) to `speakerDisplayId`.
 * - Dual-extended PowerPoint: redirects any non-internal candidate (or missing) to `internal` (`speakerDisplayId`),
 *   because PowerPoint's own audience projector may sit on any external monitor.
 * - Idle / single-screen: preserves candidate display untouched.
 */
export function resolveSafeOverlayDisplay<T extends DisplayDescriptor>(
  candidate: T | null | undefined,
  displays: readonly T[],
  fallback: T,
  ctx: DerivedContext,
  resolved: Pick<ResolvedVisibility<PrompterStatusCode>, 'safeOverlayDisplayId'>,
): T {
  if (resolved.safeOverlayDisplayId !== null) {
    const safeDisplay = displays.find((d) => d.id === resolved.safeOverlayDisplayId);
    if (safeDisplay) {
      if (ctx.presentation.player === 'powerpoint') {
        if (!candidate || !candidate.internal) return safeDisplay;
        return candidate;
      }
      if (!candidate || candidate.id === ctx.display.stageDisplayId) {
        return safeDisplay;
      }
    }
  }
  return candidate ?? fallback;
}

/**
 * Handles presentation lifecycle transitions (entry, player switch, transient PowerPoint errors, and exit).
 * - Preserves `sessionPrompterVisible` across PowerPoint transient `ppt.kind === 'error'` (-1712 timeouts).
 * - Initializes `sessionPrompterVisible = autoShowOnPresent || idleHudOpen` on presentation entry.
 * - Enforces the `prepVisible` guard before setting `prepCollapsed = 'auto'`.
 * - Tears down `session*` and `swapped` on exit, restoring Prep ONLY if `prepCollapsed === 'auto'`.
 */
export function applyPresentationTransition(
  state: RuntimeControlState,
  params: PresentationTransitionParams,
): PresentationTransitionResult {
  const {
    wasPresenting,
    prevPlayer,
    nextPptKind,
    nextStageActive,
    prepVisible,
    mirrorFused,
    autoShowOnPresent,
  } = params;

  // PowerPoint transient error (-1712 AppleEvent timeout): keep session intact until explicit 'edit' or 'none'.
  if (wasPresenting && prevPlayer === 'powerpoint' && !nextStageActive && nextPptKind === 'error') {
    return {
      state,
      presentationActive: true,
      player: 'powerpoint',
      prepAction: 'none',
    };
  }

  const nextPresenting = nextStageActive || nextPptKind === 'show';
  const nextPlayer: PresentationPlayer = nextStageActive
    ? 'stage'
    : nextPptKind === 'show'
      ? 'powerpoint'
      : 'none';

  // Entering presentation from idle.
  if (!wasPresenting && nextPresenting) {
    const shouldAutoCollapse = state.prepCollapsed === 'none' && prepVisible && !mirrorFused;
    return {
      state: {
        ...state,
        sessionPrompterVisible: autoShowOnPresent || state.idleHudOpen,
        sessionDualSurface: nextPlayer === 'stage' ? 'console' : null,
        swapped: false,
        prepCollapsed: shouldAutoCollapse ? 'auto' : state.prepCollapsed,
      },
      presentationActive: true,
      player: nextPlayer,
      prepAction: shouldAutoCollapse ? 'collapse' : 'none',
    };
  }

  // Staying in presentation (possibly switching between Stage and PowerPoint).
  if (wasPresenting && nextPresenting) {
    if (prevPlayer !== nextPlayer) {
      return {
        state: {
          ...state,
          sessionPrompterVisible:
            state.sessionPrompterVisible ?? (autoShowOnPresent || state.idleHudOpen),
          sessionDualSurface: nextPlayer === 'stage' ? 'console' : null,
          swapped: false,
        },
        presentationActive: true,
        player: nextPlayer,
        prepAction: 'none',
      };
    }
    return {
      state,
      presentationActive: true,
      player: nextPlayer,
      prepAction: 'none',
    };
  }

  // Exiting presentation cleanly ('edit' or 'none').
  if (wasPresenting && !nextPresenting) {
    const shouldRestorePrep = state.prepCollapsed === 'auto';
    return {
      state: {
        ...state,
        sessionPrompterVisible: null,
        sessionDualSurface: null,
        swapped: false,
        prepCollapsed: shouldRestorePrep ? 'none' : state.prepCollapsed,
      },
      presentationActive: false,
      player: 'none',
      prepAction: shouldRestorePrep ? 'restore' : 'none',
    };
  }

  // Remaining idle.
  return {
    state,
    presentationActive: false,
    player: 'none',
    prepAction: 'none',
  };
}

/**
 * `Alt+Cmd+H` / `prompter:toggle`: toggles `sessionPrompterVisible` while presenting
 * (including dual-screen Presenter Console), or `idleHudOpen` when idle.
 */
export function applyTogglePrompter(
  state: RuntimeControlState,
  presentationActive: boolean,
): RuntimeControlState {
  if (presentationActive) {
    return {
      ...state,
      sessionPrompterVisible: !(state.sessionPrompterVisible ?? false),
    };
  }
  return {
    ...state,
    idleHudOpen: !state.idleHudOpen,
  };
}

/**
 * Explicit visibility setter (used by Mini Row 1 switch and StatusPanel switch).
 * Scoped strictly to `sessionPrompterVisible` during presentations and `idleHudOpen` when idle.
 */
export function applySetPrompterVisible(
  state: RuntimeControlState,
  visible: boolean,
  presentationActive: boolean,
): RuntimeControlState {
  const flag = Boolean(visible);
  if (presentationActive) {
    return state.sessionPrompterVisible === flag ? state : { ...state, sessionPrompterVisible: flag };
  }
  return state.idleHudOpen === flag ? state : { ...state, idleHudOpen: flag };
}

/**
 * Closing the Presenter Console window (`×`) ONLY hides the prompter for this session
 * (`sessionPrompterVisible = false`) without switching `sessionDualSurface` to `'hud'`
 * and without touching `idleHudOpen`.
 */
export function applyClosePresenterConsole(state: RuntimeControlState): RuntimeControlState {
  return state.sessionPrompterVisible === false ? state : { ...state, sessionPrompterVisible: false };
}

/**
 * Switching between Presenter Console and Floating HUD during a dual-extended Stage show.
 * Makes the chosen surface visible without mutating `idleHudOpen`.
 */
export function applySetDualSurface(
  state: RuntimeControlState,
  surface: DualSurface,
): RuntimeControlState {
  return {
    ...state,
    sessionDualSurface: surface,
    sessionPrompterVisible: true,
  };
}

/** Toggles audience/speaker display swap during a dual-extended Stage show. */
export function applySwapDisplays(state: RuntimeControlState): RuntimeControlState {
  return { ...state, swapped: !state.swapped };
}

/** Manual collapse to Mini Controller (`live:collapse-mini`). */
export function applyCollapseToMini(
  state: RuntimeControlState,
  presentationActive: boolean,
): RuntimeControlState {
  return {
    ...state,
    prepCollapsed: presentationActive ? 'auto' : 'manual',
  };
}

/** Manual expand back to Prep Window (`live:expand-mini`, Dock activate, second-instance). */
export function applyExpandFromMini(state: RuntimeControlState): RuntimeControlState {
  return state.prepCollapsed === 'none' ? state : { ...state, prepCollapsed: 'none' };
}

/** Toggles HUD click-through lock (`Alt+Cmd+M`). */
export function applyToggleClickThrough(state: RuntimeControlState): RuntimeControlState {
  return { ...state, hudClickThrough: !state.hudClickThrough };
}

/**
 * Mirror-fuse recovery: when idle and `mirrorFused` becomes true while Prep is collapsed,
 * restore `prepCollapsed = 'none'` so Windows users are never left with 0 visible windows.
 * Never restores Prep while a presentation is active (prevents popping scripts onto mirrored projector).
 */
export function applyMirrorFusedRecovery(
  state: RuntimeControlState,
  presentationActive: boolean,
  mirrorFused: boolean,
): { state: RuntimeControlState; restorePrep: boolean } {
  if (mirrorFused && !presentationActive && state.prepCollapsed !== 'none') {
    return {
      state: { ...state, prepCollapsed: 'none' },
      restorePrep: true,
    };
  }
  return { state, restorePrep: false };
}

// ── 2-Axis Decoupled Presentation & Prompter Engine (Per-Display Mirror Safety) ──

/**
 * Pure auto-assignment helper that picks default Stage display, Prompter display, and Prompter mode
 * from per-display mirror probe data.
 * - Case 1 (Partial mirror): Stage = mirrored display (audience projector); Prompter = safe unmirrored display
 *   (preferring internal if safe, else first safe).
 * - Case 2 (Multi-extended, >=2 safe unmirrored): Speaker = internal ?? primary ?? first (handles Clamshell mode
 *   with 0 internal displays without colliding); Stage = first distinct safe display.
 * - Case 3 (Single unmirrored): Stage & Prompter share the single screen; defaults to `'hud'` (never opaque Console).
 * - Case 4 (Full mirror / unknown probe / no displays): Stage = primary ?? first ?? null; Prompter = null (fail-closed).
 */
export function resolveAutoDisplayConfig(
  displays: readonly DisplayDescriptor[],
  probeStatus: MirrorProbeStatus,
  player: PresentationPlayer,
): AutoDisplayAssignment {
  const mirrored = displays.filter((d) => Boolean(d.isMirrored));
  const safe = probeStatus === 'ok' ? displays.filter((d) => !d.isMirrored) : [];

  // Case 1 · Partial mirror: mirrored audience display(s) + at least one unmirrored safe display.
  if (mirrored.length > 0 && safe.length > 0) {
    const stageDisplay = mirrored.find((d) => d.primary) ?? mirrored[0];
    const prompterDisplay = safe.find((d) => d.internal) ?? safe[0];
    return {
      stageDisplayId: stageDisplay.id,
      prompterDisplayId: prompterDisplay.id,
      defaultPrompterMode: player === 'stage' ? 'console' : 'hud',
    };
  }

  // Case 2 · Dual or multi extended (0 mirrored, >= 2 safe unmirrored).
  if (mirrored.length === 0 && safe.length >= 2) {
    const speaker = safe.find((d) => d.internal) ?? safe.find((d) => d.primary) ?? safe[0];
    const stage = safe.find((d) => d.id !== speaker.id) ?? safe[0];
    return {
      stageDisplayId: stage.id,
      prompterDisplayId: speaker.id,
      defaultPrompterMode: player === 'stage' ? 'console' : 'hud',
    };
  }

  // Case 3 · Single unmirrored display: never place opaque Console over same-screen Stage.
  if (displays.length === 1 && safe.length === 1) {
    return {
      stageDisplayId: safe[0].id,
      prompterDisplayId: safe[0].id,
      defaultPrompterMode: 'hud',
    };
  }

  // Case 4 · Full mirror / unknown probe / empty display list: fail-closed for prompter.
  const fallbackStage = displays.find((d) => d.primary) ?? displays[0] ?? null;
  return {
    stageDisplayId: fallbackStage ? fallbackStage.id : null,
    prompterDisplayId: null,
    defaultPrompterMode: 'hud',
  };
}

/**
 * Derives the full 2-axis decoupled display context with per-display mirror safety assessment,
 * automatic same-screen Console -> HUD downgrade, and overlay hard-fence display list.
 */
export function deriveDecoupledDisplayContext(input: DecoupledDisplayInput): DecoupledDisplayContext {
  const { displays, probeStatus, mirrorFuseEnabled, policy, config, mirrorOverrideDisplayId, optimisticHideActive, player } =
    input;
  const isPresenting = player !== 'none';

  const displayById = new Map<number, DisplayDescriptor>();
  for (const d of displays) {
    displayById.set(d.id, d);
  }
  const hasDisplay = (id: number | 'auto' | null): id is number =>
    typeof id === 'number' && Number.isFinite(id) && displayById.has(id);

  const mirroredDisplayIds = displays.filter((d) => Boolean(d.isMirrored)).map((d) => d.id);
  const safeDisplayIds = probeStatus === 'ok' ? displays.filter((d) => !d.isMirrored).map((d) => d.id) : [];
  const safeDisplays = displays.filter((d) => safeDisplayIds.includes(d.id));

  // 1. Classify display topology.
  let topology: DisplayTopology;
  if (optimisticHideActive) {
    topology = 'probing';
  } else if (probeStatus === 'unknown') {
    topology = 'mirrored';
  } else if (mirroredDisplayIds.length > 0 && safeDisplayIds.length > 0) {
    topology = 'partial-mirrored';
  } else if (mirroredDisplayIds.length > 0) {
    topology = 'mirrored';
  } else if (safeDisplayIds.length >= 3) {
    topology = 'multi-extended';
  } else if (safeDisplayIds.length === 2) {
    topology = 'dual-extended';
  } else {
    topology = 'single';
  }

  // 2. Resolve Stage & Prompter display IDs (honoring explicit valid choices, auto avoiding collisions).
  const auto = resolveAutoDisplayConfig(displays, probeStatus, player);
  const explicitStageId = hasDisplay(config.stageDisplayId) ? config.stageDisplayId : null;
  const explicitPrompterId = hasDisplay(config.prompterDisplayId) ? config.prompterDisplayId : null;
  const validOverrideId = hasDisplay(mirrorOverrideDisplayId) ? mirrorOverrideDisplayId : null;

  let stageDisplayId: number | null = explicitStageId ?? auto.stageDisplayId;
  // When Stage is 'auto' on an extended setup and user explicitly chose the auto-stage display for Prompter,
  // pick a distinct display for Stage so Console does not collide unnecessarily.
  if (
    explicitStageId === null &&
    explicitPrompterId !== null &&
    stageDisplayId === explicitPrompterId &&
    mirroredDisplayIds.length === 0 &&
    safeDisplays.length >= 2
  ) {
    const otherStage = safeDisplays.find((d) => d.id !== explicitPrompterId);
    if (otherStage) {
      stageDisplayId = otherStage.id;
    }
  }

  let prompterDisplayId: number | null;
  if (explicitPrompterId !== null) {
    prompterDisplayId = explicitPrompterId;
  } else if (safeDisplays.length > 0) {
    if (auto.prompterDisplayId !== null && auto.prompterDisplayId !== stageDisplayId) {
      prompterDisplayId = auto.prompterDisplayId;
    } else {
      const otherSafe = safeDisplays.filter((d) => d.id !== stageDisplayId);
      if (otherSafe.length > 0) {
        prompterDisplayId = (otherSafe.find((d) => d.internal) ?? otherSafe.find((d) => d.primary) ?? otherSafe[0]).id;
      } else {
        prompterDisplayId = auto.prompterDisplayId;
      }
    }
  } else if (validOverrideId !== null && (probeStatus === 'ok' || policy === 'strict-all')) {
    // User explicitly activated a session-scoped mirror override on a connected mirrored display while config is 'auto'.
    prompterDisplayId = validOverrideId;
  } else if (!mirrorFuseEnabled || policy === 'warn-only') {
    const fallback = displays.find((d) => d.internal) ?? displays.find((d) => d.primary) ?? displays[0] ?? null;
    prompterDisplayId = fallback ? fallback.id : null;
  } else {
    prompterDisplayId = null;
  }

  // 3. Resolve effectivePrompterMode (Approved Decision #1: never opaque Console over same-screen Stage).
  let effectivePrompterMode: PrompterMode;
  if (config.prompterMode === 'none') {
    effectivePrompterMode = 'none';
  } else if (player === 'powerpoint') {
    effectivePrompterMode = 'hud';
  } else if (
    config.prompterMode === 'console' &&
    (prompterDisplayId === null || (stageDisplayId !== null && prompterDisplayId === stageDisplayId))
  ) {
    effectivePrompterMode = 'hud';
  } else {
    effectivePrompterMode = config.prompterMode;
  }

  // 4. Evaluate per-display mirror safety assessment.
  const suggestedSafeDisplayId =
    safeDisplayIds.find((id) => id !== stageDisplayId) ?? safeDisplayIds[0] ?? null;
  const overrideMatchesTarget =
    validOverrideId !== null && prompterDisplayId !== null && validOverrideId === prompterDisplayId;

  let baseSafety: PrompterSafetyAssessment;
  if (!mirrorFuseEnabled) {
    baseSafety = {
      allowed: true,
      fused: false,
      warnOnly: false,
      reason: 'safe',
      targetDisplayId: prompterDisplayId,
      suggestedSafeDisplayId: null,
      overrideActive: false,
    };
  } else if (isPresenting && config.prompterMode === 'none') {
    baseSafety = {
      allowed: true,
      fused: false,
      warnOnly: false,
      reason: 'prompter-disabled',
      targetDisplayId: null,
      suggestedSafeDisplayId: null,
      overrideActive: false,
    };
  } else if (policy === 'strict-all') {
    if (mirroredDisplayIds.length > 0 || probeStatus === 'unknown') {
      if (overrideMatchesTarget) {
        baseSafety = {
          allowed: true,
          fused: false,
          warnOnly: true,
          reason: 'override-active',
          targetDisplayId: prompterDisplayId,
          suggestedSafeDisplayId: null,
          overrideActive: true,
        };
      } else {
        baseSafety = {
          allowed: false,
          fused: true,
          warnOnly: false,
          reason: 'strict-policy-blocked',
          targetDisplayId: prompterDisplayId,
          suggestedSafeDisplayId: null,
          overrideActive: false,
        };
      }
    } else {
      baseSafety = {
        allowed: true,
        fused: false,
        warnOnly: false,
        reason: 'safe',
        targetDisplayId: prompterDisplayId,
        suggestedSafeDisplayId: null,
        overrideActive: false,
      };
    }
  } else if (policy === 'warn-only') {
    const targetUnsafe =
      probeStatus === 'unknown' ||
      (prompterDisplayId !== null && !safeDisplayIds.includes(prompterDisplayId)) ||
      (prompterDisplayId === null && mirroredDisplayIds.length > 0);
    if (targetUnsafe) {
      baseSafety = {
        allowed: true,
        fused: false,
        warnOnly: true,
        reason: 'override-active',
        targetDisplayId: prompterDisplayId,
        suggestedSafeDisplayId,
        overrideActive: overrideMatchesTarget,
      };
    } else {
      baseSafety = {
        allowed: true,
        fused: false,
        warnOnly: false,
        reason: 'safe',
        targetDisplayId: prompterDisplayId,
        suggestedSafeDisplayId: null,
        overrideActive: false,
      };
    }
  } else {
    // Default policy: 'smart-isolate'
    if (probeStatus === 'unknown') {
      baseSafety = {
        allowed: false,
        fused: true,
        warnOnly: false,
        reason: 'probe-unknown-blocked',
        targetDisplayId: prompterDisplayId,
        suggestedSafeDisplayId: null,
        overrideActive: false,
      };
    } else if (prompterDisplayId !== null && safeDisplayIds.includes(prompterDisplayId)) {
      baseSafety = {
        allowed: true,
        fused: false,
        warnOnly: false,
        reason: mirroredDisplayIds.length > 0 ? 'partial-mirrored-safe' : 'safe',
        targetDisplayId: prompterDisplayId,
        suggestedSafeDisplayId: null,
        overrideActive: false,
      };
    } else if (mirroredDisplayIds.length === 0 && displays.length === 0) {
      baseSafety = {
        allowed: true,
        fused: false,
        warnOnly: false,
        reason: 'safe',
        targetDisplayId: null,
        suggestedSafeDisplayId: null,
        overrideActive: false,
      };
    } else if (overrideMatchesTarget) {
      baseSafety = {
        allowed: true,
        fused: false,
        warnOnly: true,
        reason: 'override-active',
        targetDisplayId: prompterDisplayId,
        suggestedSafeDisplayId,
        overrideActive: true,
      };
    } else {
      baseSafety = {
        allowed: false,
        fused: true,
        warnOnly: false,
        reason: safeDisplayIds.length > 0 ? 'mirrored-display-blocked' : 'all-mirrored-blocked',
        targetDisplayId: prompterDisplayId,
        suggestedSafeDisplayId,
        overrideActive: false,
      };
    }
  }

  const safety: PrompterSafetyAssessment = optimisticHideActive
    ? {
        allowed: false,
        fused: baseSafety.fused,
        warnOnly: false,
        reason: 'probe-unknown-blocked',
        targetDisplayId: prompterDisplayId,
        suggestedSafeDisplayId: null,
        overrideActive: false,
      }
    : baseSafety;

  // 5. Compute hard-fence `allowedOverlayDisplayIds`.
  let allowedOverlayDisplayIds: number[];
  if (optimisticHideActive) {
    allowedOverlayDisplayIds = [];
  } else if (!mirrorFuseEnabled || policy === 'warn-only') {
    const allIds = displays.map((d) => d.id);
    allowedOverlayDisplayIds =
      player === 'stage' && stageDisplayId !== null && prompterDisplayId !== stageDisplayId && allIds.length >= 2
        ? allIds.filter((id) => id !== stageDisplayId)
        : allIds;
  } else if (policy === 'strict-all') {
    if (mirroredDisplayIds.length > 0 || probeStatus === 'unknown') {
      allowedOverlayDisplayIds = safety.overrideActive && prompterDisplayId !== null ? [prompterDisplayId] : [];
    } else {
      allowedOverlayDisplayIds =
        player === 'stage' &&
        stageDisplayId !== null &&
        prompterDisplayId !== stageDisplayId &&
        safeDisplayIds.length >= 2
          ? safeDisplayIds.filter((id) => id !== stageDisplayId)
          : [...safeDisplayIds];
    }
  } else {
    // 'smart-isolate'
    if (probeStatus === 'unknown') {
      allowedOverlayDisplayIds = [];
    } else if (mirroredDisplayIds.length > 0) {
      if (safety.overrideActive && prompterDisplayId !== null) {
        allowedOverlayDisplayIds = safeDisplayIds.includes(prompterDisplayId)
          ? [...safeDisplayIds]
          : [...safeDisplayIds, prompterDisplayId];
      } else {
        allowedOverlayDisplayIds =
          player === 'stage' &&
          stageDisplayId !== null &&
          prompterDisplayId !== stageDisplayId &&
          safeDisplayIds.length >= 2
            ? safeDisplayIds.filter((id) => id !== stageDisplayId)
            : [...safeDisplayIds];
      }
    } else {
      allowedOverlayDisplayIds =
        player === 'stage' &&
        stageDisplayId !== null &&
        prompterDisplayId !== stageDisplayId &&
        safeDisplayIds.length >= 2
          ? safeDisplayIds.filter((id) => id !== stageDisplayId)
          : [...safeDisplayIds];
    }
  }

  return {
    topology,
    probeStatus,
    mirroredDisplayIds,
    safeDisplayIds,
    stageDisplayId,
    prompterDisplayId,
    effectivePrompterMode,
    safety,
    allowedOverlayDisplayIds,
    mirrorFused: safety.fused,
  };
}

/**
 * Resolves exact window visibility, active prompter surface, hard-fenced overlay display lock,
 * status code, and live pointer sync eligibility from `(DecoupledDisplayContext, RuntimeControlState, meta)`.
 */
export function resolveDecoupledWindowVisibility(
  displayCtx: DecoupledDisplayContext,
  state: RuntimeControlState,
  meta: DecoupledVisibilityMeta,
): DecoupledVisibilityResult {
  // 1. Topology probing (optimistic hide): 0ms fail-closed hide of all overlays, NEVER flash Prep.
  if (displayCtx.topology === 'probing') {
    return {
      prompterActive: false,
      activePrompterSurface: 'none',
      showPresenterConsole: false,
      showFloatingHud: false,
      showMiniController: false,
      showPrepWindow: state.prepCollapsed === 'none',
      safeOverlayDisplayId: null,
      statusCode: displayCtx.mirrorFused ? 'mirror-fused' : !meta.stealth ? 'no-stealth' : 'ready',
      prompterDisplayId: displayCtx.prompterDisplayId,
      stageDisplayId: displayCtx.stageDisplayId,
      effectivePrompterMode: displayCtx.effectivePrompterMode,
      allowedOverlayDisplayIds: [],
      safety: displayCtx.safety,
      pointerSyncEligible: false,
    };
  }

  // 2. Per-display mirror fuse active: block all overlays; auto-restore Prep only when idle (anti-lockout).
  if (displayCtx.mirrorFused || displayCtx.safety.fused) {
    return {
      prompterActive: false,
      activePrompterSurface: 'none',
      showPresenterConsole: false,
      showFloatingHud: false,
      showMiniController: false,
      showPrepWindow: !meta.presentationActive ? true : state.prepCollapsed === 'none',
      safeOverlayDisplayId: null,
      statusCode: 'mirror-fused',
      prompterDisplayId: displayCtx.prompterDisplayId,
      stageDisplayId: displayCtx.stageDisplayId,
      effectivePrompterMode: displayCtx.effectivePrompterMode,
      allowedOverlayDisplayIds: displayCtx.allowedOverlayDisplayIds,
      safety: displayCtx.safety,
      pointerSyncEligible: false,
    };
  }

  const hasAllowedOverlayDisplay = displayCtx.allowedOverlayDisplayIds.length > 0;
  const preferredAllowedOverlayId =
    displayCtx.prompterDisplayId !== null &&
    displayCtx.allowedOverlayDisplayIds.includes(displayCtx.prompterDisplayId)
      ? displayCtx.prompterDisplayId
      : (displayCtx.allowedOverlayDisplayIds[0] ?? null);

  // 3. Active presentation (Stage or PowerPoint).
  if (meta.presentationActive) {
    const wantsPrompter = state.sessionPrompterVisible ?? false;
    const effectiveMode: PrompterMode =
      displayCtx.effectivePrompterMode === 'console' && state.sessionDualSurface === 'hud'
        ? 'hud'
        : displayCtx.effectivePrompterMode;

    const canShowConsole =
      effectiveMode === 'console' &&
      meta.player === 'stage' &&
      displayCtx.prompterDisplayId !== null &&
      displayCtx.stageDisplayId !== null &&
      displayCtx.prompterDisplayId !== displayCtx.stageDisplayId &&
      hasAllowedOverlayDisplay;

    const showPresenterConsole = canShowConsole && wantsPrompter;
    const showFloatingHud =
      effectiveMode !== 'none' && wantsPrompter && !showPresenterConsole && hasAllowedOverlayDisplay;
    const showMiniController = state.prepCollapsed !== 'none' && !showPresenterConsole && hasAllowedOverlayDisplay;
    const showPrepWindow = state.prepCollapsed === 'none';

    const safeOverlayDisplayId =
      displayCtx.topology === 'single' ? null : preferredAllowedOverlayId;
    const activePrompterSurface: ActivePrompterSurface = showPresenterConsole
      ? 'console'
      : showFloatingHud
        ? 'hud'
        : 'none';
    const prompterActive = showPresenterConsole || showFloatingHud;
    const pointerSyncEligible = Boolean(
      meta.presentationActive &&
        meta.player === 'stage' &&
        showPresenterConsole &&
        displayCtx.stageDisplayId !== null &&
        displayCtx.prompterDisplayId !== null &&
        displayCtx.prompterDisplayId !== displayCtx.stageDisplayId,
    );

    const statusCode: PrompterStatusCode = displayCtx.safety.warnOnly
      ? 'mirror-override'
      : !meta.stealth
        ? 'no-stealth'
        : showPresenterConsole
          ? 'console-live'
          : showFloatingHud
            ? 'hud-live'
            : displayCtx.safety.reason === 'partial-mirrored-safe'
              ? 'partial-mirrored-safe'
              : 'ready';

    return {
      prompterActive,
      activePrompterSurface,
      showPresenterConsole,
      showFloatingHud,
      showMiniController,
      showPrepWindow,
      safeOverlayDisplayId,
      statusCode,
      prompterDisplayId: displayCtx.prompterDisplayId,
      stageDisplayId: displayCtx.stageDisplayId,
      effectivePrompterMode: effectiveMode,
      allowedOverlayDisplayIds: displayCtx.allowedOverlayDisplayIds,
      safety: displayCtx.safety,
      pointerSyncEligible,
    };
  }

  // 4. Idle / preparation mode.
  const showFloatingHud = state.idleHudOpen && hasAllowedOverlayDisplay;
  const showMiniController = state.prepCollapsed !== 'none' && hasAllowedOverlayDisplay;
  const showPrepWindow = state.prepCollapsed === 'none' || !hasAllowedOverlayDisplay;
  const activePrompterSurface: ActivePrompterSurface = showFloatingHud ? 'hud' : 'none';
  const safeOverlayDisplayId =
    displayCtx.topology === 'partial-mirrored' ||
    (displayCtx.mirroredDisplayIds.length > 0 && hasAllowedOverlayDisplay)
      ? preferredAllowedOverlayId
      : null;
  const statusCode: PrompterStatusCode = displayCtx.safety.warnOnly
    ? 'mirror-override'
    : !meta.stealth
      ? 'no-stealth'
      : showFloatingHud
        ? 'hud-live'
        : displayCtx.safety.reason === 'partial-mirrored-safe'
          ? 'partial-mirrored-safe'
          : 'ready';

  return {
    prompterActive: showFloatingHud,
    activePrompterSurface,
    showPresenterConsole: false,
    showFloatingHud,
    showMiniController,
    showPrepWindow,
    safeOverlayDisplayId,
    statusCode,
    prompterDisplayId: displayCtx.prompterDisplayId,
    stageDisplayId: displayCtx.stageDisplayId,
    effectivePrompterMode: displayCtx.effectivePrompterMode,
    allowedOverlayDisplayIds: displayCtx.allowedOverlayDisplayIds,
    safety: displayCtx.safety,
    pointerSyncEligible: false,
  };
}

/**
 * Hard-fence placement & drag clamp for overlay windows (`cardsHud`, `miniWindow`, `presenterWin`).
 * - Empty `allowedDisplayIds` (probing / full mirror / strict block) -> `{ displayId: null, clamped: true }`.
 * - Candidate present in `allowedDisplayIds` -> `{ displayId: candidateId, clamped: false }`.
 * - Candidate rejected (mirrored / audience Stage / stale) -> bounces back to `fallbackId` if allowed,
 *   else `allowedDisplayIds[0]`, with `clamped: true`.
 */
export function clampOverlayDisplayId(
  candidateId: number | null,
  allowedDisplayIds: readonly number[],
  fallbackId: number | null,
): ClampedOverlayDisplay {
  if (allowedDisplayIds.length === 0) {
    return { displayId: null, clamped: true };
  }
  if (candidateId !== null && Number.isFinite(candidateId) && allowedDisplayIds.includes(candidateId)) {
    return { displayId: candidateId, clamped: false };
  }
  if (fallbackId !== null && Number.isFinite(fallbackId) && allowedDisplayIds.includes(fallbackId)) {
    return { displayId: fallbackId, clamped: true };
  }
  return { displayId: allowedDisplayIds[0], clamped: true };
}
