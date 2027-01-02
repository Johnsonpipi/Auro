import { tr } from '../../electron/i18n';
import { memo, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useUiLocale } from '../shared/useUiLocale';
import type {
  CardMode,
  DeckDeliveryMode,
  DeckPlaybookId,
  HudStatus,
  ScriptLayout,
} from '../../electron/types';
import { deckTitle } from '../../electron/deck-match';
import { api, initUiLocale } from '../api';
import { CardView } from '../shared/CardView';
import { ErrorBoundary } from '../shared/ErrorBoundary';
import { HudHint, HudPanel } from '../shared/HudPanel';
import { PaceStrip } from '../shared/PaceStrip';
import './hud.css';

function sameHudSlide(a: HudStatus['slide'], b: HudStatus['slide']): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.index !== b.index || a.status !== b.status || a.error !== b.error) return false;
  if (a.cards === b.cards) return true;
  if (!a.cards || !b.cards) return false;
  return (
    a.cards.guidance.headline === b.cards.guidance.headline &&
    a.cards.guidance.transition === b.cards.guidance.transition &&
    a.cards.verbatim.script === b.cards.verbatim.script &&
    a.cards.guidance.flow.length === b.cards.guidance.flow.length &&
    a.cards.guidance.flow.every((v, i) => v === b.cards!.guidance.flow[i]) &&
    a.cards.guidance.keyFacts.length === b.cards.guidance.keyFacts.length &&
    a.cards.guidance.keyFacts.every((v, i) => v === b.cards!.guidance.keyFacts[i])
  );
}

function Hud() {
  useUiLocale();
  const [status, setStatus] = useState<HudStatus | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const lastStatusSigRef = useRef<string | null>(null);
  const lastReportedHeightRef = useRef<number>(-1);
  const dragMoveRafRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (dragMoveRafRef.current !== null) {
        window.cancelAnimationFrame(dragMoveRafRef.current);
        dragMoveRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let receivedPush = false;
    const applyStatus = (next: HudStatus) => {
      const sig = JSON.stringify(next);
      if (sig === lastStatusSigRef.current) return;
      lastStatusSigRef.current = sig;
      setStatus(next);
    };
    const off = api.onHudStatus((next) => {
      receivedPush = true;
      applyStatus(next);
    });
    api
      .getHudStatus?.()
      .then((initial) => {
        if (!cancelled && !receivedPush && initial) applyStatus(initial);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  useEffect(() => {
    return api.onHudScroll?.((deltaPx) => {
      const body = panelRef.current?.querySelector<HTMLElement>('.hud-body');
      if (!body || typeof deltaPx !== 'number' || !Number.isFinite(deltaPx)) return;
      body.scrollBy({ top: deltaPx, behavior: 'smooth' });
    });
  }, []);

  // A new slide starts from the top.
  useEffect(() => {
    const body = panelRef.current?.querySelector('.hud-body');
    if (body) body.scrollTo({ top: 0 });
  }, [status?.deckName, status?.slide?.index, status?.mode]);

  // The window follows the card's height (the main process clamps it). The panel stops at the window's
  // height, so what gets reported is the height the content wants, or the window could never grow back.
  useEffect(() => {
    const panel = panelRef.current;
    const body = panel?.querySelector<HTMLElement>('.hud-body');
    const inner = body?.firstElementChild;
    if (!panel || !body || !inner) return;
    const markMore = () => body.classList.toggle('has-more', body.scrollTop + body.clientHeight < body.scrollHeight - 2);
    let resizeRaf: number | null = null;
    const flushResize = () => {
      resizeRaf = null;
      const nextHeight = Math.ceil(panel.offsetHeight - body.clientHeight + inner.getBoundingClientRect().height);
      if (nextHeight > 0 && nextHeight !== lastReportedHeightRef.current) {
        lastReportedHeightRef.current = nextHeight;
        api.resizeHud(nextHeight);
      }
      markMore();
    };
    const scheduleResize = () => {
      if (resizeRaf !== null) return;
      resizeRaf = window.requestAnimationFrame(flushResize);
    };
    const observer = new ResizeObserver(scheduleResize);
    for (const el of [panel, body, inner]) observer.observe(el);
    body.addEventListener('scroll', markMore, { passive: true });
    return () => {
      if (resizeRaf !== null) window.cancelAnimationFrame(resizeRaf);
      observer.disconnect();
      body.removeEventListener('scroll', markMore);
    };
  }, [status === null]);

  // Stabilize slide reference across 1Hz pace ticks without synchronous JSON.stringify during render.
  const slideRef = useRef<HudStatus['slide']>(null);
  const rawSlide = status?.slide ?? null;
  if (!sameHudSlide(slideRef.current, rawSlide)) {
    slideRef.current = rawSlide;
  }
  const stableSlide = slideRef.current;

  const pptRef = useRef<{ sig: string; value: HudStatus['ppt'] | null }>({ sig: '', value: null });
  const rawPpt = status?.ppt ?? null;
  const pptSig =
    !rawPpt
      ? ''
      : rawPpt.kind === 'error'
        ? `error:${rawPpt.message}`
        : rawPpt.kind === 'none'
          ? 'none'
          : `${rawPpt.kind}:${rawPpt.name}`;
  if (pptSig !== pptRef.current.sig) {
    pptRef.current = { sig: pptSig, value: rawPpt };
  }
  const stablePpt = pptRef.current.value;

  if (!status || !stablePpt) return null;
  const { ppt } = status;
  const unlocked = !status.clickThrough;
  const paceHint = status.pace?.hint ?? null;
  const scriptLayout: ScriptLayout = status.prompter?.scriptLayout ?? status.appearance.scriptLayout ?? 'beats';

  return (
    <HudPanel
      panelRef={panelRef}
      dragTarget={status.dragTarget}
      onPointerDown={
        unlocked
          ? (e) => {
              if (e.button !== 0) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              api.dragHud('start');
            }
          : undefined
      }
      onPointerMove={
        unlocked
          ? (e) => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
              if (dragMoveRafRef.current !== null) return;
              dragMoveRafRef.current = window.requestAnimationFrame(() => {
                dragMoveRafRef.current = null;
                api.dragHud('move');
              });
            }
          : undefined
      }
      onPointerUp={
        unlocked
          ? (e) => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
              e.currentTarget.releasePointerCapture(e.pointerId);
              if (dragMoveRafRef.current !== null) {
                window.cancelAnimationFrame(dragMoveRafRef.current);
                dragMoveRafRef.current = null;
              }
              api.dragHud('end');
            }
          : undefined
      }
      onPointerCancel={
        unlocked
          ? (e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
                if (dragMoveRafRef.current !== null) {
                  window.cancelAnimationFrame(dragMoveRafRef.current);
                  dragMoveRafRef.current = null;
                }
                api.dragHud('end');
              }
            }
          : undefined
      }
      look={status.appearance}
      page={ppt.kind === 'show' || ppt.kind === 'edit' ? { slide: ppt.slide, total: ppt.total } : null}
      mode={status.mode}
      stealth={status.stealth}
      unlocked={unlocked}
      clickThrough={status.clickThrough}
      paused={status.mirrorFused}
      externalScreen={status.screen.internal ? null : status.screen.name}
      pace={status.pace ? { hud: status.pace, showClock: status.paceSettings.showClock } : null}
      shortcuts={status.shortcuts}
    >
      <Body
        ppt={stablePpt}
        slide={stableSlide}
        mode={status.mode}
        playbookId={status.playbookId}
        deliveryMode={status.deliveryMode}
        scriptLayout={scriptLayout}
      />
      {paceHint && <PaceStrip hint={paceHint} />}
    </HudPanel>
  );
}

