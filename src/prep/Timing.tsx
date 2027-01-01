import { tr } from '../../electron/i18n';
import { RiTimerLine } from '@remixicon/react';
import { App, Button, Checkbox, InputNumber, Modal, Popover, Tooltip } from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import { deckTitle } from '../../electron/deck-match';
import { clock, displaySpeechUnits, plannedTotal, scriptLength, scriptStale, scriptTarget, spoken, STEP_SEC } from '../../electron/pace';
import { formatShortcutHint } from '../../electron/shortcuts';
import type { Deck, DeckPrepareOptions, DeckSlide, ShortcutBindings, SlidePlan } from '../../electron/types';
import { api } from '../api';
import { formatShortcutLabel } from '../shared/platform';
import { FlowClock, FlowNumber } from './shared/FlowNumber';

// Writing scripts to the time: the speaking rate, whether a run is going, and how to start one (it checks for a key first).
export interface ScriptOps {
  rate: number;
  busy: boolean;
  rewrite: (indices?: number[]) => void;
}

// Slides whose script was written for another length than their time now asks for.
export function staleScripts(deck: Deck, rate: number): DeckSlide[] {
  const t = deck.timing;
  return t ? deck.slides.filter((s) => s.status !== 'generating' && scriptStale(s, t.slides[s.index], rate)) : [];
}

// ── Before generating: how long the talk is ──────────────────

// What the dialog asks about: the presentation, and the length set last time, if any.
export interface LengthAsk {
  name: string;
  slideCount?: number;
  talkSec?: number;
  qaSec?: number;
  note?: string; // e.g. that regenerating overwrites hand edits
  danger?: boolean;
  allowSkipGenerate?: boolean; // offer "仅导入页面，稍后手动出稿" on import (default true)
  start: (talkSec: number, qaSec: number, options?: DeckPrepareOptions) => void;
}

const TALK_PRESETS = [5, 10, 15, 20, 30];

export function LengthDialog({ ask, rate, onClose }: { ask: LengthAsk | null; rate: number; onClose: () => void }) {
  const [talk, setTalk] = useState<number | null>(15);
  const [qa, setQa] = useState<number | null>(0);
  useEffect(() => {
    if (!ask) return;
    setTalk(ask.talkSec ? ask.talkSec / 60 : 15);
    setQa(ask.qaSec ? ask.qaSec / 60 : 0);
  }, [ask]);
  const start = (skipGenerate = false) => {
    if (!ask) return;
    const talkSec = talk ? Math.round(talk * 60) : 0;
    if (!skipGenerate && !talkSec) return;
    ask.start(talkSec, Math.round((qa ?? 0) * 60), skipGenerate ? { skipGenerate: true } : undefined);
    onClose();
  };
  const showSkipOption = ask?.allowSkipGenerate !== false;
  const chars = talk ? Math.round((talk * rate * 0.95) / 100) * 100 : 0;
  const perSlide = talk && ask?.slideCount ? (talk * 60) / ask.slideCount : 0;

  return (
    <Modal
      open={ask !== null}
      title={ask ? tr('「{0}」讲多久？', deckTitle(ask.name)) : ''}
      onCancel={onClose}
      width={showSkipOption ? 480 : 400}
      destroyOnHidden
      footer={
        <div className="length-dialog__footer">
          <Button onClick={onClose}>{tr('取消')}</Button>
          {showSkipOption && (
            <Button onClick={() => start(true)}>{tr('仅导入页面，稍后手动出稿')}</Button>
          )}
          <Button type="primary" disabled={!talk} danger={ask?.danger} onClick={() => start(false)}>
            {tr('开始生成全篇讲稿')}
          </Button>
        </div>
      }
    >
      <div className="timing-pop timing-pop--dialog">
        <p className="timing-pop__desc">
          {tr('AI 会结合每页画面和备注生成口播讲稿与提词卡{0}，并按内容量分配每页时长。', ask?.slideCount ? tr('（共 {0} 页）', ask.slideCount) : '')}
        </p>

        <div className="timing-pop__fields">
          <label className="timing-pop__field">
            <span className="timing-pop__label">{tr('陈述时长')}</span>
            <InputNumber
              min={1}
              max={180}
              step={0.5}
              precision={1}
              value={talk}
              onChange={setTalk}
              suffix={tr('分钟')}
              style={{ width: '100%' }}
              autoFocus
              onPressEnter={() => start(false)}
            />
          </label>
          <label className="timing-pop__field">
            <span className="timing-pop__label">
              {tr('答辩时长')}<em>{tr('0 为不计')}</em>
            </span>
            <InputNumber
              min={0}
              max={120}
              step={0.5}
              precision={1}
              value={qa}
              onChange={setQa}
              suffix={tr('分钟')}
              style={{ width: '100%' }}
              onPressEnter={() => start(false)}
            />
          </label>
        </div>

        <div className="timing-pop__presets" role="group" aria-label={tr('常用陈述时长')}>
          {TALK_PRESETS.map((m) => (
            <button
              key={m}
              type="button"
              className={`timing-pop__preset ${talk === m ? 'is-on' : ''}`}
              onClick={() => setTalk(m)}
            >
              {tr('{0} 分钟', m)}
            </button>
          ))}
        </div>

        {talk ? (
          <div className="timing-pop__sum">
            {tr('口播稿约')} <FlowNumber value={displaySpeechUnits(chars)} /> {tr('字（{0} 字/分）', displaySpeechUnits(rate))}{perSlide ? (' ' + tr('· 平均每页 {0}', spoken(perSlide))) : ''}
          </div>
        ) : null}
        {ask?.note && <p className="timing-pop__stale">{ask.note}</p>}
      </div>
    </Modal>
  );
}

