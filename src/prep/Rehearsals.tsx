import { tr, uiLocale } from '../../electron/i18n';
import { useUiLocale } from '../shared/useUiLocale';
import { RiDeleteBinLine, RiHistoryLine } from '@remixicon/react';
import { App, Button, Modal, Popconfirm, Tooltip } from 'antd';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { deckTitle } from '../../electron/deck-match';
import { clock, displaySpeechUnits, spoken } from '../../electron/pace';
import { habits, measuredRate, reviewOf, type Review, type ReviewRow } from '../../electron/rehearsal';
import { formatShortcutHint } from '../../electron/shortcuts';
import type { Deck, RehearsalRecord, ShortcutBindings } from '../../electron/types';
import { api } from '../api';
import { formatShortcutLabel } from '../shared/platform';
import { FlowClock, FlowMetricText } from './shared/FlowNumber';
import { dayLabel, type ScriptOps, staleScripts } from './Timing';

// Looking back at the timed runs of a deck: how long each slide really took against its time, which slides keep
// running long, and one press to split the time the way a run went.

// Under this the whole talk is as good as on time.
const ON_TIME_SEC = 15;

function verdict(run: RehearsalRecord, review: Review, slideCount: number): { text: string; tone: 'over' | 'ok' | 'part' } {
  if (!review.complete) return { text: review.reached ? tr('没讲完，讲到 P{0}（共 {1} 页）', review.reached, slideCount) : tr('没讲完'), tone: 'part' };
  if (review.overSec > ON_TIME_SEC) return { text: tr('超了 {0}', spoken(review.overSec)), tone: 'over' };
  if (review.overSec < -ON_TIME_SEC) return { text: tr('提前 {0}讲完', spoken(-review.overSec)), tone: 'ok' };
  return { text: tr('正好按时讲完'), tone: 'ok' };
}

