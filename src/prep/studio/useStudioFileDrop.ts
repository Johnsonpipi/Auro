import { App } from 'antd';
import { useLayoutEffect, useRef } from 'react';
import type { StudioHubAttachment } from '../../../electron/types';
import { api } from '../../api';
import { useFileDrop } from '../shared/useFileDrop';

function imageAttachment(file: File): Promise<StudioHubAttachment | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result !== 'string') return resolve(null);
      resolve({
        id: `drop-${crypto.randomUUID()}`,
        kind: 'image',
        name: file.name || '拖入图片.png',
        sizeBytes: file.size,
        dataUrl: reader.result,
      });
    };
    reader.readAsDataURL(file);
  });
}

interface StudioDropOptions {
  scope: string;
  disabled: boolean;
  importPptx?(path: string): Promise<void>;
  openChat?(): void;
  addAttachments(items: StudioHubAttachment[]): void;
}

export function useStudioFileDrop({ scope, disabled, importPptx, openChat, addAttachments }: StudioDropOptions) {
  const { message } = App.useApp();
  // A file read can outlive its project, session or even the composer itself.
  const generation = useRef(0);
  useLayoutEffect(() => () => { generation.current += 1; }, [scope, disabled]);

  return useFileDrop({
    target: 'studio',
    disabled,
    async onFiles({ paths, images, total }) {
      const start = generation.current;
      if (importPptx && total === 1 && paths[0]?.toLowerCase().endsWith('.pptx')) {
        await importPptx(paths[0]);
        return;
      }
      const added: StudioHubAttachment[] = [];
      if (paths.length) {
        try {
          added.push(...await api.studioInspectHubPaths(paths));
        } catch (error) {
          if (generation.current !== start) return;
          const details = error instanceof Error ? error.message : String(error);
          message.error(details.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
        }
      }
      if (generation.current !== start) return;
      if (images.length) {
        const read = await Promise.all(images.map(imageAttachment));
        if (generation.current !== start) return;
        if (read.includes(null)) message.warning('部分图片读取失败，已跳过');
        for (const image of read) if (image) added.push(image);
      }
      if (!added.length) return;
      if (!openChat) return addAttachments(added);
      openChat();
      requestAnimationFrame(() => {
        if (generation.current === start) addAttachments(added);
      });
    },
  });
}
