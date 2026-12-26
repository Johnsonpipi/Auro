import { RiDeleteBinLine, RiHistoryLine } from '@remixicon/react';
import { App, Button, Modal, Popconfirm, Tooltip } from 'antd';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { deckTitle } from '../../electron/deck-match';
import { clock, spoken } from '../../electron/pace';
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
  if (!review.complete) return { text: review.reached ? `没讲完，讲到 P${review.reached}（共 ${slideCount} 页）` : '没讲完', tone: 'part' };
  if (review.overSec > ON_TIME_SEC) return { text: `超了 ${spoken(review.overSec)}`, tone: 'over' };
  if (review.overSec < -ON_TIME_SEC) return { text: `提前 ${spoken(-review.overSec)}讲完`, tone: 'ok' };
  return { text: '正好按时讲完', tone: 'ok' };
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
              这次讲了 {clock(run.talkElapsedSec)}（计划 {clock(run.talkSec)}），{verdict(run, reviewOf(run), deck.slides.length).text}
              <Button
                type="link"
                size="small"
                onClick={() => {
                  message.destroy(key);
                  setOpen(true);
                }}
              >
                看每页用时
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
      <Tooltip title={last ? `排练复盘 · 最近一次 ${dayLabel(last.startedAt)}，讲了 ${clock(last.talkElapsedSec)}` : '排练复盘：每次计时讲完后，看每页实际用了多久'}>
        <button type="button" className={`topbar-chip ${runs.length ? 'is-on' : ''}`} onClick={() => setOpen(true)} aria-label="排练复盘">
          <RiHistoryLine size={16} />
          <span className="topbar-chip__label">排练{runs.length ? ` ${runs.length}` : ''}</span>
        </button>
      </Tooltip>

      <Modal open={open} title={`「${deckTitle(deck.name)}」排练复盘`} onCancel={() => setOpen(false)} width={820} footer={null} destroyOnHidden>
        {run ? (
          <div className="rehearsal">
            <ul className="rehearsal__runs" aria-label="排练记录">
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
              ? `还没有排练记录。进入放映就开始计时${kToggle ? `（在编辑模式下排练按 ${kToggle}）` : ''}，讲满 30 秒的每一次都会记下来；讲完回到这里，看每页实际用了多久、哪页超了。`
              : '这份演示文稿还没有设时长。先点「设时长」，之后每次放映都会计时并记下每页用了多久。'}
          </p>
        )}
      </Modal>
    </>
  );
}

const RunItem = memo(function RunItem({ run, slideCount, active, onPick, onDelete }: { run: RehearsalRecord; slideCount: number; active: boolean; onPick(): void; onDelete(): void }) {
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
      <Popconfirm title="删除这次排练记录？" description="会移到废纸篓。" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={onDelete}>
        <button type="button" className="icon-button icon-button--small rehearsal__run-delete" aria-label={`删除 ${dayLabel(run.startedAt)} 的排练记录`}>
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
  const slideTitles = useMemo(() => new Map(deck.slides.map((s) => [s.index, s.title || '（无标题）'])), [deck.slides]);
  const v = verdict(run, review, deck.slides.length);
  const timing = deck.timing;
  const applied = timing?.learned?.at === run.startedAt;
  const stale = useMemo(() => (timing ? staleScripts(deck, scripts.rate).length : 0), [timing, deck, scripts.rate]);
  const scale = Math.max(1, ...review.rows.map((r) => Math.max(r.plannedSec, r.actualSec)));
  const counts = [review.over ? `${review.over} 页超时` : '', review.under ? `${review.under} 页讲得快` : '', review.skipped ? `${review.skipped} 页翻过没讲` : ''].filter(Boolean);
  const title = (index: number) => slideTitles.get(index) ?? '（无标题）';

  return (
    <section className="rehearsal__detail">
      <header className="rehearsal__head">
        <div className="rehearsal__total">
          <strong className={`is-${v.tone}`}><FlowMetricText text={v.text} /></strong>
          <span>
            讲了 <FlowClock seconds={run.talkElapsedSec} />，计划 <FlowClock seconds={run.talkSec} />
            {run.qaElapsedSec > 0 && <> · 答辩 <FlowClock seconds={run.qaElapsedSec} /></>}
            {counts.length > 0 && ` · ${counts.join('，')}`}
          </span>
        </div>
        {timing &&
          (applied ? (
            <Button onClick={() => void api.applyRehearsal(null).catch((err) => message.error(err instanceof Error ? err.message : String(err)))}>改回按内容量分配</Button>
          ) : (
            <Tooltip title={review.complete ? '超时的页多给时间，讲得快的页少给，总时长不变；手调过的页不动' : '这次没讲到最后一页，后面的页没有用时可以参考'}>
              <Button type="primary" disabled={!review.complete} onClick={() => void api.applyRehearsal(run.id).catch((err) => message.error(err instanceof Error ? err.message : String(err)))}>
                按这次的节奏分配每页时间
              </Button>
            </Tooltip>
          ))}
      </header>

      <div className="rehearsal__notes">
        {applied && (
          <p>
            现在每页的时间就是按这次排练分的。
            {stale > 0 && (
              <>
                有 {stale} 页口播稿和新的时间对不上
                <Button type="link" size="small" disabled={scripts.busy} onClick={() => scripts.rewrite()}>
                  重写这 {stale} 页
                </Button>
              </>
            )}
          </p>
        )}
        {review.complete && review.overSec > ON_TIME_SEC && (
          <p className="is-warn">重新分配只调整各页之间的比例，总时长不变。整体超出的 {spoken(review.overSec)}，要靠少讲内容、放慢语速设置后重写口播稿，或者把时长调长。</p>
        )}
        {rate && rate.nearest !== scripts.rate && (
          <p>
            照这次的节奏，你每分钟讲完约 {rate.charsPerMin} 字的口播稿，而口播稿是按 {scripts.rate} 字/分钟写的。
            <Tooltip title="改完后，和时长对不上的口播稿会标出来，可以一起重写">
              <Button type="link" size="small" onClick={() => void api.updateSettings({ pace: { speechRate: rate.nearest } }).catch((err) => message.error(err instanceof Error ? err.message : String(err)))}>
                把语速改成 {rate.nearest}
              </Button>
            </Tooltip>
          </p>
        )}
        {often.length > 0 && (
          <p>
            常超时的页：
            {often
              .slice(0, 3)
              .map((h) => `P${h.index}（最近 ${h.of} 次里 ${h.times} 次，平均超 ${spoken(h.avgOverSec)}）`)
              .join('、')}
          </p>
        )}
      </div>

      <ol className="rehearsal__rows" aria-label="每页用时">
        {review.rows.map((row) => (
          <li key={row.index}>
            <button type="button" className={`rehearsal__row is-${row.tone}`} onClick={() => onSelect(row.index)} title="去这一页">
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
        <i className="rehearsal__bar-plan" /> 竖线是这一页计划的时间，横条是实际用时。点一行去那一页。
      </p>
    </section>
  );
}

function diffLabel(row: ReviewRow): string {
  if (row.tone === 'unreached') return '没讲到';
  if (row.tone === 'skipped') return '翻过';
  if (row.plannedSec <= 0 || Math.abs(row.diffSec) < 5) return '';
  return `${row.diffSec > 0 ? '+' : '−'}${clock(row.diffSec)}`;
}
