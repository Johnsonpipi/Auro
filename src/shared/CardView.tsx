import { tr } from '../../electron/i18n';
import { useUiLocale } from './useUiLocale';
import { Fragment, memo, useMemo } from 'react';
import { normalizeScriptText, splitScriptBeats } from '../../electron/pace';
import { getPlaybookGuidanceLabels } from '../../electron/studio-playbooks/policies';
import type {
  CardMode,
  DeckDeliveryMode,
  DeckPlaybookId,
  ScriptLayout,
  SlideCards,
} from '../../electron/types';
import { RiCheckLine, RiCornerDownRightLine, RiEditLine } from './icons';
import './cards.css';

export const MODE_LABELS: Record<CardMode, string> = {
  get guidance() { return tr('指导卡'); },
  get verbatim() { return tr('口播稿'); },
};

export const MODES: CardMode[] = ['guidance', 'verbatim'];

// Match **stress** or a pause slash (ignore `/` embedded in ASCII words/numbers like `24/7`, `A/B`, `http://`).
export const BEAT_TOKEN_RE = /(\*\*[^*\n]+\*\*|(?<![A-Za-z0-9:/])\/(?![A-Za-z0-9/]))/;

export type EditTarget =
  | { kind: 'beat'; index: number }
  | { kind: 'headline' }
  | { kind: 'flow'; index: number }
  | { kind: 'facts'; index?: number }
  | { kind: 'transition' };

interface CardViewProps {
  cards: SlideCards;
  mode: CardMode;
  playbookId?: DeckPlaybookId;
  deliveryMode?: DeckDeliveryMode;
  theme?: 'dark' | 'light';
  covered?: number[];
  layout?: ScriptLayout;
  focusBeat?: number | null;
  onSelectBeat?: (index: number | null) => void;
  onRequestEdit?: (target: EditTarget) => void;
}

// Dark by default (the floating window); `theme="light"` for the prep window's pages.
// `covered`: flow points (1-based) ticked off. `focusBeat`: 0-based active breath line in verbatim mode.
export const CardView = memo(function CardView({
  cards,
  mode,
  playbookId,
  deliveryMode,
  theme = 'dark',
  covered,
  layout = 'beats',
  focusBeat = null,
  onSelectBeat,
  onRequestEdit,
}: CardViewProps) {
  useUiLocale();
  return (
    <div className={`card card--${theme} ${onRequestEdit ? 'is-editable' : ''}`}>
      {mode === 'verbatim' ? (
        <Script text={cards.verbatim.script} layout={layout} focusBeat={focusBeat} zeroPad={theme === 'dark'} onSelectBeat={onSelectBeat} onRequestEdit={onRequestEdit} />
      ) : (
        <Guidance
          card={cards.guidance}
          playbookId={playbookId}
          deliveryMode={deliveryMode}
          covered={covered}
          zeroPad={theme === 'dark'}
          onRequestEdit={onRequestEdit}
        />
      )}
    </div>
  );
});

function formatStepIndex(i: number, zeroPad: boolean): string {
  const n = String(i + 1);
  return zeroPad ? n.padStart(2, '0') : n;
}

function Guidance({
  card,
  playbookId,
  deliveryMode,
  covered = [],
  zeroPad = false,
  onRequestEdit,
}: {
  card: SlideCards['guidance'];
  playbookId?: DeckPlaybookId;
  deliveryMode?: DeckDeliveryMode;
  covered?: number[];
  zeroPad?: boolean;
  onRequestEdit?: (target: EditTarget) => void;
}) {
  const labels = getPlaybookGuidanceLabels(playbookId, deliveryMode);
  const hasSub = card.keyFacts.length > 0 || Boolean(card.transition);
  return (
    <>
      <div
        className="card__headline"
        onDoubleClick={onRequestEdit ? () => onRequestEdit({ kind: 'headline' }) : undefined}
        title={onRequestEdit ? tr('双击修改{0}', labels.headlineLabel) : undefined}
      >
        {card.headline}
      </div>
      {card.flow.length > 0 && (
        <ol className="card__flow">
          {card.flow.map((step, i) => {
            const done = covered.includes(i + 1);
            return (
              <li
                key={i}
                className={done ? 'is-done' : undefined}
                onDoubleClick={onRequestEdit ? () => onRequestEdit({ kind: 'flow', index: i }) : undefined}
                title={onRequestEdit ? tr('双击修改{0}', labels.flowLabel) : undefined}
              >
                <i>{done && !zeroPad ? <RiCheckLine size="1em" /> : formatStepIndex(i, zeroPad)}</i>
                {step}
              </li>
            );
          })}
        </ol>
      )}
      {hasSub && (
        <div className="card__sub">
          {card.keyFacts.length > 0 && (
            <div className="card__facts">
              {labels.keyFactsHudBadge && (
                <em className="card__facts-tag">{labels.keyFactsHudBadge}</em>
              )}
              {card.keyFacts.map((fact, i) => (
                <span
                  key={i}
                  className={/\d/.test(fact) ? 'has-num' : undefined}
                  onDoubleClick={onRequestEdit ? () => onRequestEdit({ kind: 'facts', index: i }) : undefined}
                  title={onRequestEdit ? tr('双击修改{0}', labels.keyFactsLabel) : undefined}
                >
                  {fact}
                </span>
              ))}
            </div>
          )}
          {card.transition && (
            <div
              className="card__transition"
              onDoubleClick={onRequestEdit ? () => onRequestEdit({ kind: 'transition' }) : undefined}
              title={onRequestEdit ? tr('双击修改{0}', labels.transitionLabel) : undefined}
            >
              <RiCornerDownRightLine size="1em" />
              <span>{card.transition}</span>
            </div>
          )}
        </div>
      )}
    </>
  );
}

