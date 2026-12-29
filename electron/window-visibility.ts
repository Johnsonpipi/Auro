import type { PptState } from './types';

// Pure, orthogonal window visibility state machine for Auro.
// Zero Electron runtime imports so `node --test` verifies every invariant directly.

export type DisplayTopology = 'single' | 'dual-extended' | 'mirrored' | 'probing';
export type PresentationPlayer = 'none' | 'stage' | 'powerpoint';
export type DualSurface = 'console' | 'hud';
export type ActivePrompterSurface = 'none' | 'console' | 'hud';
export type PrepCollapsedMode = 'none' | 'auto' | 'manual';
export type PrompterStatusCode = 'mirror-fused' | 'no-stealth' | 'console-live' | 'hud-live' | 'ready';

export interface DisplayDescriptor {
  id: number;
  internal: boolean;
}

export interface DerivedContext {
  presentation: {
    active: boolean;
    player: PresentationPlayer;
  };
  display: {
    topology: DisplayTopology;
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

export interface ResolvedVisibility {
  prompterActive: boolean;
  activePrompterSurface: ActivePrompterSurface;
  showPresenterConsole: boolean;
  showFloatingHud: boolean;
  showMiniController: boolean;
  showPrepWindow: boolean;
  /** Hard placement boundary: locks cardsHud & miniWindow onto this display during dual-extended shows (never stageDisplayId). */
  safeOverlayDisplayId: number | null;
  statusCode: PrompterStatusCode;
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
    const statusCode: PrompterStatusCode = !ctx.stealth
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
  const statusCode: PrompterStatusCode = !ctx.stealth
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
  resolved: ResolvedVisibility,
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
