import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  applyClosePresenterConsole,
  applyCollapseToMini,
  applyExpandFromMini,
  applyMirrorFusedRecovery,
  applyPresentationTransition,
  applySetDualSurface,
  applySetPrompterVisible,
  applySwapDisplays,
  applyToggleClickThrough,
  applyTogglePrompter,
  createRuntimeControlState,
  deriveDisplayContext,
  type DerivedContext,
  type DisplayDescriptor,
  resolveSafeOverlayDisplay,
  resolveWindowVisibility,
} from './window-visibility';
import { SHORTCUT_ACTION_IDS, SHORTCUT_META_MAP } from './shortcuts';
import type { LiveState, PptState, PresenterState } from './types';

const INTERNAL: DisplayDescriptor = { id: 1, internal: true };
const EXTERNAL: DisplayDescriptor = { id: 2, internal: false };
const EXTRA_EXTERNAL: DisplayDescriptor = { id: 3, internal: false };

function makeCtx(opts: {
  active?: boolean;
  player?: 'none' | 'stage' | 'powerpoint';
  displays?: readonly DisplayDescriptor[];
  mirrorFused?: boolean;
  optimisticHideActive?: boolean;
  swapped?: boolean;
  stealth?: boolean;
}): DerivedContext {
  const player = opts.player ?? (opts.active ? 'stage' : 'none');
  const display = deriveDisplayContext({
    displays: opts.displays ?? [INTERNAL],
    mirrorFused: opts.mirrorFused ?? false,
    optimisticHideActive: opts.optimisticHideActive ?? false,
    swapped: opts.swapped ?? false,
    player,
  });
  return {
    presentation: {
      active: opts.active ?? false,
      player,
    },
    display,
    stealth: opts.stealth ?? true,
  };
}

// ── 1. Pure Visibility Resolver & All 14+ State Matrix Scenarios ─────────────

test('default startup is quiet (prep open, all overlays hidden, status ready)', () => {
  const state = createRuntimeControlState();
  const ctx = makeCtx({ active: false, displays: [INTERNAL] });
  const vis = resolveWindowVisibility(ctx, state);
  assert.deepEqual(vis, {
    prompterActive: false,
    activePrompterSurface: 'none',
    showPresenterConsole: false,
    showFloatingHud: false,
    showMiniController: false,
    showPrepWindow: true,
    safeOverlayDisplayId: null,
    statusCode: 'ready',
  });
});