export function RehearsalButton({ deck, scripts, shortcuts, onSelect }: { deck: Deck; scripts: ScriptOps; shortcuts?: ShortcutBindings; onSelect(index: number): void }) {
  const kToggle = formatShortcutLabel(formatShortcutHint(shortcuts, 'pace.toggle'));
  const { message } = App.useApp();
  const [runs, setRuns] = useState<RehearsalRecord[]>([]);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reload = useCallback(() => {
    const seq = ++reqSeqRef.current;
    return api
      .listRehearsals(deck.id)
      .then((list) => {
        if (!mountedRef.current || reqSeqRef.current !== seq) return;
        setRuns(list);
      })
      .catch((err) => {
        if (!mountedRef.current || reqSeqRef.current !== seq) return;
        message.error(err instanceof Error ? err.message : String(err));
      });
  }, [deck.id, message]);

  useEffect(() => {
    reqSeqRef.current += 1;
    setRuns([]);
    setPicked(null);
    void reload();
  }, [reload]);
  useEffect(() => {
    if (open) void reload();
  }, [open, reload]);

  // A run just ended: say how it went, with the way in.
  useEffect(() => {
    let cancelled = false;
    const off = api.onRehearsalSaved(async ({ deckId, id }) => {
      if (deckId !== deck.id) return;
      const seq = ++reqSeqRef.current;
      try {
        const list = await api.listRehearsals(deck.id);
        if (cancelled || !mountedRef.current || reqSeqRef.current !== seq) return;
        setRuns(list);
        const run = list.find((r) => r.id === id);
        if (!run) return;
        setPicked(id);
        const key = `rehearsal-${id}`;
        message.open({
          key,
          type: 'info',
          duration: 10,
          content: (
            <span>
              {tr('这次讲了 {0}（计划 {1}），{2}', clock(run.talkElapsedSec), clock(run.talkSec), verdict(run, reviewOf(run), deck.slides.length).text)}
              <Button
                type="link"
                size="small"
                onClick={() => {
                  message.destroy(key);
                  setOpen(true);
                }}
              >
                {tr('看每页用时')}
              </Button>
            </span>
          ),
        });
      } catch (err) {
        if (!cancelled) message.error(err instanceof Error ? err.message : String(err));
      }
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [deck.id, deck.slides.length, message]);

  const run = runs.find((r) => r.id === picked) ?? runs[0] ?? null;
  const last = runs[0];

  return (
    <>
      <Tooltip title={last ? tr('排练复盘 · 最近一次 {0}，讲了 {1}', dayLabel(last.startedAt), clock(last.talkElapsedSec)) : tr('排练复盘：每次计时讲完后，看每页实际用了多久')}>
        <button type="button" className={`topbar-chip ${runs.length ? 'is-on' : ''}`} onClick={() => setOpen(true)} aria-label={tr('排练复盘')}>
          <RiHistoryLine size={16} />
          <span className="topbar-chip__label">{tr('排练')}{runs.length ? ` ${runs.length}` : ''}</span>
        </button>
      </Tooltip>

      <Modal open={open} title={tr('「{0}」排练复盘', deckTitle(deck.name))} onCancel={() => setOpen(false)} width={820} footer={null} destroyOnHidden>
        {run ? (
          <div className="rehearsal">
            <ul className="rehearsal__runs" aria-label={tr('排练记录')}>
              {runs.map((r) => (
                <RunItem
                  key={r.id}
                  run={r}
                  slideCount={deck.slides.length}
                  active={r.id === run.id}
                  onPick={() => setPicked(r.id)}
                  onDelete={async () => {
                    try {
                      await api.deleteRehearsal(deck.id, r.id);
                      if (picked === r.id) setPicked(null);
                      void reload();
                    } catch (err) {
                      message.error(err instanceof Error ? err.message : String(err));
                    }
                  }}
                />
              ))}
            </ul>
            <RunDetail
              deck={deck}
              run={run}
              runs={runs}
              scripts={scripts}
              onSelect={(index) => {
                setOpen(false);
                onSelect(index);
              }}
            />
          </div>
        ) : (
          <p className="rehearsal__empty">
            {deck.timing
              ? tr('还没有排练记录。进入放映就开始计时{0}，讲满 30 秒的每一次都会记下来；讲完回到这里，看每页实际用了多久、哪页超了。', kToggle ? tr('（在编辑模式下排练按 {0}）', kToggle) : '')
              : tr('这份演示文稿还没有设时长。先点「设时长」，之后每次放映都会计时并记下每页用了多久。')}
          </p>
        )}
      </Modal>
    </>
  );
}

const RunItem = memo(function RunItem({ run, slideCount, active, onPick, onDelete }: { run: RehearsalRecord; slideCount: number; active: boolean; onPick(): void; onDelete(): void }) {
  useUiLocale();
  const review = useMemo(() => reviewOf(run), [run]);
  const v = verdict(run, review, slideCount);
  // The bar is the talk against its length; past the length it is full and red.
  const share = run.talkSec > 0 ? Math.min(1, run.talkElapsedSec / run.talkSec) : 0;
  return (
    <li className={`rehearsal__run ${active ? 'is-active' : ''}`}>
      <button type="button" className="rehearsal__run-main" onClick={onPick} aria-current={active ? 'true' : undefined}>
        <strong>{dayLabel(run.startedAt)}</strong>
        <span>
          {clock(run.talkElapsedSec)} / {clock(run.talkSec)}
        </span>
        <span className={`rehearsal__verdict is-${v.tone}`}>{v.text}</span>
        <i className={`rehearsal__meter is-${v.tone}`}>
          <b style={{ width: `${share * 100}%` }} />
        </i>
      </button>
      <Popconfirm title={tr('删除这次排练记录？')} description={tr('会移到废纸篓。')} okText={tr('删除')} cancelText={tr('取消')} okButtonProps={{ danger: true }} onConfirm={onDelete}>
        <button type="button" className="icon-button icon-button--small rehearsal__run-delete" aria-label={tr('删除 {0} 的排练记录', dayLabel(run.startedAt))}>
          <RiDeleteBinLine size={14} />
        </button>
      </Popconfirm>
    </li>
  );
});

function RunDetail({ deck, run, runs, scripts, onSelect }: { deck: Deck; run: RehearsalRecord; runs: RehearsalRecord[]; scripts: ScriptOps; onSelect(index: number): void }) {
  const { message } = App.useApp();
  const review = useMemo(() => reviewOf(run), [run]);
  const often = useMemo(() => habits(runs), [runs]);
  const rate = useMemo(() => measuredRate(run, deck.slides), [run, deck.slides]);
  const slideTitles = useMemo(() => new Map(deck.slides.map((s) => [s.index, s.title || tr('（无标题）')])), [uiLocale(), deck.slides]);
  const v = verdict(run, review, deck.slides.length);
  const timing = deck.timing;
  const applied = timing?.learned?.at === run.startedAt;
  const stale = useMemo(() => (timing ? staleScripts(deck, scripts.rate).length : 0), [timing, deck, scripts.rate]);
  const scale = Math.max(1, ...review.rows.map((r) => Math.max(r.plannedSec, r.actualSec)));
  const counts = [review.over ? tr('{0} 页超时', review.over) : '', review.under ? tr('{0} 页讲得快', review.under) : '', review.skipped ? tr('{0} 页翻过没讲', review.skipped) : ''].filter(Boolean);
  const title = (index: number) => slideTitles.get(index) ?? tr('（无标题）');

  return (
    <section className="rehearsal__detail">
      <header className="rehearsal__head">
        <div className="rehearsal__total">
          <strong className={`is-${v.tone}`}><FlowMetricText text={v.text} /></strong>
          <span>
            {tr('讲了')} <FlowClock seconds={run.talkElapsedSec} />{tr('，计划')} <FlowClock seconds={run.talkSec} />
            {run.qaElapsedSec > 0 && <> {tr('· 答辩')} <FlowClock seconds={run.qaElapsedSec} /></>}
            {counts.length > 0 && ` · ${counts.join(tr('，'))}`}
          </span>
        </div>
        {timing &&
          (applied ? (
            <Button onClick={() => void api.applyRehearsal(null).catch((err) => message.error(err instanceof Error ? err.message : String(err)))}>{tr('改回按内容量分配')}</Button>
          ) : (
            <Tooltip title={review.complete ? tr('超时的页多给时间，讲得快的页少给，总时长不变；手调过的页不动') : tr('这次没讲到最后一页，后面的页没有用时可以参考')}>
              <Button type="primary" disabled={!review.complete} onClick={() => void api.applyRehearsal(run.id).catch((err) => message.error(err instanceof Error ? err.message : String(err)))}>
                {tr('按这次的节奏分配每页时间')}
              </Button>
            </Tooltip>
          ))}
      </header>

      <div className="rehearsal__notes">
        {applied && (
          <p>
            {tr('现在每页的时间就是按这次排练分的。')}
            {stale > 0 && (
              <>
                {uiLocale() === 'en' && ' '}{tr('有 {0} 页口播稿和新的时间对不上', stale)}
                <Button type="link" size="small" disabled={scripts.busy} onClick={() => scripts.rewrite()}>
                  {tr('重写这 {0} 页', stale)}
                </Button>
              </>
            )}
          </p>
        )}
        {review.complete && review.overSec > ON_TIME_SEC && (
          <p className="is-warn">{tr('重新分配只调整各页之间的比例，总时长不变。整体超出的 {0}，要靠少讲内容、放慢语速设置后重写口播稿，或者把时长调长。', spoken(review.overSec))}</p>
        )}
        {rate && rate.nearest !== scripts.rate && (
          <p>
            {tr('照这次的节奏，你每分钟讲完约 {0} 字的口播稿，而口播稿是按 {1} 字/分钟写的。', displaySpeechUnits(rate.charsPerMin), displaySpeechUnits(scripts.rate))}
            <Tooltip title={tr('改完后，和时长对不上的口播稿会标出来，可以一起重写')}>
              <Button type="link" size="small" onClick={() => void api.updateSettings({ pace: { speechRate: rate.nearest } }).catch((err) => message.error(err instanceof Error ? err.message : String(err)))}>
                {tr('把语速改成 {0}', displaySpeechUnits(rate.nearest))}
              </Button>
            </Tooltip>
          </p>
        )}
        {often.length > 0 && (
          <p>
            {tr('常超时的页：')}
            {often
              .slice(0, 3)
              .map((h) => tr('P{0}（最近 {1} 次里 {2} 次，平均超 {3}）', h.index, h.of, h.times, spoken(h.avgOverSec)))
              .join(tr('、'))}
          </p>
        )}
      </div>

      <ol className="rehearsal__rows" aria-label={tr('每页用时')}>
        {review.rows.map((row) => (
          <li key={row.index}>
            <button type="button" className={`rehearsal__row is-${row.tone}`} onClick={() => onSelect(row.index)} title={tr('去这一页')}>
              <b>P{row.index}</b>
              <span className="rehearsal__row-title">{title(row.index)}</span>
              <i className="rehearsal__bar">
                <span className="rehearsal__bar-fill" style={{ width: `${(row.actualSec / scale) * 100}%` }} />
                {row.plannedSec > 0 && <span className="rehearsal__bar-plan" style={{ left: `${(row.plannedSec / scale) * 100}%` }} />}
              </i>
              <span className="rehearsal__row-time">
                {row.tone === 'unreached' ? '—' : clock(row.actualSec)}
                <em> / {clock(row.plannedSec)}</em>
              </span>
              <span className="rehearsal__row-diff">{diffLabel(row)}</span>
            </button>
          </li>
        ))}
      </ol>
      <p className="hint rehearsal__legend">
        <i className="rehearsal__bar-plan" /> {tr('竖线是这一页计划的时间，横条是实际用时。点一行去那一页。')}
      </p>
    </section>
  );
}

function diffLabel(row: ReviewRow): string {
  if (row.tone === 'unreached') return tr('没讲到');
  if (row.tone === 'skipped') return tr('翻过');
  if (row.plannedSec <= 0 || Math.abs(row.diffSec) < 5) return '';
  return `${row.diffSec > 0 ? '+' : '−'}${clock(row.diffSec)}`;
}
