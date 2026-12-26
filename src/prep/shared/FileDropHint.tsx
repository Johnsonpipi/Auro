import { RiUpload2Line } from '@remixicon/react';
import './file-drop.css';

export function FileDropHint({ count, label, detail }: { count: number; label: string; detail?: string }) {
  if (!count) return null;
  return (
    <div className="file-drop-hint" role="status">
      <div className="file-drop-hint__title">
        <RiUpload2Line size={16} aria-hidden="true" />
        {label}{count > 1 ? ` · ${count} 个文件` : ''}
      </div>
      {detail && <div className="file-drop-hint__detail">{detail}</div>}
    </div>
  );
}
