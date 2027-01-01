import { tr, uiLocale } from '../../electron/i18n';
import { RiAddLine, RiDeleteBinLine, RiFileTextLine } from '@remixicon/react';
import { App, Button, Input, Modal, Popconfirm, Select } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { BriefFile, Deck, DeckBrief, WikiSummary } from '../../electron/types';
import { deckTitle } from '../../electron/deck-match';
import { upsertBriefFile } from '../../electron/brief-files';
import { api } from '../api';

export function hasBrief(brief?: DeckBrief): boolean {
  if (!brief) return false;
  return Boolean(brief.background.trim() || brief.notes.trim() || brief.files.length > 0);
}

export function briefSummaryText(brief?: DeckBrief): string {
  if (!hasBrief(brief) || !brief) return tr('汇报资料');
  const parts: string[] = [];
  if (brief.background.trim() || brief.notes.trim()) parts.push(tr('背景'));
  if (brief.files.length > 0) parts.push(tr('{0} 份文档', brief.files.length));
  return tr('已备{0}', parts.join(' + '));
}

// The window for a deck's Q&A background and documents.
export function BriefDialog({
  deck,
  wikis = [],
  open,
  onClose,
}: {
  deck: Deck;
  wikis?: WikiSummary[];
  open: boolean;
  onClose(): void;
}) {
  const { message } = App.useApp();
  const [wikiId, setWikiId] = useState<string | null>(null);
  const [background, setBackground] = useState('');
  const [notes, setNotes] = useState('');
  const [files, setFiles] = useState<BriefFile[]>([]);
  const [importing, setImporting] = useState(false);
  const [saving, setSaving] = useState(false);

  const active = hasBrief(deck.brief);
  const prevOpenRef = useRef(false);
  const prevDeckIdRef = useRef<string | null>(null);

  // Only hydrate the form when opening the modal or switching to a different deck.
  // Avoid depending on `deck.brief` object identity: `prep:state` IPC pushes (e.g. on window focus
  // after closing the native file picker) clone `deck.brief` and would otherwise wipe unsaved edits.
  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    const deckChangedWhileOpen = open && prevDeckIdRef.current !== deck.id;
    prevOpenRef.current = open;
    if (open) prevDeckIdRef.current = deck.id;
    if (!justOpened && !deckChangedWhileOpen) return;
    setWikiId(deck.wikiId ?? null);
    setBackground(deck.brief?.background ?? '');
    setNotes(deck.brief?.notes ?? '');
    setFiles(deck.brief?.files ?? []);
  }, [open, deck.id]);

  const addFiles = async () => {
    setImporting(true);
    try {
      const added = await api.chooseBriefFiles();
      if (added.length > 0) {
        setFiles((prev) => {
          const next = [...prev];
          for (const file of added) upsertBriefFile(next, file);
          return next;
        });
        message.success(tr('已导入 {0} 份资料', added.length));
      }
    } catch (err) {
      message.error(cleanError(err));
    } finally {
      setImporting(false);
    }
  };

  const removeFile = (name: string) => {
    setFiles((prev) => prev.filter((f) => f.name !== name));
  };

  const save = async () => {
    setSaving(true);
    try {
      const next: DeckBrief = {
        background: background.trim(),
        notes: notes.trim(),
        files,
      };
      if ((deck.wikiId ?? null) !== (wikiId ?? null)) {
        await api.setDeckWiki(wikiId);
      }
      await api.setBrief(next);
      onClose();
      if (hasBrief(next) || wikiId) message.success(tr('汇报资料与所属项目已保存'));
      else if (active) message.success(tr('已清空汇报资料'));
    } catch (err) {
      message.error(cleanError(err));
    } finally {
      setSaving(false);
    }
  };

  const clearAll = async () => {
    setSaving(true);
    try {
      await api.setBrief({ background: '', notes: '', files: [] });
      onClose();
      message.success(tr('已清空答辩资料'));
    } catch (err) {
      message.error(cleanError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Modal
        open={open}
        title={tr('「{0}」答辩背景与项目资料', deckTitle(deck.name))}
        onCancel={() => onClose()}
        width={560}
        destroyOnHidden
        maskClosable={false}
        footer={
          <div className="regen-pop__actions">
            {active && (
              <Popconfirm title={tr('清空这份演示文稿的答辩资料？')} description={tr('背景、说明和导入的文档都会删除，文档要重新导入。')} okText={tr('清空')} cancelText={tr('取消')} okButtonProps={{ danger: true }} onConfirm={clearAll}>
                <Button size="small" danger type="text" className="brief-modal__clear" disabled={saving}>
                  {tr('清空资料')}
                </Button>
              </Popconfirm>
            )}
            <Button onClick={() => onClose()} disabled={saving}>
              {tr('取消')}
            </Button>
            <Button type="primary" onClick={save} loading={saving}>
              {tr('保存')}
            </Button>
          </div>
        }
      >
        <div className="brief-modal">
          <p className="hint">
            {tr('生成每页指导卡、口播稿与翻页过渡时，AI 会结合所属项目资料与本场背景，确保')}{uiLocale() === 'en' && ' '}<strong>{tr('术语口径、核心数据与受众语气')}</strong>{uiLocale() === 'en' && ' '}{tr('全程一致。')}
          </p>

          {wikis.length > 0 && (
            <div className="field">
              <span className="field__label">
                {tr('所属项目（跨方案共享资料、口径与答辩真题）')}
                <span className="field__hint">{tr('与下方本场专属说明叠加生效')}</span>
              </span>
              <Select
                allowClear
                value={wikiId ?? undefined}
                placeholder={tr('未归类（点击选择所属项目）')}
                onChange={(val) => setWikiId(val ?? null)}
                options={wikis
                  .filter((w) => !w.archived || w.id === wikiId)
                  .map((w) => ({
                    value: w.id,
                    label: tr('{0}{1}（{2} 份资料 · {3} 条真题）', w.name, w.archived ? tr('（已归档）') : '', w.rawCount, w.qaCount),
                  }))}
              />
            </div>
          )}

          <label className="field">
            <span className="field__label">
              {tr('汇报背景与我方立场')}
              <span className="field__hint">{tr('听众身份、关注重点、哪些底线不能口头承诺')}</span>
            </span>
            <Input.TextArea
              value={background}
              onChange={(e) => setBackground(e.target.value)}
              placeholder={tr('例如：向学校介绍阅读计划。重点讲清楚开放时间、借阅流程和志愿者安排。经费和场地安排以最终通知为准。')}
              autoSize={{ minRows: 2, maxRows: 4 }}
            />
          </label>

          <label className="field">
            <span className="field__label">
              {tr('补充说明与核心数据')}
              <span className="field__hint">{tr('PPT 里没展开的细节、测算口径、FAQ、竞品对比')}</span>
            </span>
            <Input.TextArea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={tr('可以直接粘贴项目背景、技术指标、测试数据或常见问答…')}
              autoSize={{ minRows: 4, maxRows: 8 }}
            />
          </label>

          <div className="field">
            <div className="brief-files__head">
              <span className="field__label">
                {tr('项目资料文档')}
                <span className="field__hint">{tr('支持 Word (.docx/.doc)、PDF、Markdown、TXT、PPTX')}</span>
              </span>
              <Button size="small" icon={<RiAddLine size={14} />} onClick={addFiles} loading={importing}>
                {tr('导入文档')}
              </Button>
            </div>
            {files.length > 0 ? (
              <ul className="brief-files__list">
                {files.map((f) => (
                  <li key={f.name} className="brief-files__item">
                    <RiFileTextLine size={15} className="brief-files__icon" />
                    <span className="brief-files__name" title={f.name}>
                      {f.name}
                    </span>
                    <span className="brief-files__meta">
                      {tr('约 {0} 字', f.chars.toLocaleString())}{f.text.length < f.chars && tr('，只读入了前 {0} 字，重新添加可读全文', f.text.length.toLocaleString())}
                    </span>
                    <button type="button" className="icon-button icon-button--small" aria-label={tr('移除 {0}', f.name)} onClick={() => removeFile(f.name)}>
                      <RiDeleteBinLine size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="brief-files__empty">{tr('还没有导入文档。可以导入立项方案、PRD、FAQ 或技术白皮书。')}</p>
            )}
          </div>
        </div>
      </Modal>
    </>
  );
}

function cleanError(err: unknown) {
  return String(err instanceof Error ? err.message : err).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');
}