// ── The deck's length (top bar of a deck) ────────────────────

export function TimingButton({ deck, scripts, shortcuts }: { deck: Deck; scripts: ScriptOps; shortcuts?: ShortcutBindings }) {
  const { message } = App.useApp();
  const t = deck.timing;
  const kToggle = formatShortcutLabel(formatShortcutHint(shortcuts, 'pace.toggle'));
  const [open, setOpen] = useState(false);
  const [talk, setTalk] = useState<number | null>(15);
  const [qa, setQa] = useState<number | null>(0);
  const hasCards = useMemo(() => deck.slides.some((s) => !s.hidden && s.cards), [deck.slides]);
  const [rewrite, setRewrite] = useState(true);
  const prevOpenRef = useRef(false);
  const prevDeckIdRef = useRef<string | null>(null);
  // Only hydrate inputs when opening the popover or switching to a different deck.
  // Background `prep-state` pushes clone `deck.timing` and would otherwise wipe unsaved edits.
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    const deckChangedWhileOpen = open && prevDeckIdRef.current !== deck.id;
    prevOpenRef.current = open;
    if (open) prevDeckIdRef.current = deck.id;
    if (!justOpened && !deckChangedWhileOpen) return;
    setTalk(t ? t.talkSec / 60 : 15);
    setQa(t ? t.qaSec / 60 : 0);
    setRewrite(true);
  }, [open, deck.id]);

  const locked = useMemo(() => (t ? Object.values(t.slides).filter((p) => p.locked).length : 0), [t]);
  const total = useMemo(() => (t ? plannedTotal(t) : 0), [t]);
  const over = t ? total + t.reserveSec - t.talkSec : 0;
  const stale = useMemo(() => staleScripts(deck, scripts.rate).length, [deck, scripts.rate]);
  // What the scripts add up to when read at the set rate, against the talk's length.
  const { writtenCount, scriptSec } = useMemo(() => {
    const written = deck.slides.filter((s) => !s.hidden && s.cards);
    const chars = written.reduce((n, s) => n + scriptLength(s.cards!.verbatim.script), 0);
    return { writtenCount: written.length, scriptSec: Math.round((chars / scripts.rate) * 60) };
  }, [deck.slides, scripts.rate]);
  const scriptOver = t && writtenCount > 0 ? scriptSec - t.talkSec > Math.max(15, t.talkSec * 0.05) : false;
  const apply = (fresh = false) => {
    if (!talk) return;
    const again = hasCards && rewrite && !scripts.busy;
    void api
      .setTiming(Math.round(talk * 60), Math.round((qa ?? 0) * 60), fresh)
      .then(() => {
        if (again) scripts.rewrite();
      })
      .catch((err) => message.error(err instanceof Error ? err.message : String(err)));
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomRight"
      arrow={false}
      content={
        <div className="timing-pop">
          <div className="timing-pop__head">
            <strong>{tr('演讲时长')}</strong>
            <span>{tr('{0} 页', deck.slides.filter((s) => !s.hidden).length)}</span>
          </div>

          <div className="timing-pop__fields">
            <label className="timing-pop__field">
              <span className="timing-pop__label">{tr('陈述')}</span>
              <InputNumber
                min={1}
                max={180}
                step={0.5}
                precision={1}
                value={talk}
                onChange={setTalk}
                suffix={tr('分钟')}
                style={{ width: '100%' }}
                autoFocus
                onPressEnter={() => apply()}
              />
            </label>
            <label className="timing-pop__field">
              <span className="timing-pop__label">
                {tr('答辩')}<em>{tr('0 为不计')}</em>
              </span>
              <InputNumber
                min={0}
                max={120}
                step={0.5}
                precision={1}
                value={qa}
                onChange={setQa}
                suffix={tr('分钟')}
                style={{ width: '100%' }}
                onPressEnter={() => apply()}
              />
            </label>
          </div>

          <div className="timing-pop__presets" role="group" aria-label={tr('常用陈述时长')}>
            {TALK_PRESETS.map((m) => (
              <button
                key={m}
                type="button"
                className={`timing-pop__preset ${talk === m ? 'is-on' : ''}`}
                onClick={() => setTalk(m)}
              >
                {m}m
              </button>
            ))}
          </div>

          {t && (
            <div className={`timing-pop__sum ${over > 0 ? 'is-over' : ''}`}>
              {tr('已分配')} <FlowClock seconds={total} /> / <FlowClock seconds={t.talkSec} />
              {over > 0 ? (' ' + tr('· 超出 {0}', spoken(over))) : (' ' + tr('· 留 {0} 余量', spoken(t.reserveSec)))}
            </div>
          )}

          {hasCards && (
            <label className="timing-pop__check">
              <Checkbox checked={rewrite} disabled={scripts.busy} onChange={(e) => setRewrite(e.target.checked)} />
              <span>
                <strong>{tr('按新时长重写口播稿')}</strong>
                <em>{tr('按 {0} 字/分 · 指导卡与手改页保留不变', displaySpeechUnits(scripts.rate))}</em>
              </span>
            </label>
          )}

          {t && stale > 0 && (
            <div className="timing-pop__notice">
              <span>{tr('{0} 页口播稿与当前时长不匹配', stale)}</span>
              <button
                type="button"
                className="timing-pop__inline-btn"
                disabled={scripts.busy}
                onClick={() => {
                  scripts.rewrite();
                  setOpen(false);
                }}
              >
                {tr('仅重写这 {0} 页', stale)}
              </button>
            </div>
          )}

          {t?.learned && (
            <div className="timing-pop__meta-row">
              <span>{tr('按 {0} 排练节奏分配', dayLabel(t.learned.at))}</span>
              <button
                type="button"
                className="timing-pop__inline-btn"
                onClick={() => {
                  void api.applyRehearsal(null).catch((err) => message.error(err instanceof Error ? err.message : String(err)));
                  setOpen(false);
                }}
              >
                {tr('恢复按内容量')}
              </button>
            </div>
          )}

          {locked > 0 && (
            <div className="timing-pop__meta-row">
              <span>{tr('{0} 页已手调时长', locked)}</span>
              <button type="button" className="timing-pop__inline-btn" onClick={() => apply(true)}>
                {tr('全部重新分配')}
              </button>
            </div>
          )}

          <p className="timing-pop__foot-hint">
            {tr('放映自动计时')}{kToggle ? <> {tr('· 开关')} <kbd>{kToggle}</kbd></> : null}
          </p>

          <div className="timing-pop__actions">
            {t && (
              <Button
                size="small"
                danger
                type="text"
                style={{ marginRight: 'auto' }}
                onClick={() => {
                  void api.setTiming(0, 0).catch((err) => message.error(err instanceof Error ? err.message : String(err)));
                  setOpen(false);
                }}
              >
                {tr('不计时')}
              </Button>
            )}
            <Button size="small" onClick={() => setOpen(false)}>
              {tr('取消')}
            </Button>
            <Button size="small" type="primary" disabled={!talk} onClick={() => apply()}>
              {tr('确定')}
            </Button>
          </div>
        </div>
      }
    >
      <Tooltip
        title={
          open
            ? ''
            : t
              ? tr('规划 {0} 分钟{1}{2}{3}', minutes(t.talkSec), t.qaSec ? (' ' + tr('+ 答辩 {0} 分钟', minutes(t.qaSec))) : '', writtenCount > 0 ? (' ' + tr('· 口播约 {0}', clock(scriptSec))) : '', stale ? (' ' + tr('· {0} 页口播稿和时长对不上', stale)) : '')
              : tr('设定讲多久，口播稿按每页的时间写，放映时浮窗提示快慢')
        }
      >
        <button type="button" className={`topbar-chip ${t ? 'is-on' : ''} ${stale ? 'has-stale' : ''} ${scriptOver ? 'is-over' : ''}`} aria-label={tr('时长')}>
          <RiTimerLine size={15} />
          {t ? (
            <>
              {writtenCount > 0 && <span className="topbar-chip__script"><FlowClock seconds={scriptSec} /> /</span>}
              <span>{minutes(t.talkSec)}m</span>
            </>
          ) : (
            tr('设时长')
          )}
        </button>
      </Tooltip>
    </Popover>
  );
}