const Body = memo(function Body({
  ppt,
  slide,
  mode,
  playbookId,
  deliveryMode,
  scriptLayout,
}: {
  ppt: HudStatus['ppt'];
  slide: HudStatus['slide'];
  mode: CardMode;
  playbookId?: DeckPlaybookId;
  deliveryMode?: DeckDeliveryMode;
  scriptLayout: ScriptLayout;
}) {
  useUiLocale();
  if (ppt.kind === 'error') return <HudHint tone="error" title={tr('读不到 PowerPoint')} detail={ppt.message} />;
  if (ppt.kind === 'none') return <HudHint tone="wait" title={tr('等待打开演示文稿')} detail={tr('放映 PDF 或在 PowerPoint 里打开后，浮窗会跟着翻页')} />;
  if (!slide)
    return (
      <HudHint
        tone="wait"
        title={tr('《{0}》还没有提词卡', deckTitle(ppt.name))}
        detail={tr('打开 Auro 备战台准备')}
      />
    );
  if (slide.status === 'error' && !slide.cards) return <HudHint tone="error" title={tr('这一页生成失败')} detail={slide.error} />;
  if (!slide.cards) return <HudHint tone="busy" title={tr('这一页的提词卡还在生成…')} />;
  return (
    <CardView
      cards={slide.cards}
      mode={mode}
      playbookId={playbookId}
      deliveryMode={deliveryMode}
      layout={scriptLayout}
    />
  );
});

function HudRoot() {
  useUiLocale();
  return (
    <ErrorBoundary compact label={tr('顶部浮窗')}>
      <Hud />
    </ErrorBoundary>
  );
}

void initUiLocale()
  .catch(() => {})
  .then(() => {
    createRoot(document.getElementById('root')!).render(<HudRoot />);
  });
