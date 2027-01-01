import { tr } from '../../electron/i18n';
import { Checkbox, Modal } from 'antd';
import { useEffect, useState } from 'react';
import { isPdfPath } from '../../electron/deck-match';
import { slidesToRedo } from '../../electron/deck-sync';
import { pageRuns } from '../../electron/pace';
import type { Deck, DeckDrift } from '../../electron/types';

const ALL = 99; // name every run of pages: this is the one place to read exactly what will happen

// Before bringing the cards up to an edited presentation: what will be written again, what only follows its slide to
// a new number, and what goes. Nothing happens until it is confirmed.
export function SyncDialog({ deck, drift, open, onClose, onStart }: { deck: Deck; drift: DeckDrift | null; open: boolean; onClose(): void; onStart(pictures: boolean): void }) {
  const [pictures, setPictures] = useState(true);
  useEffect(() => {
    if (open) setPictures(true);
  }, [open]);
  if (!drift) return null;

  const redo = slidesToRedo(drift, pictures);
  const seams = drift.seams.filter((i) => !redo.includes(i));
  const removed = drift.removed.map((i) => {
    const title = deck.slides.find((s) => s.index === i)?.title.trim();
    return `P${i}${title ? tr('「{0}」', title) : ''}`;
  });
  const start = () => {
    onStart(pictures);
    onClose();
  };

  return (
    <Modal open={open} title={tr('同步演示文稿的改动')} okText={redo.length ? tr('同步，重新生成 {0} 页', redo.length) : tr('同步')} cancelText={tr('取消')} onOk={start} onCancel={onClose} width={480} destroyOnHidden>
      <div className="sync">
        <p className="hint">{tr('只重写有变化的页。其余页的提词卡、每页时间和排练记录都留着，页码变了也跟着走。')}</p>
        <dl className="sync__list">
          {drift.changed.length > 0 && <Row term={tr('改了内容')} pages={drift.changed} note={tr('重新生成')} />}
          {drift.added.length > 0 && <Row term={tr('新增')} pages={drift.added} note={tr('生成提词卡，并分到时间')} />}
          {drift.pictures.length > 0 && (
            <Row term={tr('换了图')} pages={drift.pictures}>
              <Checkbox checked={pictures} onChange={(e) => setPictures(e.target.checked)}>
                {tr('也重新生成')}
              </Checkbox>
            </Row>
          )}
          {removed.length > 0 && (
            <div className="sync__row">
              <dt>{tr('删掉了')}</dt>
              <dd>
                {tr('原来的 {0}', removed.join(tr('、')))}
                <span className="sync__note">{tr('提词卡一起删掉，它的时间分给其他页')}</span>
              </dd>
            </div>
          )}
          {drift.moved > 0 && (
            <div className="sync__row">
              <dt>{tr('换了页码')}</dt>
              <dd>
                {tr('{0} 页', drift.moved)}<span className="sync__note">{tr('内容没变，提词卡不重写')}</span>
              </dd>
            </div>
          )}
          {drift.hidden.length > 0 && <Row term={tr('隐藏有变')} pages={drift.hidden} note={tr('隐藏的页不占时间')} />}
          {drift.byHand.length > 0 && <Row term={tr('手改过的')} pages={drift.byHand} note={tr('内容变了，但提词卡是你改过的，不动；需要的话之后单独重新生成')} />}
        </dl>
        {seams.length > 0 && <p className="hint">{tr('{0} 后面接的页变了，提词卡里引出下一页的那句可能要看一眼。', pageRuns(seams, ALL))}</p>}
        {!isPdfPath(deck.sourcePath) && <p className="hint">{tr('会让 PowerPoint 重新导出一次画面，这期间它可能卡住几十秒。')}</p>}
      </div>
    </Modal>
  );
}

function Row({ term, pages, note, children }: { term: string; pages: number[]; note?: string; children?: React.ReactNode }) {
  return (
    <div className="sync__row">
      <dt>{term}</dt>
      <dd>
        {pageRuns(pages, ALL)}
        {note && <span className="sync__note">{note}</span>}
        {children && <span className="sync__note">{children}</span>}
      </dd>
    </div>
  );
}
