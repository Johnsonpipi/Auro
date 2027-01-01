import { tr } from '../../electron/i18n';
import { RiCheckLine, RiCloseLine, RiLoader4Line } from '@remixicon/react';
import { Button } from 'antd';
import { useEffect, useState } from 'react';
import { deckTitle, isPdfPath } from '../../electron/deck-match';
import type { PrepProgress } from '../../electron/types';

// ── Before the slides are read: where the run is ───────────

const STAGES: { stage: PrepProgress['stage']; label: string; hint: string }[] = [
  {
    stage: 'reading',
    get label() { return tr('打开并读取'); },
    get hint() { return tr('正在 PowerPoint 里打开，并读取每一页的文字和备注…'); },
  },
  {
    stage: 'exporting',
    get label() { return tr('导出画面'); },
    get hint() { return tr('正在用 PowerPoint 导出每一页的画面。图片多的约 1 分钟，期间 PowerPoint 会暂时没有响应。'); },
  },
  { stage: 'uploading', get label() { return tr('上传'); }, get hint() { return tr('正在把页面画面发给模型服务…'); } },
  {
    stage: 'generating',
    get label() { return tr('逐页生成'); },
    get hint() { return tr('AI 正在一页页写口播讲稿与提词卡。'); },
  },
];

export function PrepWait({
  progress,
  stopping,
  usesUpload = true,
  onStop,
}: {
  progress: PrepProgress;
  stopping: boolean;
  usesUpload?: boolean;
  onStop(): void;
}) {
  const isPdf = isPdfPath(progress.name);
  const needsPowerPointGrantHint = !isPdf && (progress.stage === 'reading' || progress.stage === 'exporting');
  const [waitLong, setWaitLong] = useState(false);

  useEffect(() => {
    setWaitLong(false);
    if (!needsPowerPointGrantHint || stopping) return;
    const id = window.setTimeout(() => setWaitLong(true), 6000);
    return () => window.clearTimeout(id);
  }, [needsPowerPointGrantHint, progress.stage, progress.deckId, stopping]);

  const stages = STAGES.filter((s) => {
    if (!usesUpload && s.stage === 'uploading') return false;
    if (isPdf && s.stage === 'exporting') return false;
    return true;
  }).map((s) =>
    isPdf && s.stage === 'reading'
      ? { ...s, label: tr('读取页面'), hint: tr('正在读取 PDF 每一页的文字与版面…') }
      : s,
  );
  const current = Math.max(
    0,
    stages.findIndex((s) => s.stage === progress.stage),
  );
  return (
    <div className="prep-wait">
      <section className="prep-wait__card">
        <span className="prep-wait__eyebrow">
          <RiLoader4Line size={14} className="spin" />
          {stopping ? tr('正在停止') : tr('正在准备')}
        </span>
        <h2>{deckTitle(progress.name)}</h2>
        <p>{stopping ? tr('等手上的步骤做完就停。') : stages[current].hint}</p>
        <ol className="stage-steps">
          {stages.map((s, i) => (
            <li key={s.stage} className={i < current ? 'done' : i === current ? 'current' : ''}>
              <span className="stage-steps__dot">{i < current ? <RiCheckLine size={12} /> : i + 1}</span>
              {s.label}
            </li>
          ))}
        </ol>
        <div className="progress-bar progress-bar--indeterminate" />
        {needsPowerPointGrantHint && !stopping && (
          <div className={`prep-wait__notice ${waitLong ? 'is-emphasis' : ''}`} role="status">
            <i className="prep-wait__notice-dot" aria-hidden="true" />
            <span>
              {waitLong
                ? tr('等待时间较长：请切换到 Microsoft PowerPoint，检查是否弹出了「授予文件访问权限」或文件夹授权确认框，点击允许后会自动继续。')
                : tr('若 PowerPoint 弹出「授予文件访问权限」或文件夹授权提示，请切到 PowerPoint 点击允许后即可自动继续。')}
            </span>
          </div>
        )}
        <div className="prep-wait__foot">
          <span className="hint">{tr('读完页面后会直接进入讲稿工作台，写好一页显示一页。')}</span>
          <Button icon={<RiCloseLine size={15} />} onClick={onStop} disabled={stopping}>
            {tr('停止')}
          </Button>
        </div>
      </section>
    </div>
  );
}