// **重读** becomes bold, "/" becomes a short pause bar.
// In 'beats' layout, renders stepped breath rows with numbered visual anchors and optional line-by-line focus.
function Script({
  text,
  layout,
  focusBeat,
  zeroPad = false,
  onSelectBeat,
  onRequestEdit,
}: {
  text: string;
  layout: ScriptLayout;
  focusBeat: number | null;
  zeroPad?: boolean;
  onSelectBeat?: (index: number | null) => void;
  onRequestEdit?: (target: EditTarget) => void;
}) {
  const cleanText = useMemo(() => normalizeScriptText(text), [text]);
  const beats = useMemo(() => (layout === 'paragraph' ? [] : splitScriptBeats(cleanText)), [layout, cleanText]);
  const isSingle = layout === 'paragraph' || beats.length <= 1;
  const paragraphTokens = useMemo(() => (isSingle ? parseInline(cleanText) : null), [isSingle, cleanText]);
  const beatTokens = useMemo(() => (isSingle ? [] : beats.map(parseInline)), [isSingle, beats]);

  if (isSingle) {
    return (
      <p
        className="card__script"
        onDoubleClick={onRequestEdit ? () => onRequestEdit({ kind: 'beat', index: 0 }) : undefined}
        title={onRequestEdit ? tr('双击直接编辑') : undefined}
      >
        {renderTokens(paragraphTokens ?? [])}
      </p>
    );
  }
  const focused = focusBeat !== null && focusBeat >= 0 && focusBeat < beats.length ? focusBeat : null;
  return (
    <ol className={`card__beats ${focused !== null ? 'has-focus' : ''}`}>
      {beatTokens.map((tokens, i) => {
        const isFocus = focused === i;
        const isDone = focused !== null && i < focused;
        const isUpcoming = focused !== null && i > focused;
        const select = onSelectBeat ? () => onSelectBeat(isFocus ? null : i) : undefined;
        const cls = [
          'card__beat',
          isFocus && 'is-focus',
          isDone && 'is-done',
          isUpcoming && 'is-upcoming',
          select && 'is-clickable',
        ]
          .filter(Boolean)
          .join(' ');
        const tip = onRequestEdit
          ? tr('{0}双击直接修改', select ? (isFocus ? tr('单击取消聚焦') : tr('单击聚焦这一段')) + ' · ' : '')
          : select
            ? isFocus
              ? tr('点击取消聚焦')
              : tr('点击聚焦这一段')
            : undefined;
        const handleDoubleClick = onRequestEdit
          ? (e: React.MouseEvent) => {
              e.stopPropagation();
              onRequestEdit({ kind: 'beat', index: i });
            }
          : undefined;
        return (
          <li key={i} className={cls}>
            {select ? (
              <button
                type="button"
                className="card__beat-body"
                aria-pressed={isFocus}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={select}
                onDoubleClick={handleDoubleClick}
                title={tip}
              >
                <i className="card__beat-no" aria-hidden="true">
                  {isDone && !zeroPad ? <RiCheckLine size="1em" /> : formatStepIndex(i, zeroPad)}
                </i>
                <span className="card__beat-text">{renderTokens(tokens)}</span>
              </button>
            ) : (
              <div className="card__beat-body" onDoubleClick={handleDoubleClick} title={tip}>
                <i className="card__beat-no" aria-hidden="true">
                  {isDone && !zeroPad ? <RiCheckLine size="1em" /> : formatStepIndex(i, zeroPad)}
                </i>
                <span className="card__beat-text">{renderTokens(tokens)}</span>
              </div>
            )}
            {onRequestEdit && (
              <button
                type="button"
                className="card__beat-edit"
                aria-label={tr('修改第 {0} 段', i + 1)}
                title={tr('修改这一段（双击也可）')}
                onClick={(e) => {
                  e.stopPropagation();
                  onRequestEdit({ kind: 'beat', index: i });
                }}
              >
                <RiEditLine size={13} />
              </button>
            )}
          </li>
        );
      })}
    </ol>
  );
}

type InlineToken = { kind: 'pause' } | { kind: 'strong'; text: string } | { kind: 'text'; text: string };

function parseInline(text: string): InlineToken[] {
  const pieces = text.split(BEAT_TOKEN_RE).filter(Boolean);
  const tokens: InlineToken[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    if (piece === '/') {
      tokens.push({ kind: 'pause' });
    } else if (piece.startsWith('**') && piece.endsWith('**') && piece.length > 4) {
      tokens.push({ kind: 'strong', text: piece.slice(2, -2) });
    } else {
      let out = piece;
      if (i === 0 || pieces[i - 1] === '/') out = out.replace(/^[ \t]+/, '');
      if (i === pieces.length - 1 || pieces[i + 1] === '/') out = out.replace(/[ \t]+$/, '');
      if (out) tokens.push({ kind: 'text', text: out });
    }
  }
  return tokens;
}

function renderTokens(tokens: InlineToken[]) {
  return tokens.map((token, i) =>
    token.kind === 'pause' ? (
      <span key={i} className="card__pause" aria-label={tr('停顿')} />
    ) : token.kind === 'strong' ? (
      <strong key={i}>{token.text}</strong>
    ) : (
      <Fragment key={i}>{token.text}</Fragment>
    ),
  );
}