const minutes = (sec: number) => String(Math.round((sec / 60) * 10) / 10);

// When a run was: 今天 16:32, 11月6日 16:32.
export function dayLabel(at: number): string {
  const d = new Date(at);
  const time = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === new Date().toDateString() ? tr('今天 {0}', time) : tr('{0}月{1}日 {2}', d.getMonth() + 1, d.getDate(), time);
}

// ── One slide's time (bar above the slide) ───────────────────

const NUDGE_SEC = 15;

export function BudgetControl({
  deckId,
  slide,
  plan,
  scripts,
  learned,
}: {
  deckId: string;
  slide: DeckSlide;
  plan: SlidePlan | undefined;
  scripts: ScriptOps;
  learned?: boolean;
}) {
  const { message } = App.useApp();
  const [pendingSec, setPendingSec] = useState<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const pendingTargetRef = useRef<{ deckId: string; index: number; sec: number } | null>(null);

  // Flush any pending debounced budget step when switching slides/decks or unmounting.
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const pending = pendingTargetRef.current;
      if (pending) {
        pendingTargetRef.current = null;
        void api.setBudget(pending.index, pending.sec, pending.deckId).catch(() => {});
      }
    };
  }, [deckId, slide.index]);

  // Reconcile optimistic value once backend echoes back or when switching slides/decks.
  useEffect(() => {
    if (timerRef.current === null) {
      setPendingSec(null);
    }
  }, [deckId, slide.index, plan?.budgetSec]);

  if (slide.hidden) return <em className="budget budget--off">{tr('隐藏页不计时')}</em>;
  if (!plan) return null;

  const displaySec = pendingSec ?? plan.budgetSec;
  const nudge = (delta: number) => {
    const next = Math.max(STEP_SEC, displaySec + delta);
    setPendingSec(next);
    pendingTargetRef.current = { deckId, index: slide.index, sec: next };
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      const target = pendingTargetRef.current;
      pendingTargetRef.current = null;
      if (!target) return;
      void api
        .setBudget(target.index, target.sec, target.deckId)
        .catch((err) => {
          setPendingSec(null);
          message.error(err instanceof Error ? err.message : String(err));
        });
    }, 140);
  };

  const resetAuto = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    pendingTargetRef.current = null;
    setPendingSec(null);
    void api
      .setBudget(slide.index, null, deckId)
      .catch((err) => message.error(err instanceof Error ? err.message : String(err)));
  };

  const stale = slide.status !== 'generating' && scriptStale(slide, plan, scripts.rate);
  const was = slide.cards?.verbatim.forSec;
  return (
    <>
    <span className={`budget ${plan.locked || pendingSec !== null ? 'is-locked' : ''}`}>
      <RiTimerLine size={14} />
      <button type="button" aria-label={tr('少 {0} 秒', NUDGE_SEC)} title={tr('少 {0} 秒', NUDGE_SEC)} disabled={displaySec <= STEP_SEC} onClick={() => nudge(-NUDGE_SEC)}>
        −
      </button>
      <Tooltip title={plan.locked ? tr('这一页是手调的，其他页跟着让出时间') : learned ? tr('按排练的节奏分配；点 − + 手调') : tr('按内容量自动分配；点 − + 手调')}>
        <span className="budget__value">{clock(displaySec)}</span>
      </Tooltip>
      <button type="button" aria-label={tr('多 {0} 秒', NUDGE_SEC)} title={tr('多 {0} 秒', NUDGE_SEC)} onClick={() => nudge(NUDGE_SEC)}>
        +
      </button>
      {plan.locked && (
        <Tooltip title={tr('交回自动分配')}>
          <button type="button" className="budget__auto" onClick={resetAuto}>
            {tr('手调')}
          </button>
        </Tooltip>
      )}
    </span>
    {stale && (
      <Tooltip title={tr('按 {0}、约 {1} 字重写这一页的口播稿；指导卡不变', clock(plan.budgetSec), displaySpeechUnits(scriptTarget(plan.budgetSec, scripts.rate)))}>
        <button type="button" className="budget__stale" disabled={scripts.busy} onClick={() => scripts.rewrite([slide.index])}>
          {was ? tr('口播稿按 {0} 写的', clock(was)) : tr('口播稿没按时长写')} {tr('· 重写')}
        </button>
      </Tooltip>
    )}
    </>
  );
}