test('single-screen Stage & PowerPoint entry/exit: autoShow || idleHudOpen, prepVisible guard, clean exit', () => {
  // 1a. autoShowOnPresent=true, prepVisible=true -> shows HUD + Mini, auto-collapses Prep
  let state = createRuntimeControlState();
  const enter = applyPresentationTransition(state, {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: true,
    prepVisible: true,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  assert.equal(enter.presentationActive, true);
  assert.equal(enter.player, 'stage');
  assert.equal(enter.prepAction, 'collapse');
  assert.equal(enter.state.sessionPrompterVisible, true);
  assert.equal(enter.state.prepCollapsed, 'auto');

  const visLive = resolveWindowVisibility(makeCtx({ active: true, player: 'stage', displays: [INTERNAL] }), enter.state);
  assert.equal(visLive.showFloatingHud, true);
  assert.equal(visLive.showMiniController, true);
  assert.equal(visLive.showPresenterConsole, false);
  assert.equal(visLive.showPrepWindow, false);
  assert.equal(visLive.activePrompterSurface, 'hud');
  assert.equal(visLive.statusCode, 'hud-live');

  // Exit restores Prep cleanly and leaves HUD off (idleHudOpen=false)
  const exit = applyPresentationTransition(enter.state, {
    wasPresenting: true,
    prevPlayer: 'stage',
    nextPptKind: 'none',
    nextStageActive: false,
    prepVisible: false,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  assert.equal(exit.presentationActive, false);
  assert.equal(exit.prepAction, 'restore');
  assert.equal(exit.state.sessionPrompterVisible, null);
  assert.equal(exit.state.sessionDualSurface, null);
  assert.equal(exit.state.swapped, false);
  assert.equal(exit.state.prepCollapsed, 'none');

  const visAfter = resolveWindowVisibility(makeCtx({ active: false, displays: [INTERNAL] }), exit.state);
  assert.equal(visAfter.showFloatingHud, false);
  assert.equal(visAfter.showMiniController, false);
  assert.equal(visAfter.showPrepWindow, true);

  // 1b. autoShowOnPresent=false, idleHudOpen=true -> preserves user's manual idle HUD intent on entry
  state = applySetPrompterVisible(createRuntimeControlState(), true, false);
  assert.equal(state.idleHudOpen, true);
  const enterWithIdleHud = applyPresentationTransition(state, {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: false,
    prepVisible: true,
    mirrorFused: false,
    autoShowOnPresent: false,
  });
  assert.equal(enterWithIdleHud.state.sessionPrompterVisible, true);

  // 1c. prepVisible=false guard: starting PowerPoint while Prep is hidden/minimized NEVER sets prepCollapsed='auto'
  //     and exiting PowerPoint NEVER pops Prep into foreground
  const hiddenEnter = applyPresentationTransition(createRuntimeControlState(), {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: false,
    prepVisible: false,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  assert.equal(hiddenEnter.prepAction, 'none');
  assert.equal(hiddenEnter.state.prepCollapsed, 'none');
  const hiddenExit = applyPresentationTransition(hiddenEnter.state, {
    wasPresenting: true,
    prevPlayer: 'powerpoint',
    nextPptKind: 'edit',
    nextStageActive: false,
    prepVisible: false,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  assert.equal(hiddenExit.prepAction, 'none');
  assert.equal(hiddenExit.state.prepCollapsed, 'none');

  // 1d. Manual collapse outside show stays 'manual' across show exit
  const manualCollapsed = applyCollapseToMini(createRuntimeControlState(), false);
  assert.equal(manualCollapsed.prepCollapsed, 'manual');
  const manualEnter = applyPresentationTransition(manualCollapsed, {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: false,
    prepVisible: false,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  assert.equal(manualEnter.state.prepCollapsed, 'manual');
  const manualExit = applyPresentationTransition(manualEnter.state, {
    wasPresenting: true,
    prevPlayer: 'powerpoint',
    nextPptKind: 'edit',
    nextStageActive: false,
    prepVisible: false,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  assert.equal(manualExit.prepAction, 'none');
  assert.equal(manualExit.state.prepCollapsed, 'manual');
});

test('dual-extended Stage opens Console without Mini, and PowerPoint dual-extended defaults overlays to internal display', () => {
  // Dual-extended Stage
  const stageEnter = applyPresentationTransition(createRuntimeControlState(), {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: true,
    prepVisible: true,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  assert.equal(stageEnter.state.sessionDualSurface, 'console');
  const stageCtx = makeCtx({
    active: true,
    player: 'stage',
    displays: [INTERNAL, EXTERNAL],
    swapped: false,
  });
  assert.equal(stageCtx.display.stageDisplayId, EXTERNAL.id);
  assert.equal(stageCtx.display.speakerDisplayId, INTERNAL.id);

  const stageVis = resolveWindowVisibility(stageCtx, stageEnter.state);
  assert.equal(stageVis.showPresenterConsole, true);
  assert.equal(stageVis.showFloatingHud, false);
  assert.equal(stageVis.showMiniController, false);
  assert.equal(stageVis.showPrepWindow, false);
  assert.equal(stageVis.activePrompterSurface, 'console');
  assert.equal(stageVis.safeOverlayDisplayId, INTERNAL.id);
  assert.equal(stageVis.statusCode, 'console-live');

  // Dual-extended PowerPoint -> lightweight floating HUD + Mini locked onto internal display
  const pptEnter = applyPresentationTransition(createRuntimeControlState(), {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: false,
    prepVisible: true,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  const pptCtx = makeCtx({
    active: true,
    player: 'powerpoint',
    displays: [INTERNAL, EXTERNAL],
  });
  assert.equal(pptCtx.display.speakerDisplayId, INTERNAL.id);
  const pptVis = resolveWindowVisibility(pptCtx, pptEnter.state);
  assert.equal(pptVis.showPresenterConsole, false);
  assert.equal(pptVis.showFloatingHud, true);
  assert.equal(pptVis.showMiniController, true);
  assert.equal(pptVis.safeOverlayDisplayId, INTERNAL.id);
  assert.equal(pptVis.statusCode, 'hud-live');

  // safeOverlayDisplayId redirects external displays back to internal for PowerPoint
  assert.equal(
    resolveSafeOverlayDisplay(EXTERNAL, [INTERNAL, EXTERNAL, EXTRA_EXTERNAL], INTERNAL, pptCtx, pptVis).id,
    INTERNAL.id,
  );
  assert.equal(
    resolveSafeOverlayDisplay(EXTRA_EXTERNAL, [INTERNAL, EXTERNAL, EXTRA_EXTERNAL], INTERNAL, pptCtx, pptVis).id,
    INTERNAL.id,
  );
});

test('safeOverlayDisplayId locks BOTH cardsHud & miniWindow off stageDisplayId in default and swapped dual-extended Stage', () => {
  let state = applyPresentationTransition(createRuntimeControlState(), {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: true,
    prepVisible: true,
    mirrorFused: false,
    autoShowOnPresent: true,
  }).state;
  state = applySetDualSurface(state, 'hud');

  // Default: Stage = EXTERNAL(2), Speaker = INTERNAL(1)
  const ctxDefault = makeCtx({ active: true, player: 'stage', displays: [INTERNAL, EXTERNAL], swapped: false });
  const visDefault = resolveWindowVisibility(ctxDefault, state);
  assert.equal(visDefault.showFloatingHud, true);
  assert.equal(visDefault.showMiniController, true);
  assert.equal(visDefault.safeOverlayDisplayId, INTERNAL.id);
  assert.equal(resolveSafeOverlayDisplay(EXTERNAL, [INTERNAL, EXTERNAL], INTERNAL, ctxDefault, visDefault).id, INTERNAL.id);
  assert.equal(resolveSafeOverlayDisplay(INTERNAL, [INTERNAL, EXTERNAL], INTERNAL, ctxDefault, visDefault).id, INTERNAL.id);

  // Swapped: Stage = INTERNAL(1), Speaker = EXTERNAL(2)
  state = applySwapDisplays(state);
  const ctxSwapped = makeCtx({ active: true, player: 'stage', displays: [INTERNAL, EXTERNAL], swapped: true });
  const visSwapped = resolveWindowVisibility(ctxSwapped, state);
  assert.equal(ctxSwapped.display.stageDisplayId, INTERNAL.id);
  assert.equal(ctxSwapped.display.speakerDisplayId, EXTERNAL.id);
  assert.equal(visSwapped.safeOverlayDisplayId, EXTERNAL.id);
  assert.equal(resolveSafeOverlayDisplay(INTERNAL, [INTERNAL, EXTERNAL], INTERNAL, ctxSwapped, visSwapped).id, EXTERNAL.id);
  assert.equal(resolveSafeOverlayDisplay(EXTERNAL, [INTERNAL, EXTERNAL], INTERNAL, ctxSwapped, visSwapped).id, EXTERNAL.id);
});

test('Alt+Cmd+H toggles sessionPrompterVisible during presentation (including dual-screen Console with Mini fallback) and idleHudOpen when idle', () => {
  // Idle toggle
  let idle = createRuntimeControlState();
  idle = applyTogglePrompter(idle, false);
  assert.equal(idle.idleHudOpen, true);
  assert.equal(idle.sessionPrompterVisible, null);
  idle = applyTogglePrompter(idle, false);
  assert.equal(idle.idleHudOpen, false);

  // Dual-screen Stage Console toggle: hiding brings up Mini fallback on speakerDisplayId; toggling again restores Console
  let live = applyPresentationTransition(createRuntimeControlState(), {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: true,
    prepVisible: true,
    mirrorFused: false,
    autoShowOnPresent: true,
  }).state;
  const dualCtx = makeCtx({ active: true, player: 'stage', displays: [INTERNAL, EXTERNAL] });

  // Press Alt+Cmd+H -> Console hides, HUD stays off, Mini appears on speakerDisplayId
  live = applyTogglePrompter(live, true);
  assert.equal(live.sessionPrompterVisible, false);
  assert.equal(live.sessionDualSurface, 'console');
  assert.equal(live.idleHudOpen, false);
  const hiddenVis = resolveWindowVisibility(dualCtx, live);
  assert.equal(hiddenVis.showPresenterConsole, false);
  assert.equal(hiddenVis.showFloatingHud, false);
  assert.equal(hiddenVis.showMiniController, true);
  assert.equal(hiddenVis.safeOverlayDisplayId, INTERNAL.id);
  assert.equal(hiddenVis.activePrompterSurface, 'none');

  // Press Alt+Cmd+H again -> Console reappears, Mini hides
  live = applyTogglePrompter(live, true);
  assert.equal(live.sessionPrompterVisible, true);
  const restoredVis = resolveWindowVisibility(dualCtx, live);
  assert.equal(restoredVis.showPresenterConsole, true);
  assert.equal(restoredVis.showMiniController, false);
  assert.equal(restoredVis.activePrompterSurface, 'console');
});

test('closing Console X sets sessionPrompterVisible=false ONLY (never switches to HUD and never leaks HUD after exit)', () => {
  let state = applyPresentationTransition(createRuntimeControlState(), {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: true,
    prepVisible: true,
    mirrorFused: false,
    autoShowOnPresent: true,
  }).state;
  const dualCtx = makeCtx({ active: true, player: 'stage', displays: [INTERNAL, EXTERNAL] });

  state = applyClosePresenterConsole(state);
  assert.equal(state.sessionPrompterVisible, false);
  assert.equal(state.sessionDualSurface, 'console');
  assert.equal(state.idleHudOpen, false);

  const visClosed = resolveWindowVisibility(dualCtx, state);
  assert.equal(visClosed.showPresenterConsole, false);
  assert.equal(visClosed.showFloatingHud, false);
  assert.equal(visClosed.showMiniController, true);

  // Flipping Mini Row 1 back ON restores Console directly
  const reopened = applySetPrompterVisible(state, true, true);
  const visReopened = resolveWindowVisibility(dualCtx, reopened);
  assert.equal(visReopened.showPresenterConsole, true);
  assert.equal(visReopened.showFloatingHud, false);
  assert.equal(visReopened.showMiniController, false);

  // Exiting Stage leaves zero HUD residue
  const exited = applyPresentationTransition(state, {
    wasPresenting: true,
    prevPlayer: 'stage',
    nextPptKind: 'none',
    nextStageActive: false,
    prepVisible: false,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  assert.equal(exited.prepAction, 'restore');
  const visAfter = resolveWindowVisibility(makeCtx({ active: false, displays: [INTERNAL, EXTERNAL] }), exited.state);
  assert.equal(visAfter.showFloatingHud, false);
  assert.equal(visAfter.showPresenterConsole, false);
  assert.equal(visAfter.showPrepWindow, true);
});

test('hot-unplugging external monitor during dual-screen Stage seamlessly hands off to HUD + Mini', () => {
  const entered = applyPresentationTransition(createRuntimeControlState(), {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: true,
    prepVisible: true,
    mirrorFused: false,
    autoShowOnPresent: true,
  }).state;

  // Dual-screen: Console active
  const beforeUnplug = resolveWindowVisibility(
    makeCtx({ active: true, player: 'stage', displays: [INTERNAL, EXTERNAL] }),
    entered,
  );
  assert.equal(beforeUnplug.showPresenterConsole, true);
  assert.equal(beforeUnplug.showFloatingHud, false);

  // External monitor unplugged -> topology becomes 'single', sessionPrompterVisible stays true
  const afterUnplug = resolveWindowVisibility(
    makeCtx({ active: true, player: 'stage', displays: [INTERNAL] }),
    entered,
  );
  assert.equal(afterUnplug.showPresenterConsole, false);
  assert.equal(afterUnplug.showFloatingHud, true);
  assert.equal(afterUnplug.showMiniController, true);
  assert.equal(afterUnplug.activePrompterSurface, 'hud');
});

test('topology probing hides all overlays synchronously and NEVER flashes/restores prepWindow', () => {
  const collapsed = applyCollapseToMini(
    applySetPrompterVisible(createRuntimeControlState(), true, false),
    false,
  );
  assert.equal(collapsed.prepCollapsed, 'manual');

  const probingIdle = resolveWindowVisibility(
    makeCtx({ active: false, displays: [INTERNAL], optimisticHideActive: true }),
    collapsed,
  );
  assert.equal(probingIdle.showFloatingHud, false);
  assert.equal(probingIdle.showMiniController, false);
  assert.equal(probingIdle.showPresenterConsole, false);
  assert.equal(probingIdle.showPrepWindow, false, 'probing must never flash/restore collapsed prepWindow');

  const liveStage = applyPresentationTransition(createRuntimeControlState(), {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: true,
    prepVisible: true,
    mirrorFused: false,
    autoShowOnPresent: true,
  }).state;
  const probingLive = resolveWindowVisibility(
    makeCtx({ active: true, player: 'stage', displays: [INTERNAL, EXTERNAL], optimisticHideActive: true }),
    liveStage,
  );
  assert.equal(probingLive.showPresenterConsole, false);
  assert.equal(probingLive.showFloatingHud, false);
  assert.equal(probingLive.showMiniController, false);
  assert.equal(probingLive.showPrepWindow, false);
});

test('mirrorFused auto-restores prepWindow when idle (anti-lockout) and NEVER pops prepWindow during active presentation', () => {
  // Idle + manually collapsed to Mini -> mirrorFused MUST restore prepWindow (prevents Windows 0-window lockout)
  const idleCollapsed = applyCollapseToMini(createRuntimeControlState(), false);
  const idleVis = resolveWindowVisibility(
    makeCtx({ active: false, displays: [INTERNAL], mirrorFused: true }),
    idleCollapsed,
  );
  assert.equal(idleVis.showFloatingHud, false);
  assert.equal(idleVis.showMiniController, false);
  assert.equal(idleVis.showPresenterConsole, false);
  assert.equal(idleVis.showPrepWindow, true);
  assert.equal(idleVis.statusCode, 'mirror-fused');

  const idleRecovery = applyMirrorFusedRecovery(idleCollapsed, false, true);
  assert.equal(idleRecovery.restorePrep, true);
  assert.equal(idleRecovery.state.prepCollapsed, 'none');

  // Presenting + auto-collapsed Prep -> mirrorFused MUST hide all overlays and NEVER pop Prep onto mirrored projector
  const presenting = applyPresentationTransition(createRuntimeControlState(), {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: true,
    prepVisible: true,
    mirrorFused: false,
    autoShowOnPresent: true,
  }).state;
  const liveMirrorVis = resolveWindowVisibility(
    makeCtx({ active: true, player: 'stage', displays: [INTERNAL], mirrorFused: true }),
    presenting,
  );
  assert.equal(liveMirrorVis.showPresenterConsole, false);
  assert.equal(liveMirrorVis.showFloatingHud, false);
  assert.equal(liveMirrorVis.showMiniController, false);
  assert.equal(liveMirrorVis.showPrepWindow, false, 'must NEVER pop script-filled prepWindow onto a mirrored projector');
  assert.equal(liveMirrorVis.statusCode, 'mirror-fused');

  const liveRecovery = applyMirrorFusedRecovery(presenting, true, true);
  assert.equal(liveRecovery.restorePrep, false);
  assert.equal(liveRecovery.state.prepCollapsed, 'auto');

  // Once presentation ends while mirrorFused is still true, Prep safely restores
  const exitedMirrored = applyPresentationTransition(presenting, {
    wasPresenting: true,
    prevPlayer: 'stage',
    nextPptKind: 'none',
    nextStageActive: false,
    prepVisible: false,
    mirrorFused: true,
    autoShowOnPresent: true,
  });
  assert.equal(exitedMirrored.prepAction, 'restore');
  assert.equal(exitedMirrored.state.prepCollapsed, 'none');
});

test('PowerPoint transient error (-1712) preserves sessionPrompterVisible; only edit/none ends session', () => {
  const enter = applyPresentationTransition(createRuntimeControlState(), {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: false,
    prepVisible: true,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  // User hides HUD mid-show via Alt+Cmd+H
  const hiddenMidShow = applyTogglePrompter(enter.state, true);
  assert.equal(hiddenMidShow.sessionPrompterVisible, false);

  // Transient AppleEvent -1712 error arrives -> session stays active & hidden state preserved!
  const transientErr = applyPresentationTransition(hiddenMidShow, {
    wasPresenting: true,
    prevPlayer: 'powerpoint',
    nextPptKind: 'error',
    nextStageActive: false,
    prepVisible: false,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  assert.equal(transientErr.presentationActive, true);
  assert.equal(transientErr.player, 'powerpoint');
  assert.equal(transientErr.prepAction, 'none');
  assert.equal(transientErr.state.sessionPrompterVisible, false);

  // Bridge recovers to 'show' -> still hidden (does NOT pop HUD back open!)
  const recovered = applyPresentationTransition(transientErr.state, {
    wasPresenting: transientErr.presentationActive,
    prevPlayer: transientErr.player,
    nextPptKind: 'show',
    nextStageActive: false,
    prepVisible: false,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  assert.equal(recovered.presentationActive, true);
  assert.equal(recovered.state.sessionPrompterVisible, false);

  // Explicit transition to 'edit' ends the session and restores Prep
  const ended = applyPresentationTransition(recovered.state, {
    wasPresenting: recovered.presentationActive,
    prevPlayer: recovered.player,
    nextPptKind: 'edit',
    nextStageActive: false,
    prepVisible: false,
    mirrorFused: false,
    autoShowOnPresent: true,
  });
  assert.equal(ended.presentationActive, false);
  assert.equal(ended.prepAction, 'restore');
  assert.equal(ended.state.sessionPrompterVisible, null);
});

test('expanding Prep mid-show does not clobber sessionPrompterVisible and clickThrough toggles cleanly', () => {
  let state = applyPresentationTransition(createRuntimeControlState(), {
    wasPresenting: false,
    prevPlayer: 'none',
    nextPptKind: 'show',
    nextStageActive: true,
    prepVisible: true,
    mirrorFused: false,
    autoShowOnPresent: true,
  }).state;

  state = applyExpandFromMini(state);
  assert.equal(state.prepCollapsed, 'none');
  assert.equal(state.sessionPrompterVisible, true);
  const vis = resolveWindowVisibility(makeCtx({ active: true, player: 'stage', displays: [INTERNAL] }), state);
  assert.equal(vis.showPrepWindow, true);
  assert.equal(vis.showMiniController, false);
  assert.equal(vis.showFloatingHud, true);

  state = applyToggleClickThrough(state);
  assert.equal(state.hudClickThrough, false);
  state = applyToggleClickThrough(state);
  assert.equal(state.hudClickThrough, true);

  // --no-stealth status priority
  const noStealth = resolveWindowVisibility(makeCtx({ active: false, displays: [INTERNAL], stealth: false }), state);
  assert.equal(noStealth.statusCode, 'no-stealth');
});

// ── 2. Settings Schema, Backward-Compatible Migration & Shortcuts Copy ───────

test('settings.ts migrates legacy hud.scriptLayout/hud.style, clamps console.fontSize, strips legacy qaDock/followScript, and tracks hasStoredConsolePrefs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'auro-settings-prompter-'));
  const prevRoot = process.env.SETTINGS_TEST_ROOT;
  process.env.SETTINGS_TEST_ROOT = dir;
  try {
    const settings = await import('./settings');

    // Legacy settings.json: no `prompter`, no `console`, has `hud.style='light'`, `hud.scriptLayout='paragraph'`, `hud.qaDock='left'`, `coach.followScript=true`
    await writeFile(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        hud: { style: 'light', scriptLayout: 'paragraph', qaDock: 'left', width: 720 },
        coach: { followScript: true, language: 'zh' },
      }),
      'utf8',
    );
    await settings.loadSettings();

    assert.equal(settings.hasStoredConsolePrefs(), false);
    assert.deepEqual(settings.prompterSettings(), {
      autoShowOnPresent: true,
      mode: 'verbatim',
      scriptLayout: 'paragraph',
    });
    assert.deepEqual(settings.consoleSettings(), {
      theme: 'light', // inferred from hud.style === 'light'
      fontSize: 20,
    });
    assert.equal(settings.hudAppearance().scriptLayout, 'paragraph');
    assert.equal('qaDock' in settings.hudAppearance(), false);
    assert.equal(settings.coachSettings().followScript, false);

    const viewBefore = settings.settingsView();
    assert.equal(viewBefore.hasStoredConsolePrefs, false);
    assert.equal(viewBefore.prompter.scriptLayout, 'paragraph');
    assert.equal(viewBefore.console.theme, 'light');

    // Regression (Codex P2 #4): partial HUD update (e.g. changing dock only) BEFORE touching prompter
    // must migrate legacy `hud.scriptLayout: 'paragraph'` to `prompter.scriptLayout` instead of dropping it!
    await settings.updateSettings({ hud: { dock: 'bottom' } });
    assert.equal(settings.prompterSettings().scriptLayout, 'paragraph');
    assert.equal(settings.hudAppearance().dock, 'bottom');
    assert.equal(settings.hudAppearance().scriptLayout, 'paragraph');
    const savedAfterDock = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as Record<
      string,
      Record<string, unknown>
    >;
    assert.equal(savedAfterDock.prompter?.scriptLayout, 'paragraph');
    assert.equal('scriptLayout' in (savedAfterDock.hud ?? {}), false);

    // Updating console clamps fontSize to 16..30 and flips hasStoredConsolePrefs to true
    await settings.updateSettings({
      prompter: { autoShowOnPresent: false, mode: 'guidance', scriptLayout: 'beats' },
      console: { theme: 'dark', fontSize: 42 },
      hud: { width: 760, qaDock: 'right' },
      coach: { followScript: true },
    });
    assert.equal(settings.hasStoredConsolePrefs(), true);
    assert.deepEqual(settings.prompterSettings(), {
      autoShowOnPresent: false,
      mode: 'guidance',
      scriptLayout: 'beats',
    });
    assert.deepEqual(settings.consoleSettings(), {
      theme: 'dark',
      fontSize: 30,
    });
    assert.equal(settings.hudAppearance().scriptLayout, 'beats');

    // Clamp low end too
    await settings.updateSettings({ console: { fontSize: 9 } });
    assert.equal(settings.consoleSettings().fontSize, 16);

    // Persisted JSON omits legacy hud.qaDock, hud.scriptLayout, coach.followScript
    const savedOnDisk = JSON.parse(await readFile(path.join(dir, 'settings.json'), 'utf8')) as Record<
      string,
      Record<string, unknown>
    >;
    assert.equal('qaDock' in (savedOnDisk.hud ?? {}), false);
    assert.equal('scriptLayout' in (savedOnDisk.hud ?? {}), false);
    assert.equal('followScript' in (savedOnDisk.coach ?? {}), false);
    assert.equal(savedOnDisk.prompter?.scriptLayout, 'beats');
    assert.equal(savedOnDisk.console?.fontSize, 16);
  } finally {
    if (prevRoot === undefined) delete process.env.SETTINGS_TEST_ROOT;
    else process.env.SETTINGS_TEST_ROOT = prevRoot;
    await rm(dir, { recursive: true, force: true });
  }
});

test('shortcuts.ts keeps qa.toggle key ID intact and updates global HUD labels to unified 提词 copy', () => {
  assert.ok(SHORTCUT_ACTION_IDS.includes('qa.toggle'));
  assert.equal(SHORTCUT_META_MAP['qa.toggle'].title, '开始 / 停止会议录音');
  assert.match(SHORTCUT_META_MAP['hud.toggle'].title, /提词/);
  assert.match(SHORTCUT_META_MAP['hud.modeGuidance'].title, /提词.*指导卡/);
  assert.match(SHORTCUT_META_MAP['hud.modeVerbatim'].title, /提词.*口播稿/);
  assert.match(SHORTCUT_META_MAP['hud.scrollUp'].title, /提词/);
  assert.match(SHORTCUT_META_MAP['hud.scrollDown'].title, /提词/);
});

// ── 3. StagePlayer getMirrorFused & shouldYieldFocus Behavior ────────────────

test('StagePlayer reuses cached getMirrorFused without probing OS and honors shouldYieldFocus for dual-screen Console', async () => {
  const createdWindows: FakeStageWin[] = [];
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, internal: true },
    { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, internal: false },
  ];
  let osProbeCalls = 0;
  let cachedMirrorFused = false;
  let yieldFocus = true;

  class FakeStageWin extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      send: () => {},
      focus: () => {
        this.wcFocusCount += 1;
      },
    });
    destroyed = false;
    focusCount = 0;
    wcFocusCount = 0;
    bounds: Electron.Rectangle;
    constructor(opts: { x: number; y: number; width: number; height: number }) {
      super();
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      createdWindows.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    isFocused() {
      return false;
    }
    setTitle() {}
    setBounds(b: Electron.Rectangle) {
      this.bounds = b;
    }
    show() {}
    moveTop() {}
    focus() {
      this.focusCount += 1;
    }
    close() {
      this.destroyed = true;
      this.emit('closed');
    }
  }

  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const stagePath = require.resolve('./stage');
  const prevStage = require.cache[stagePath];
  delete require.cache[stagePath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        BrowserWindow: Object.assign(FakeStageWin, {
          getFocusedWindow: () => ({ id: 'console' }),
        }),
        screen: Object.assign(new EventEmitter(), {
          getAllDisplays: () => displays,
          getPrimaryDisplay: () => displays[0],
          getDisplayMatching: () => displays[0],
        }),
        app: { getPath: () => os.tmpdir() },
      };
    }
    if (request === './displays') {
      return {
        findInternalDisplay: () => displays[0],
        isAnyDisplayMirrored: async () => {
          osProbeCalls += 1;
          return false;
        },
      };
    }
    if (request === './pages') {
      return { loadPage: async () => {} };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const { StagePlayer } = require('./stage') as typeof import('./stage');
    const stage = new StagePlayer({
      preload: '/tmp/preload.js',
      getMirrorFused: () => cachedMirrorFused,
      shouldYieldFocus: () => yieldFocus,
    });

    // Dual-screen extended with cached mirrorFused=false & shouldYieldFocus=true -> 0 OS probes, Console keeps focus
    await stage.startStudioHtml({ studioId: 'st-1', htmlPath: '/tmp/a.html', name: 'A', total: 2 });
    assert.equal(osProbeCalls, 0, 'StagePlayer with getMirrorFused must not spawn OS mirror probe');
    const win1 = createdWindows[0];
    assert.equal(win1.bounds.x, 1440);
    win1.emit('ready-to-show');
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(win1.focusCount, 0, 'dual-screen Console must not lose focus to Stage');
    assert.equal(win1.wcFocusCount, 0);
    stage.close();

    // Cached mirrorFused=true -> falls back to internal display, still 0 OS probes; shouldYieldFocus=false -> confirms focus
    cachedMirrorFused = true;
    yieldFocus = false;
    await stage.startStudioHtml({ studioId: 'st-2', htmlPath: '/tmp/b.html', name: 'B', total: 2 });
    assert.equal(osProbeCalls, 0);
    const win2 = createdWindows[1];
    assert.equal(win2.bounds.x, 0);
    win2.emit('ready-to-show');
    assert.equal(win2.focusCount, 1);
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(win2.focusCount, 2, 'single-screen/non-Console must keep 80ms focus confirm');
    stage.close();
  } finally {
    modAny._load = origLoad;
    if (prevStage) require.cache[stagePath] = prevStage;
    else delete require.cache[stagePath];
  }
});

// ── 4. End-to-end Main Process Integration: IPC Security, Dual-Screen Overlays, Shortcuts, Persistence ─

test('main.ts integration: presenter:update-prefs whitelist, Mini blackout/swap allowlists, dual-overlay safeDisplayId, Console X/scroll/Alt+Cmd+H, and miniCustomPos persistence', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-vis-main-'));
  const prevRoots = {
    SETTINGS_TEST_ROOT: process.env.SETTINGS_TEST_ROOT,
    DECK_TEST_ROOT: process.env.DECK_TEST_ROOT,
    STUDIO_TEST_ROOT: process.env.STUDIO_TEST_ROOT,
    WIKI_TEST_ROOT: process.env.WIKI_TEST_ROOT,
    MEETING_TEST_ROOT: process.env.MEETING_TEST_ROOT,
  };
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wiki');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  await Promise.all([
    mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true }),
    mkdir(process.env.DECK_TEST_ROOT, { recursive: true }),
    mkdir(process.env.STUDIO_TEST_ROOT, { recursive: true }),
    mkdir(process.env.WIKI_TEST_ROOT, { recursive: true }),
    mkdir(process.env.MEETING_TEST_ROOT, { recursive: true }),
  ]);

  const studioProjectId = 'st-vis-test';
  const studioHtmlDir = path.join(process.env.STUDIO_TEST_ROOT, studioProjectId, 'deck');
  const studioHtmlPath = path.join(studioHtmlDir, 'index.html');
  await mkdir(studioHtmlDir, { recursive: true });
  await writeFile(studioHtmlPath, '<html><body><section>Slide</section></body></html>', 'utf8');

  const appEmitter = new EventEmitter();
  const screenEmitter = new EventEmitter();
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const ipcOnHandlers = new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>();
  const registeredShortcuts = new Map<string, () => void>();
  let cursorPoint = { x: 100, y: 100 };

  const dInternal = {
    id: 1,
    internal: true,
    label: 'Built-in',
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 875 },
  };
  const dExternal = {
    id: 2,
    internal: false,
    label: 'Projector',
    bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
    workArea: { x: 1440, y: 0, width: 1920, height: 1080 },
  };
  let displays = [dInternal, dExternal];
  let mirrorProbeResult: 'mirrored' | 'extended' | 'unknown' = 'extended';
  let startSlideShowCalls: Array<{ sourcePath: string; slide?: number; dual: boolean }> = [];

  class FakeStagePlayer extends EventEmitter {
    active = false;
    isOpeningOrActive = false;
    relocateCalls = 0;
    stageSender = {
      id: 'stage-wc',
      mainFrame: {
        parent: null,
        url: pathToFileURL(path.join(__dirname, 'renderer', 'stage.html')).href,
      },
    };
    current: {
      studioId?: string;
      deckId?: string;
      sourcePath: string;
      slide: number;
      total: number;
      name: string;
      blackout?: boolean;
    } | null = null;
    isStageSender(sender?: unknown) {
      return this.active && sender === this.stageSender;
    }
    stageState() {
      return this.active ? this.current : null;
    }
    pptState(): PptState {
      if (!this.active || !this.current) return { kind: 'none' };
      return {
        kind: 'show',
        slide: this.current.slide,
        total: this.current.total,
        name: this.current.name,
        path: this.current.sourcePath,
      };
    }
    async startStudioHtml(params: { studioId: string; htmlPath: string; name: string; total: number }) {
      this.active = true;
      this.isOpeningOrActive = true;
      this.current = {
        studioId: params.studioId,
        sourcePath: path.resolve(params.htmlPath),
        slide: 1,
        total: params.total,
        name: params.name,
        blackout: false,
      };
      this.emit('state', this.pptState());
    }
    setBlackout(flag: boolean) {
      if (!this.current) return;
      this.current = { ...this.current, blackout: flag };
      this.emit('state', this.pptState());
    }
    async relocateDisplay() {
      this.relocateCalls += 1;
    }
    closeIfMatching() {
      return false;
    }
    closeIfStudio() {
      return false;
    }
    close() {
      const last = this.current;
      this.active = false;
      this.isOpeningOrActive = false;
      this.current = null;
      if (last) {
        this.emit('closed', { path: last.sourcePath, slide: last.slide });
        this.emit('state', { kind: 'none' });
      }
    }
    refocusIfActive() {}
  }

  class MockWindow extends EventEmitter {
    sent: Array<{ channel: string; payload: unknown }> = [];
    webContents: EventEmitter & {
      send: (ch: string, payload: unknown) => void;
      isDestroyed: () => boolean;
      getURL: () => string;
      mainFrame: { parent: null; url: string };
      setWindowOpenHandler: () => void;
    };
    destroyed = false;
    visible = false;
    bounds = { x: 100, y: 100, width: 680, height: 200 };
    pageName = '';

    constructor(opts?: { x?: number; y?: number; width?: number; height?: number; show?: boolean }) {
      super();
      this.visible = opts?.show !== false;
      if (opts && typeof opts.x === 'number' && typeof opts.y === 'number') {
        this.bounds = {
          x: opts.x,
          y: opts.y,
          width: opts.width ?? 680,
          height: opts.height ?? 200,
        };
      }
      const self = this;
      this.webContents = Object.assign(new EventEmitter(), {
        send: (ch: string, payload: unknown) => {
          self.sent.push({ channel: ch, payload });
        },
        isDestroyed: () => self.destroyed,
        getURL: () => self.webContents.mainFrame.url,
        mainFrame: { parent: null, url: '' },
        setWindowOpenHandler: () => {},
      });
    }
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return this.visible;
    }
    isMinimized() {
      return false;
    }
    isMaximized() {
      return false;
    }
    isFullScreen() {
      return false;
    }
    getNormalBounds() {
      return this.bounds;
    }
    getBounds() {
      return this.bounds;
    }
    getPosition(): [number, number] {
      return [this.bounds.x, this.bounds.y];
    }
    setPosition(x: number, y: number) {
      this.bounds = { ...this.bounds, x, y };
    }
    setMinimumSize() {}
    setContentProtection() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    setBounds(b: Electron.Rectangle) {
      this.bounds = { ...b };
    }
    show() {
      this.visible = true;
    }
    showInactive() {
      this.visible = true;
    }
    hide() {
      this.visible = false;
    }
    focus() {}
    moveTop() {}
    destroy() {
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
    close() {
      this.emit('close');
      this.destroy();
    }
  }

  const createdWindows: MockWindow[] = [];
  class TrackedWindow extends MockWindow {
    constructor(opts?: { x?: number; y?: number; width?: number; height?: number; show?: boolean }) {
      super(opts);
      createdWindows.push(this);
    }
  }

  const fakeScreen = Object.assign(screenEmitter, {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getDisplayNearestPoint: (pt: { x: number; y: number }) =>
      displays.find((d) => pt.x >= d.bounds.x && pt.x < d.bounds.x + d.bounds.width) ?? displays[0],
    getDisplayMatching: (rect: { x: number; y: number; width: number; height: number }) =>
      displays.find((d) => rect.x >= d.bounds.x && rect.x < d.bounds.x + d.bounds.width) ?? displays[0],
    getCursorScreenPoint: () => cursorPoint,
  });

  const mockSession = {
    setPermissionCheckHandler: () => {},
    setPermissionRequestHandler: () => {},
    on: () => {},
    protocol: { handle: () => {} },
    webRequest: { onBeforeRequest: () => {} },
  };

  const refs: {
    bridge: (EventEmitter & { start: () => void; stop: () => void }) | null;
    stage: FakeStagePlayer | null;
    studio: { project: { id: string; title: string; slides: Array<{ skip?: boolean }> } | null } | null;
  } = {
    bridge: null,
    stage: null,
    studio: null,
  };

  const origUnhandled = new Set(process.listeners('unhandledRejection'));
  const origUncaught = new Set(process.listeners('uncaughtException'));
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const mainPath = require.resolve('./main');
  const prevMain = require.cache[mainPath];
  delete require.cache[mainPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: Object.assign(appEmitter, {
          isPackaged: false,
          isReady: () => true,
          whenReady: () => Promise.resolve(),
          getPath: () => tmpRoot,
          setName: () => {},
          setPath: () => {},
          setAppUserModelId: () => {},
          requestSingleInstanceLock: () => true,
          quit: () => {},
          exit: () => {},
        }),
        BrowserWindow: TrackedWindow,
        clipboard: { writeText: () => {} },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) },
        globalShortcut: {
          register: (acc: string, cb: () => void) => {
            registeredShortcuts.set(acc, cb);
            return true;
          },
          unregisterAll: () => {
            registeredShortcuts.clear();
          },
        },
        ipcMain: {
          handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
            ipcHandlers.set(ch, fn);
          },
          on: (ch: string, fn: (event: unknown, ...args: unknown[]) => void) => {
            const list = ipcOnHandlers.get(ch) ?? [];
            list.push(fn);
            ipcOnHandlers.set(ch, list);
          },
        },
        Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
        Notification: { isSupported: () => false },
        protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
        screen: fakeScreen,
        session: { defaultSession: mockSession, fromPartition: () => mockSession },
        shell: { openExternal: async () => {}, trashItem: async () => {}, openPath: async () => '' },
        safeStorage: { isAsyncEncryptionAvailable: async () => false },
        systemPreferences: { getMediaAccessStatus: () => 'denied', askForMediaAccess: async () => false },
      };
    }
    if (request === './pages') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./pages');
      return {
        ...actual,
        loadPage: async (win: MockWindow, page: string) => {
          win.pageName = page;
          win.webContents.mainFrame.url = pathToFileURL(path.join(__dirname, 'renderer', `${page}.html`)).href;
        },
      };
    }
    if (request === './displays') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./displays');
      return {
        ...actual,
        findInternalDisplay: () => dInternal,
        probeDisplayMirroring: async () => mirrorProbeResult,
      };
    }
    if (request === './ppt-bridge') {
      return {
        PowerPointBridge: class extends EventEmitter {
          constructor() {
            super();
            refs.bridge = this;
          }
          start() {}
          stop() {}
        },
      };
    }
    if (request === './ppt-export') {
      const actual = origLoad.call(this, request, parent, isMain) as Record<string, unknown>;
      return {
        ...actual,
        listPresentations: async () => [],
        startSlideShow: async (sourcePath: string, slide?: number, dual = false) => {
          startSlideShowCalls.push({ sourcePath, slide, dual });
        },
      };
    }
    if (request === './stage') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./stage');
      return {
        ...actual,
        StagePlayer: class extends FakeStagePlayer {
          constructor() {
            super();
            refs.stage = this;
          }
        },
      };
    }
    if (request === './studio-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./studio-service');
      return {
        ...actual,
        StudioService: class extends actual.StudioService {
          constructor() {
            super();
            refs.studio = this as unknown as typeof refs.studio;
          }
          override buildPreviewDeck() {
            return null;
          }
        },
      };
    }
    if (request === './window-state') {
      return {
        prepWindowBounds: () => ({ x: 0, y: 0, width: 1200, height: 800, minWidth: 1080, minHeight: 680 }),
        rememberPrepWindow: () => {},
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    // Seed a saved miniCustomPos on the EXTERNAL display (projector!) to verify safeOverlayDisplayId override
    await writeFile(
      path.join(tmpRoot, 'mini-window-state.json'),
      JSON.stringify({ version: 1, x: 1800, y: 300 }),
      'utf8',
    );
    // Seed HUD saved displayId pointing at EXTERNAL display (2) too
    await writeFile(
      path.join(process.env.SETTINGS_TEST_ROOT, 'settings.json'),
      JSON.stringify({ hud: { displayId: 2, style: 'light' }, prompter: { mode: 'guidance' } }),
      'utf8',
    );

    require('./main');
    const deadline = Date.now() + 3000;
    while (createdWindows.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const hudWin = createdWindows.find((w) => w.pageName === 'hud')!;
    const miniWin = createdWindows.find((w) => w.pageName === 'mini')!;
    const prepWin = createdWindows.find((w) => w.pageName === 'prep')!;
    const bridgeInst = refs.bridge;
    const stageInst = refs.stage;
    const studioInst = refs.studio;
    assert.ok(hudWin && miniWin && prepWin && bridgeInst && stageInst && studioInst);
    const makeEvent = (win: MockWindow) => ({
      sender: win.webContents,
      senderFrame: win.webContents.mainFrame,
    });

    // Startup loaded persisted prompter.mode='guidance' and miniTheme='light' (without spamming prep-state to mini!)
    const liveGet = ipcHandlers.get('live:get')!;
    const initialLive = liveGet(makeEvent(prepWin)) as LiveState;
    assert.equal(initialLive.mode, 'guidance');
    assert.equal(initialLive.miniTheme, 'light');
    assert.equal(initialLive.displayTopology, 'dual-extended');
    assert.equal(initialLive.statusCode, 'ready');
    assert.equal(initialLive.hasStoredConsolePrefs, false);

    // Start dual-extended Stage show -> mode stays 'guidance' (NOT overwritten to 'verbatim'!) and Console opens
    studioInst.project = { id: studioProjectId, title: 'Dual Show', slides: [{}, {}] };
    await ipcHandlers.get('studio:start-preview-show')!(makeEvent(prepWin), 1);
    const presenterWinMock = createdWindows.find((w) => w.pageName === 'presenter')!;
    assert.ok(presenterWinMock, 'Presenter Console window must be created on dual-extended Stage start');
    presenterWinMock.emit('ready-to-show');
    assert.equal(presenterWinMock.visible, true);
    assert.equal(prepWin.visible, false, 'entering Stage with visible Prep must auto-collapse Prep');
    assert.equal(hudWin.visible, false);
    assert.equal(miniWin.visible, false);
    assert.equal((liveGet(makeEvent(prepWin)) as LiveState).mode, 'guidance', 'Stage start must NOT overwrite user mode');
    assert.equal((liveGet(makeEvent(prepWin)) as LiveState).activePrompterSurface, 'console');

    // Stage window (1/2 mode shortcuts) is authorized to invoke `live:set-mode`, while cardsHud/subframes stay blocked
    const setModeHandler = ipcHandlers.get('live:set-mode')!;
    const stageEvent = {
      sender: stageInst.stageSender,
      senderFrame: stageInst.stageSender.mainFrame,
    };
    await setModeHandler(stageEvent, 'verbatim');
    assert.equal((liveGet(makeEvent(prepWin)) as LiveState).mode, 'verbatim', 'Stage window must be allowed to switch mode via live:set-mode');
    await setModeHandler(stageEvent, 'guidance');
    assert.equal((liveGet(makeEvent(prepWin)) as LiveState).mode, 'guidance');
    assert.throws(
      () => setModeHandler(makeEvent(hudWin), 'verbatim'),
      /Unauthorized IPC sender/,
      'cardsHud must remain blocked from calling live:set-mode',
    );
    assert.throws(
      () =>
        setModeHandler(
          { sender: stageInst.stageSender, senderFrame: { parent: {}, url: 'studio://project/p/deck/index.html' } },
          'verbatim',
        ),
      /Unauthorized IPC frame/,
      'subframes inside Stage must remain blocked from calling live:set-mode',
    );

    // Global Alt+Cmd+Down / Alt+Cmd+Up route scroll to Presenter Console when activePrompterSurface === 'console'
    const scrollDownAcc = [...registeredShortcuts.keys()].find((k) => k.endsWith('+Down'))!;
    const scrollUpAcc = [...registeredShortcuts.keys()].find((k) => k.endsWith('+Up'))!;
    const toggleAcc = [...registeredShortcuts.keys()].find((k) => k.endsWith('+H'))!;
    presenterWinMock.sent.length = 0;
    registeredShortcuts.get(scrollDownAcc)!();
    registeredShortcuts.get(scrollUpAcc)!();
    await Promise.resolve();
    assert.ok(
      presenterWinMock.sent.some((m) => m.channel === 'presenter-scroll' && m.payload === 160),
      'Alt+Cmd+Down must route scroll to Presenter Console when active',
    );
    assert.ok(
      presenterWinMock.sent.some((m) => m.channel === 'presenter-scroll' && m.payload === -160),
      'Alt+Cmd+Up must route scroll to Presenter Console when active',
    );

    // Global Alt+Cmd+H hides Presenter Console (bringing up Mini fallback on speakerDisplayId) and restores it cleanly
    registeredShortcuts.get(toggleAcc)!();
    await Promise.resolve();
    assert.equal(presenterWinMock.visible, false, 'Alt+Cmd+H must hide active Presenter Console');
    assert.equal(hudWin.visible, false);
    assert.equal(miniWin.visible, true, 'Alt+Cmd+H hiding Console must show Mini fallback');
    assert.ok(miniWin.bounds.x >= dInternal.workArea.x && miniWin.bounds.x < dExternal.bounds.x);
    registeredShortcuts.get(toggleAcc)!();
    await Promise.resolve();
    assert.equal(presenterWinMock.visible, true, 'Second Alt+Cmd+H must restore Presenter Console');
    assert.equal(miniWin.visible, false);

    // Narrow whitelisted IPC `presenter:update-prefs`: ONLY allows console.{theme,fontSize} & prompter.scriptLayout
    const presenterUpdatePrefs = ipcHandlers.get('presenter:update-prefs')!;
    assert.throws(() => presenterUpdatePrefs(makeEvent(prepWin), { console: { theme: 'dark' } }), /Unauthorized IPC sender/);
    assert.throws(() => presenterUpdatePrefs(makeEvent(miniWin), { console: { theme: 'dark' } }), /Unauthorized IPC sender/);
    assert.throws(
      () => ipcHandlers.get('settings:update')!(makeEvent(presenterWinMock), { apiKey: 'hacked' }),
      /Unauthorized IPC sender/,
      'settings:update must remain strictly prep-only',
    );

    await presenterUpdatePrefs(makeEvent(presenterWinMock), {
      console: { theme: 'dark', fontSize: 26 },
      prompter: { scriptLayout: 'paragraph', autoShowOnPresent: false, mode: 'verbatim' },
      apiKey: 'should-be-dropped',
      studioAgent: { cliBin: '/evil/bin' },
    });
    const presState = ipcHandlers.get('presenter:get-state')!(makeEvent(presenterWinMock)) as PresenterState;
    assert.deepEqual(presState.console, { theme: 'dark', fontSize: 26 });
    assert.equal(presState.prompter?.scriptLayout, 'paragraph');
    assert.equal(presState.prompter?.autoShowOnPresent, true, 'disallowed prompter.autoShowOnPresent must be dropped');
    assert.equal(presState.prompter?.mode, 'guidance', 'disallowed prompter.mode must be dropped');
    assert.equal(presState.hasStoredConsolePrefs, true);

    // Closing Console via X hides Console ONLY (HUD stays hidden, Mini appears on INTERNAL speakerDisplayId, NEVER on projector!)
    presenterWinMock.close();
    assert.equal(hudWin.visible, false, 'closing Console X must NOT pop floating HUD');
    assert.equal(miniWin.visible, true, 'closing Console X must show Mini fallback');
    assert.ok(
      miniWin.bounds.x >= dInternal.workArea.x && miniWin.bounds.x < dExternal.bounds.x,
      `Mini fallback must be locked onto speakerDisplayId (internal), got x=${miniWin.bounds.x}`,
    );

    // Switch to floating HUD during dual-extended Stage -> BOTH HUD & Mini MUST be locked on INTERNAL (NOT saved EXTERNAL projector!)
    await ipcHandlers.get('presenter:set-prefer-hud')!(makeEvent(miniWin), true);
    assert.equal(hudWin.visible, true);
    assert.equal(miniWin.visible, true);
    assert.ok(
      hudWin.bounds.x >= dInternal.workArea.x && hudWin.bounds.x < dExternal.bounds.x,
      `cardsHud must override saved external displayId and lock to speakerDisplayId, got x=${hudWin.bounds.x}`,
    );
    assert.ok(
      miniWin.bounds.x >= dInternal.workArea.x && miniWin.bounds.x < dExternal.bounds.x,
      `miniWindow must override persisted external miniCustomPos and lock to speakerDisplayId, got x=${miniWin.bounds.x}`,
    );

    // Mini is allowed to toggle blackout (`stage:set-blackout`) and swap displays (`presenter:swap-displays`)
    for (const fn of ipcOnHandlers.get('stage:set-blackout') ?? []) fn(makeEvent(miniWin), true);
    assert.equal((liveGet(makeEvent(miniWin)) as LiveState).stageBlackout, true);
    for (const fn of ipcOnHandlers.get('stage:set-blackout') ?? []) fn(makeEvent(miniWin), false);
    assert.equal((liveGet(makeEvent(miniWin)) as LiveState).stageBlackout, false);

    // Swapping displays via Mini moves Stage, HUD, AND Mini to the new speakerDisplayId (EXTERNAL)!
    await ipcHandlers.get('presenter:swap-displays')!(makeEvent(miniWin));
    assert.equal(stageInst.relocateCalls, 1);
    assert.ok(
      hudWin.bounds.x >= dExternal.workArea.x,
      `swapPresenterDisplays must move cardsHud to new speakerDisplayId (external), got x=${hudWin.bounds.x}`,
    );
    assert.ok(
      miniWin.bounds.x >= dExternal.workArea.x,
      `swapPresenterDisplays must move miniWindow to new speakerDisplayId (external), got x=${miniWin.bounds.x}`,
    );

    // Dragging HUD onto stageDisplayId (INTERNAL while swapped) is clamped onto speakerDisplayId (EXTERNAL)
    const dragToggleAcc = [...registeredShortcuts.keys()].find((k) => k.endsWith('+M'))!;
    registeredShortcuts.get(dragToggleAcc)!(); // unlock HUD drag
    await Promise.resolve();
    assert.equal((liveGet(makeEvent(prepWin)) as LiveState).hudClickThrough, false);
    cursorPoint = { x: 2000, y: 100 };
    for (const fn of ipcOnHandlers.get('hud:drag') ?? []) fn(makeEvent(hudWin), 'start');
    cursorPoint = { x: 200, y: 100 }; // inside INTERNAL (currently stageDisplayId!)
    for (const fn of ipcOnHandlers.get('hud:drag') ?? []) fn(makeEvent(hudWin), 'move');
    assert.ok(
      hudWin.bounds.x >= dExternal.workArea.x,
      `hud:drag must clamp away from stageDisplayId, got x=${hudWin.bounds.x}`,
    );
    for (const fn of ipcOnHandlers.get('hud:drag') ?? []) fn(makeEvent(hudWin), 'end');
    registeredShortcuts.get(dragToggleAcc)!(); // re-lock HUD drag
    await Promise.resolve();
    assert.equal((liveGet(makeEvent(prepWin)) as LiveState).hudClickThrough, true);

    // Dragging Mini onto stageDisplayId (INTERNAL while swapped) is clamped onto speakerDisplayId (EXTERNAL) and persisted on end
    cursorPoint = { x: 2000, y: 400 };
    for (const fn of ipcOnHandlers.get('mini:drag') ?? []) fn(makeEvent(miniWin), 'start');
    cursorPoint = { x: 200, y: 200 }; // inside INTERNAL (currently stageDisplayId!)
    for (const fn of ipcOnHandlers.get('mini:drag') ?? []) fn(makeEvent(miniWin), 'move');
    assert.ok(
      miniWin.bounds.x >= dExternal.workArea.x,
      `mini:drag must clamp away from stageDisplayId, got x=${miniWin.bounds.x}`,
    );
    for (const fn of ipcOnHandlers.get('mini:drag') ?? []) fn(makeEvent(miniWin), 'end');
    const persistedMini = JSON.parse(await readFile(path.join(tmpRoot, 'mini-window-state.json'), 'utf8')) as {
      version: number;
      x: number;
      y: number;
    };
    assert.equal(persistedMini.version, 1);
    assert.ok(persistedMini.x >= dExternal.workArea.x);

    // Exit Stage -> clean teardown, Prep restores, zero HUD residue
    stageInst.close();
    assert.equal(hudWin.visible, false);
    assert.equal(miniWin.visible, false);
    assert.equal(prepWin.visible, true);

    // Regression (#22): flipping stage.active on identical PptState (PowerPoint <-> Stage on same deck/slide)
    // must NOT return early from syncEffectivePpt(); it must transition player, sessionDualSurface, and visibility.
    bridgeInst.emit('state', {
      kind: 'show',
      slide: 1,
      total: 2,
      name: 'Dual Show',
      path: path.resolve(studioHtmlPath),
    });
    const pptLive = liveGet(makeEvent(prepWin)) as LiveState;
    assert.equal(pptLive.stageActive, false);
    assert.equal(pptLive.presenterOpen, false);
    assert.equal(pptLive.sessionDualSurface, null);
    assert.equal(pptLive.activePrompterSurface, 'hud');
    assert.equal(hudWin.visible, true);

    // Start Stage with the exact same PptState (same name/path/slide/total) -> must open Presenter Console
    const winCountBeforeSamePpt = createdWindows.length;
    await ipcHandlers.get('studio:start-preview-show')!(makeEvent(prepWin), 1);
    const consoleAfterSwitch = createdWindows.slice(winCountBeforeSamePpt).find((w) => w.pageName === 'presenter')!;
    assert.ok(consoleAfterSwitch, 'flipping stage.active on identical PptState must open Presenter Console');
    consoleAfterSwitch.emit('ready-to-show');
    const stageLiveAfterSwitch = liveGet(makeEvent(prepWin)) as LiveState;
    assert.equal(stageLiveAfterSwitch.stageActive, true);
    assert.equal(stageLiveAfterSwitch.sessionDualSurface, 'console');
    assert.equal(stageLiveAfterSwitch.presenterOpen, true);
    assert.equal(stageLiveAfterSwitch.activePrompterSurface, 'console');
    assert.equal(consoleAfterSwitch.visible, true);
    assert.equal(hudWin.visible, false);

    // Close Stage back to identical PowerPoint show state -> must switch back to HUD + Mini without returning early
    stageInst.close();
    const backToPptLive = liveGet(makeEvent(prepWin)) as LiveState;
    assert.equal(backToPptLive.stageActive, false);
    assert.equal(backToPptLive.sessionDualSurface, null);
    assert.equal(backToPptLive.presenterOpen, false);
    assert.equal(backToPptLive.activePrompterSurface, 'hud');
    assert.equal(hudWin.visible, true);
    assert.equal(miniWin.visible, true);

    // Leave PowerPoint show cleanly before mirror-fuse test
    bridgeInst.emit('state', { kind: 'none' });
    assert.equal(hudWin.visible, false);
    assert.equal(miniWin.visible, false);
    assert.equal(prepWin.visible, true);

    // Mirror-fuse reuses cached mirrorFused in prep:start-slideshow (dual=false when mirrorFused=true)
    mirrorProbeResult = 'mirrored';
    screenEmitter.emit('display-added');
    await new Promise((r) => setTimeout(r, 30));
    await ipcHandlers.get('prep:start-slideshow')!(makeEvent(prepWin), '/tmp/demo.pptx', 1, { player: 'powerpoint' });
    assert.equal(startSlideShowCalls.length, 1);
    assert.equal(startSlideShowCalls[0].dual, false, 'prep:start-slideshow must pass dual=false when mirrorFused=true');

    appEmitter.emit('before-quit', { preventDefault: () => {} });
    await new Promise((r) => setTimeout(r, 30));
    appEmitter.emit('will-quit');
  } finally {
    modAny._load = origLoad;
    if (prevMain) require.cache[mainPath] = prevMain;
    else delete require.cache[mainPath];
    for (const [k, v] of Object.entries(prevRoots)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const l of process.listeners('unhandledRejection')) {
      if (!origUnhandled.has(l)) process.removeListener('unhandledRejection', l);
    }
    for (const l of process.listeners('uncaughtException')) {
      if (!origUncaught.has(l)) process.removeListener('uncaughtException', l);
    }
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

// ── 5. Codex Review Regressions (Real StagePlayer + Startup Mirror Probe + PDF/-1712 + Pace) ──

test('main.ts + real StagePlayer regressions: startup mirror probing (P1 #2), scaleFactor dual-screen preservation & swap (P1 #1), PDF + PPT -1712 guard (P2 #3), Stage 1/2 before-input-event (P2 #5)', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'auro-codex-reg-'));
  const prevRoots = {
    SETTINGS_TEST_ROOT: process.env.SETTINGS_TEST_ROOT,
    DECK_TEST_ROOT: process.env.DECK_TEST_ROOT,
    STUDIO_TEST_ROOT: process.env.STUDIO_TEST_ROOT,
    WIKI_TEST_ROOT: process.env.WIKI_TEST_ROOT,
    MEETING_TEST_ROOT: process.env.MEETING_TEST_ROOT,
  };
  process.env.SETTINGS_TEST_ROOT = path.join(tmpRoot, 'settings');
  process.env.DECK_TEST_ROOT = path.join(tmpRoot, 'decks');
  process.env.STUDIO_TEST_ROOT = path.join(tmpRoot, 'studio');
  process.env.WIKI_TEST_ROOT = path.join(tmpRoot, 'wiki');
  process.env.MEETING_TEST_ROOT = path.join(tmpRoot, 'meetings');
  await Promise.all([
    mkdir(process.env.SETTINGS_TEST_ROOT, { recursive: true }),
    mkdir(process.env.DECK_TEST_ROOT, { recursive: true }),
    mkdir(process.env.STUDIO_TEST_ROOT, { recursive: true }),
    mkdir(process.env.WIKI_TEST_ROOT, { recursive: true }),
    mkdir(process.env.MEETING_TEST_ROOT, { recursive: true }),
  ]);

  const studioProjectId = 'st-codex-reg';
  const studioHtmlDir = path.join(process.env.STUDIO_TEST_ROOT, studioProjectId, 'deck');
  const studioHtmlPath = path.join(studioHtmlDir, 'index.html');
  await mkdir(studioHtmlDir, { recursive: true });
  await writeFile(studioHtmlPath, '<html><body><section>Slide</section></body></html>', 'utf8');

  const appEmitter = new EventEmitter();
  const screenEmitter = new EventEmitter();
  const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const ipcOnHandlers = new Map<string, Array<(event: unknown, ...args: unknown[]) => void>>();

  const dInternal = {
    id: 1,
    internal: true,
    label: 'Built-in',
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 875 },
  };
  const dExternal = {
    id: 2,
    internal: false,
    label: 'Projector',
    bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
    workArea: { x: 1440, y: 0, width: 1920, height: 1080 },
  };
  const displays = [dInternal, dExternal];

  const probeGate: { release: ((res: 'mirrored' | 'extended' | 'unknown') => void) | null } = { release: null };
  let probeMode: 'defer' | 'extended' | 'mirrored' = 'defer';
  const probeDisplayMirroring = () => {
    if (probeMode === 'defer') {
      return new Promise<'mirrored' | 'extended' | 'unknown'>((resolve) => {
        probeGate.release = resolve;
      });
    }
    return Promise.resolve(probeMode);
  };

  class RealMockWindow extends EventEmitter {
    sent: Array<{ channel: string; payload: unknown }> = [];
    webContents: EventEmitter & {
      send: (ch: string, payload: unknown) => void;
      isDestroyed: () => boolean;
      getURL: () => string;
      mainFrame: { parent: null; url: string };
      setWindowOpenHandler: () => void;
      focus: () => void;
    };
    destroyed = false;
    visible = false;
    showCalls = 0;
    bounds = { x: 100, y: 100, width: 680, height: 200 };
    pageName = '';

    constructor(opts?: { x?: number; y?: number; width?: number; height?: number; show?: boolean }) {
      super();
      this.visible = opts?.show !== false;
      if (opts && typeof opts.x === 'number' && typeof opts.y === 'number') {
        this.bounds = {
          x: opts.x,
          y: opts.y,
          width: opts.width ?? 680,
          height: opts.height ?? 200,
        };
      }
      const self = this;
      this.webContents = Object.assign(new EventEmitter(), {
        send: (ch: string, payload: unknown) => {
          self.sent.push({ channel: ch, payload });
        },
        isDestroyed: () => self.destroyed,
        getURL: () => self.webContents.mainFrame.url,
        mainFrame: { parent: null, url: '' },
        setWindowOpenHandler: () => {},
        focus: () => {},
      });
    }
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return this.visible;
    }
    isFocused() {
      return false;
    }
    isMinimized() {
      return false;
    }
    isMaximized() {
      return false;
    }
    isFullScreen() {
      return false;
    }
    isSimpleFullScreen() {
      return false;
    }
    setSimpleFullScreen() {}
    setFullScreen() {}
    setTitle() {}
    getNormalBounds() {
      return this.bounds;
    }
    getBounds() {
      return this.bounds;
    }
    getPosition(): [number, number] {
      return [this.bounds.x, this.bounds.y];
    }
    setPosition(x: number, y: number) {
      this.bounds = { ...this.bounds, x, y };
    }
    setMinimumSize() {}
    setContentProtection() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    setBounds(b: Electron.Rectangle) {
      this.bounds = { ...b };
    }
    show() {
      this.showCalls += 1;
      this.visible = true;
    }
    showInactive() {
      this.showCalls += 1;
      this.visible = true;
    }
    hide() {
      this.visible = false;
    }
    focus() {}
    moveTop() {}
    destroy() {
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
    close() {
      this.emit('close');
      this.destroy();
    }
  }

  const createdWindows: RealMockWindow[] = [];
  class TrackedWindow extends RealMockWindow {
    static getFocusedWindow() {
      return null;
    }
    constructor(opts?: { x?: number; y?: number; width?: number; height?: number; show?: boolean }) {
      super(opts);
      createdWindows.push(this);
    }
  }

  const fakeScreen = Object.assign(screenEmitter, {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getDisplayNearestPoint: (pt: { x: number; y: number }) =>
      displays.find((d) => pt.x >= d.bounds.x && pt.x < d.bounds.x + d.bounds.width) ?? displays[0],
    getDisplayMatching: (rect: { x: number; y: number; width: number; height: number }) =>
      displays.find((d) => rect.x >= d.bounds.x && rect.x < d.bounds.x + d.bounds.width) ?? displays[0],
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
  });

  const mockSession = {
    setPermissionCheckHandler: () => {},
    setPermissionRequestHandler: () => {},
    on: () => {},
    protocol: { handle: () => {} },
    webRequest: { onBeforeRequest: () => {} },
  };

  const refs: {
    bridge: (EventEmitter & { start: () => void; stop: () => void }) | null;
    prep: { deck: { id: string; name: string; sourcePath: string; slides: unknown[] } | null } | null;
    studio: { project: { id: string; title: string; slides: Array<{ skip?: boolean }> } | null } | null;
  } = {
    bridge: null,
    prep: null,
    studio: null,
  };

  const origUnhandled = new Set(process.listeners('unhandledRejection'));
  const origUncaught = new Set(process.listeners('uncaughtException'));
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const mainPath = require.resolve('./main');
  const stagePath = require.resolve('./stage');
  const presenterWinPath = require.resolve('./presenter-window');
  const prevMain = require.cache[mainPath];
  const prevStage = require.cache[stagePath];
  const prevPresenterWin = require.cache[presenterWinPath];
  delete require.cache[mainPath];
  delete require.cache[stagePath];
  delete require.cache[presenterWinPath];

  modAny._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === 'electron') {
      return {
        app: Object.assign(appEmitter, {
          isPackaged: false,
          isReady: () => true,
          whenReady: () => Promise.resolve(),
          getPath: () => tmpRoot,
          setName: () => {},
          setPath: () => {},
          setAppUserModelId: () => {},
          requestSingleInstanceLock: () => true,
          quit: () => {},
          exit: () => {},
        }),
        BrowserWindow: TrackedWindow,
        clipboard: { writeText: () => {} },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) },
        globalShortcut: { register: () => true, unregisterAll: () => {} },
        ipcMain: {
          handle: (ch: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
            ipcHandlers.set(ch, fn);
          },
          on: (ch: string, fn: (event: unknown, ...args: unknown[]) => void) => {
            const list = ipcOnHandlers.get(ch) ?? [];
            list.push(fn);
            ipcOnHandlers.set(ch, list);
          },
        },
        Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
        Notification: { isSupported: () => false },
        protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
        screen: fakeScreen,
        session: { defaultSession: mockSession, fromPartition: () => mockSession },
        shell: { openExternal: async () => {}, trashItem: async () => {}, openPath: async () => '' },
        safeStorage: { isAsyncEncryptionAvailable: async () => false },
        systemPreferences: { getMediaAccessStatus: () => 'denied', askForMediaAccess: async () => false },
      };
    }
    if (request === './pages') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./pages');
      return {
        ...actual,
        loadPage: async (win: RealMockWindow, page: string) => {
          win.pageName = page;
          win.webContents.mainFrame.url = pathToFileURL(path.join(__dirname, 'renderer', `${page}.html`)).href;
        },
      };
    }
    if (request === './displays') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./displays');
      return {
        ...actual,
        findInternalDisplay: () => dInternal,
        probeDisplayMirroring,
      };
    }
    if (request === './ppt-bridge') {
      return {
        PowerPointBridge: class extends EventEmitter {
          constructor() {
            super();
            refs.bridge = this;
          }
          start() {}
          stop() {}
        },
      };
    }
    if (request === './prep-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./prep-service');
      return {
        ...actual,
        PrepService: class extends actual.PrepService {
          constructor() {
            super();
            refs.prep = this as unknown as typeof refs.prep;
          }
        },
      };
    }
    if (request === './studio-service') {
      const actual = origLoad.call(this, request, parent, isMain) as typeof import('./studio-service');
      return {
        ...actual,
        StudioService: class extends actual.StudioService {
          constructor() {
            super();
            refs.studio = this as unknown as typeof refs.studio;
          }
          override buildPreviewDeck() {
            return null;
          }
        },
      };
    }
    if (request === './window-state') {
      return {
        prepWindowBounds: () => ({ x: 0, y: 0, width: 1200, height: 800, minWidth: 1080, minHeight: 680 }),
        rememberPrepWindow: () => {},
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  const makeEvent = (win: RealMockWindow) => ({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  });

  try {
    require('./main');
    await new Promise((r) => setTimeout(r, 40));

    const prepWin = createdWindows.find((w) => w.pageName === 'prep')!;
    const hudWin = createdWindows.find((w) => w.pageName === 'hud')!;
    const miniWin = createdWindows.find((w) => w.pageName === 'mini')!;
    const bridgeInst = refs.bridge!;
    const prepInst = refs.prep!;
    const studioInst = refs.studio!;
    assert.ok(prepWin && hudWin && miniWin && bridgeInst && prepInst && studioInst);
    assert.ok(probeGate.release, 'initial startup probe must be in flight');

    // ── Codex P1 #2: Startup under mirrored PowerPoint show must NOT leak HUD or Mini before probe finishes ──
    bridgeInst.emit('state', { kind: 'show', slide: 1, total: 5, name: 'Mirrored.pptx', path: '/tmp/mirrored.pptx' });
    assert.equal(hudWin.visible, false, 'HUD must stay hidden while initial startup mirror probe is pending');
    assert.equal(miniWin.visible, false, 'Mini must stay hidden while initial startup mirror probe is pending');
    assert.equal(hudWin.showCalls, 0, 'HUD must never flash before initial startup mirror probe finishes');
    assert.equal(miniWin.showCalls, 0, 'Mini must never flash before initial startup mirror probe finishes');

    // Initial startup probe resolves as mirrored -> overlays remain strictly hidden, zero flash!
    probeGate.release!('mirrored');
    probeGate.release = null;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hudWin.visible, false);
    assert.equal(miniWin.visible, false);
    assert.equal(hudWin.showCalls, 0);
    assert.equal(miniWin.showCalls, 0);

    // Switch back to extended (no mirroring) cleanly and leave PowerPoint show
    probeMode = 'extended';
    screenEmitter.emit('display-added');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hudWin.visible, true, 'after confirming extended mode, HUD shows for active PowerPoint show');
    bridgeInst.emit('state', { kind: 'none' });
    assert.equal(hudWin.visible, false);
    assert.equal(prepWin.visible, true);

    // ── Codex P2 #3: PDF open in Prep + PowerPoint transient -1712 error must preserve user's manual hide ──
    prepInst.deck = {
      id: 'pdf-1',
      name: 'Notes.pdf',
      sourcePath: '/tmp/notes.pdf',
      slides: [{ index: 1 }, { index: 2 }],
    };
    bridgeInst.emit('state', { kind: 'show', slide: 1, total: 5, name: 'Live.pptx', path: '/tmp/live.pptx' });
    assert.equal(prepWin.visible, false);
    assert.equal(hudWin.visible, true);

    // User manually hides HUD mid-show
    await ipcHandlers.get('live:set-hud-hidden')!(makeEvent(miniWin), true);
    assert.equal(hudWin.visible, false);

    // PowerPoint returns transient -1712 error while PDF is open in Prep -> Prep must NOT pop up!
    bridgeInst.emit('state', { kind: 'error', message: '-1712 timeout' });
    assert.equal(prepWin.visible, false, 'transient -1712 with open PDF must NOT pop prepWindow');
    assert.equal(hudWin.visible, false);

    // PowerPoint recovers -> HUD MUST stay manually hidden!
    bridgeInst.emit('state', { kind: 'show', slide: 2, total: 5, name: 'Live.pptx', path: '/tmp/live.pptx' });
    assert.equal(hudWin.visible, false, 'HUD must remain hidden after transient -1712 recovery with open PDF');

    // PowerPoint hits error then actually quits to 'none' -> must exit cleanly and restore Prep!
    bridgeInst.emit('state', { kind: 'error', message: '-1712 timeout' });
    bridgeInst.emit('state', { kind: 'none' });
    assert.equal(prepWin.visible, true, 'explicit exit to none after error with open PDF must restore prepWindow');

    // ── Codex P1 #1 & P2 #5: Real StagePlayer + scaleFactor display change preserves dual-screen & swap ──
    studioInst.project = { id: studioProjectId, title: 'Dual Real Stage', slides: [{}, {}] };
    await ipcHandlers.get('studio:start-preview-show')!(makeEvent(prepWin), 1);
    const stageWin = createdWindows.find((w) => w.pageName === 'stage')!;
    const presenterWinMock = createdWindows.find((w) => w.pageName === 'presenter')!;
    assert.ok(stageWin && presenterWinMock);
    stageWin.emit('ready-to-show');
    presenterWinMock.emit('ready-to-show');
    assert.equal(stageWin.bounds.x, dExternal.bounds.x, 'Stage starts on external projector');
    assert.ok(presenterWinMock.bounds.x < dExternal.bounds.x, 'Presenter Console starts on internal display');

    // Codex P2 #5: real StagePlayer before-input-event intercepts plain 1 / 2 and switches mode via main.ts
    const liveGet = ipcHandlers.get('live:get')!;
    let prevented1 = false;
    stageWin.webContents.emit(
      'before-input-event',
      { preventDefault: () => { prevented1 = true; } },
      { type: 'keyDown', key: '1', meta: false, control: false, alt: false, shift: false, isComposing: false },
    );
    assert.equal(prevented1, true);
    assert.equal((liveGet(makeEvent(prepWin)) as LiveState).mode, 'guidance');
    let prevented2 = false;
    stageWin.webContents.emit(
      'before-input-event',
      { preventDefault: () => { prevented2 = true; } },
      { type: 'keyDown', key: '2', meta: false, control: false, alt: false, shift: false, isComposing: false },
    );
    assert.equal(prevented2, true);
    assert.equal((liveGet(makeEvent(prepWin)) as LiveState).mode, 'verbatim');

    // Simulate scaleFactor change during dual-screen presentation (unswapped) with deferred probe
    probeMode = 'defer';
    screenEmitter.emit('display-metrics-changed', {}, dExternal, ['scaleFactor']);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      stageWin.bounds.x,
      dExternal.bounds.x,
      'Stage must NOT jump to internal screen during scaleFactor optimistic-hide probe',
    );
    assert.equal(presenterWinMock.visible, false, 'Presenter Console hides optimistically during probe');
    probeGate.release!('extended');
    probeGate.release = null;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stageWin.bounds.x, dExternal.bounds.x, 'Stage remains on external projector after probe');
    assert.equal(presenterWinMock.visible, true, 'Presenter Console restores after probe');
    assert.ok(
      presenterWinMock.bounds.x < dExternal.bounds.x,
      'Presenter Console stays on internal screen (separate from Stage)',
    );

    // Now swap displays (Stage -> internal, Presenter Console -> external), then trigger scaleFactor change again!
    probeMode = 'extended';
    await ipcHandlers.get('presenter:swap-displays')!(makeEvent(presenterWinMock));
    assert.equal(stageWin.bounds.x, dInternal.bounds.x, 'after swap, Stage moves to internal');
    assert.ok(presenterWinMock.bounds.x >= dExternal.bounds.x, 'after swap, Presenter Console moves to external');

    probeMode = 'defer';
    screenEmitter.emit('display-metrics-changed', {}, dInternal, ['scaleFactor']);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      stageWin.bounds.x,
      dInternal.bounds.x,
      'swapped Stage must stay on internal during scaleFactor probe',
    );
    probeGate.release!('extended');
    probeGate.release = null;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stageWin.bounds.x, dInternal.bounds.x, 'swapped Stage choice preserved after scaleFactor probe');
    assert.equal(presenterWinMock.visible, true);
    assert.ok(
      presenterWinMock.bounds.x >= dExternal.bounds.x,
      'swapped Presenter Console stays on external screen after scaleFactor probe',
    );

    appEmitter.emit('before-quit', { preventDefault: () => {} });
    await new Promise((r) => setTimeout(r, 30));
    appEmitter.emit('will-quit');
  } finally {
    modAny._load = origLoad;
    if (prevMain) require.cache[mainPath] = prevMain;
    else delete require.cache[mainPath];
    if (prevStage) require.cache[stagePath] = prevStage;
    else delete require.cache[stagePath];
    if (prevPresenterWin) require.cache[presenterWinPath] = prevPresenterWin;
    else delete require.cache[presenterWinPath];
    for (const [k, v] of Object.entries(prevRoots)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const l of process.listeners('unhandledRejection')) {
      if (!origUnhandled.has(l)) process.removeListener('unhandledRejection', l);
    }
    for (const l of process.listeners('uncaughtException')) {
      if (!origUncaught.has(l)) process.removeListener('uncaughtException', l);
    }
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('Presenter Console reuses paceNeedsLook when showClock is false (Codex P2 #6)', async () => {
  const hudSrc = await readFile(path.resolve(__dirname, '..', 'src', 'shared', 'HudPanel.tsx'), 'utf8');
  const presenterSrc = await readFile(path.resolve(__dirname, '..', 'src', 'presenter', 'main.tsx'), 'utf8');
  assert.match(hudSrc, /export function paceNeedsLook\(/);
  assert.match(presenterSrc, /import\s*\{\s*paceNeedsLook\s*\}\s*from\s*'\.\.\/shared\/HudPanel'/);
  assert.match(presenterSrc, /const shouldShowClock = Boolean\(pace && \(showClock \|\| paceNeedsLook\(pace\)\)\)/);
});
