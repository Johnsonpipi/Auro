import { displayLayoutIssue } from '../../../electron/studio-locale';
// The 1920×1080 layout check report, with jump and AI-fix per issue.
import { tr } from '../../../electron/i18n';
import {
  RiCheckLine,
  RiRefreshLine,
} from '@remixicon/react';
import { Alert, Button, Space } from 'antd';
import type { DeckCheckIssue, StudioState } from '../../../electron/types';

export function CheckPopover({
  project,
  busy,
  onRunCheck,
  onJump,
  onFixSlide,
}: {
  project: NonNullable<StudioState['project']>;
  busy: boolean;
  onRunCheck(): void;
  onJump(visibleSlideNum: number): void;
  onFixSlide(visibleSlideNum: number, issue: DeckCheckIssue): void;
}) {
  const report = project.checkReport;
  const allIssues: { kind: 'problem' | 'warning'; item: DeckCheckIssue }[] = [
    ...(report?.problems ?? []).map((item) => ({ kind: 'problem' as const, item })),
    ...(report?.residue ?? []).map((item) => ({ kind: 'problem' as const, item })),
    ...(report?.warnings ?? []).map((item) => ({ kind: 'warning' as const, item })),
  ];

  return (
    <div className="studio-popover studio-popover--wide">
      <div className="studio-popover__head">
        <strong>{tr('1920×1080 真实版面质检')}</strong>
        <Button
          size="small"
          icon={<RiRefreshLine size={13} />}
          loading={busy}
          disabled={busy}
          onClick={onRunCheck}
        >
          {tr('重新质检')}
        </Button>
      </div>

      {!report ? (
        <p className="hint">{tr('点击「重新质检」在隐藏的 1920×1080 浏览器中实测文字溢出、单字孤行与样本文案残留。')}</p>
      ) : allIssues.length === 0 ? (
        <Alert
          type="success"
          showIcon
          icon={<RiCheckLine size={15} />}
          title={tr('全篇版面无溢出、无短标题单字孤行、无样本文案残留！')}
        />
      ) : (
        <div className="studio-check-list">
          {allIssues.map(({ kind, item }, i) => (
            <div
              key={`${item.slide}-${i}`}
              className={`studio-check-item ${kind === 'problem' ? 'studio-check-item--problem' : ''}`}
            >
              <div className="studio-check-item__top">
                <span>
                  {item.slide > 0 ? tr('第 {0} 页', item.slide) : tr('全局')} · {item.label}
                </span>
                {item.slide > 0 && (
                  <Space size={4}>
                    <Button size="small" type="link" onClick={() => onJump(item.slide)}>
                      {tr('定位')}
                    </Button>
                    {kind === 'problem' && (
                      <Button
                        size="small"
                        type="primary"
                        ghost
                        disabled={busy}
                        onClick={() => onFixSlide(item.slide, item)}
                      >
                        {tr('AI 收口修复')}
                      </Button>
                    )}
                  </Space>
                )}
              </div>
              <span className="studio-check-item__why">{displayLayoutIssue(item.why)}</span>
              {item.text && <span className="studio-check-item__text">“{item.text}”</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
