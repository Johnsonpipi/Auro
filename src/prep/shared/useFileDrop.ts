import { tr } from '../../../electron/i18n';
import { App } from 'antd';
import { useCallback, useEffect, useRef, useState, type DragEvent, type MutableRefObject } from 'react';
import { useDropzone, type DropEvent, type DropzoneRootProps } from 'react-dropzone';
import { isLegacyPptPath, isSupportedDeckPath } from '../../../electron/deck-match';
import {
  BRIEF_EXTENSIONS, HUB_ALL_EXTENSIONS, MAX_IMPORT_AUDIO_BYTES,
  MAX_WIKI_CHAT_IMAGE_BYTES, SUPPORTED_IMPORT_AUDIO_EXTS, TEMPLATE_SOURCE_EXTENSIONS, WIKI_CHAT_IMAGE_EXTENSIONS,
} from '../../../electron/file-formats';
import { api } from '../../api';

type DropTarget = 'studio' | 'chat' | 'documents' | 'deck' | 'template' | 'audio' | 'asset' | 'library';

export interface DroppedFiles {
  paths: string[];
  images: File[];
  total: number;
}

interface DropOptions {
  target: DropTarget;
  disabled?: boolean;
  disabledHint?: string;
  rootRef?: MutableRefObject<HTMLElement | null>;
  onFiles(batch: DroppedFiles): void | Promise<void>;
}

// Keep metadata off the File itself so Electron can still resolve its native identity.
const filePaths = new WeakMap<File, string | null>();
const chatTypes = new Set([...BRIEF_EXTENSIONS, ...WIKI_CHAT_IMAGE_EXTENSIONS]);
const chatImages = new Set<string>(WIKI_CHAT_IMAGE_EXTENSIONS);
const assetExtensions = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg', 'zip']);
const MAX_ASSET_DROP_RASTER_BYTES = 20 * 1024 * 1024;
const MAX_ASSET_DROP_SVG_BYTES = 2 * 1024 * 1024;
const MAX_ASSET_DROP_ZIP_BYTES = 200 * 1024 * 1024;

function hasFiles(data: DataTransfer | null) {
  return data && (data.types.includes('Files') || Array.from(data.items).some(item => item.kind === 'file'));
}

// Electron needs the original File for webUtils.getPathForFile. Capture the
// FileList synchronously and never recursively enumerate a dropped directory.
async function nativeFiles(event: DropEvent | FileSystemFileHandle[]) {
  if (!('dataTransfer' in event) || !event.dataTransfer) return [];
  const { files, items } = event.dataTransfer;
  const entries = Array.from(items).filter(item => item.kind === 'file');
  if (event.type !== 'drop') return entries;
  const result = Array.from(files);
  result.forEach((file, i) => {
    const directory = entries[i]?.webkitGetAsEntry?.()?.isDirectory;
    filePaths.set(file, directory ? null : api.pathForFile(file));
  });
  return result;
}

function rejection(file: File, target: DropTarget): string | undefined {
  const path = filePaths.get(file);
  if (path === null) return tr('请从文件夹中选择具体文件');
  const name = file.name;
  if (target !== 'audio' && target !== 'template' && target !== 'library' && isLegacyPptPath(name)) return tr('请将旧版 .ppt 另存为 .pptx');
  const ext = /\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? '';
  const memoryImage = !path && file.type.startsWith('image/');
  if (target === 'chat' && (memoryImage || chatImages.has(ext))) {
    if (file.size > MAX_WIKI_CHAT_IMAGE_BYTES) return tr('项目对话的图片需在 4 MB 以内');
    if (!file.size) return tr('图片为空');
    if (memoryImage) return;
  }
  if (target === 'studio' && memoryImage) {
    if (file.size > 10 * 1024 * 1024) return tr('请将拖入的图片压缩到 10 MB 以内');
    if (!file.size) return tr('图片为空');
    return;
  }
  if (target === 'asset') {
    const isSvg = ext === 'svg' || file.type === 'image/svg+xml';
    const isZip = ext === 'zip';
    if (!assetExtensions.has(ext) && !(memoryImage && file.type.startsWith('image/'))) {
      return tr('请拖入 PNG、JPG、WebP、GIF、AVIF、SVG 素材或 ZIP 素材包');
    }
    if (!file.size) return tr('素材文件为空');
    if (isSvg && file.size > MAX_ASSET_DROP_SVG_BYTES) return tr('SVG 文件需在 2 MB 以内');
    if (isZip && file.size > MAX_ASSET_DROP_ZIP_BYTES) return tr('素材包 ZIP 文件需在 200 MB 以内');
    if (!isSvg && !isZip && file.size > MAX_ASSET_DROP_RASTER_BYTES) return tr('图片文件需在 20 MB 以内');
    if (memoryImage) return;
  }
  if (target === 'library') {
    const isTemplateDoc = TEMPLATE_SOURCE_EXTENSIONS.includes(ext);
    const isAssetFile = assetExtensions.has(ext) || (memoryImage && file.type.startsWith('image/'));
    if (!isTemplateDoc && !isAssetFile) {
      return tr('请拖入模板文档（PDF / HTML / PPTX / ZIP）或图片 / SVG 素材');
    }
    if (isAssetFile && !isTemplateDoc) {
      const isSvg = ext === 'svg' || file.type === 'image/svg+xml';
      const isZip = ext === 'zip';
      if (!file.size) return tr('素材文件为空');
      if (isSvg && file.size > MAX_ASSET_DROP_SVG_BYTES) return tr('SVG 文件需在 2 MB 以内');
      if (isZip && file.size > MAX_ASSET_DROP_ZIP_BYTES) return tr('素材包 ZIP 文件需在 200 MB 以内');
      if (!isSvg && !isZip && file.size > MAX_ASSET_DROP_RASTER_BYTES) return tr('图片文件需在 20 MB 以内');
      if (memoryImage) return;
    }
  }
  switch (target) {
    case 'studio':
      if (!HUB_ALL_EXTENSIONS.includes(ext)) return tr('请添加支持的文档、图片或视频');
      break;
    case 'chat':
      if (!chatTypes.has(ext)) return tr('请添加支持的文档或图片');
      break;
    case 'documents':
      if (!BRIEF_EXTENSIONS.includes(ext)) return tr('请添加支持的项目文档');
      break;
    case 'deck':
      if (!isSupportedDeckPath(name)) return tr('请拖入 PPTX 或 PDF 演示文稿');
      break;
    case 'template':
      if (ext !== 'zip' && !TEMPLATE_SOURCE_EXTENSIONS.includes(ext)) return tr('请拖入 ZIP 模板包或 PDF、HTML 设计文档');
      break;
    case 'audio':
      if (!SUPPORTED_IMPORT_AUDIO_EXTS.has('.' + ext)) return tr('请拖入支持的会议录音');
      if (file.size > MAX_IMPORT_AUDIO_BYTES) return tr('录音超过 500 MB，请压缩或分段导入');
      break;
    case 'asset':
      if (!assetExtensions.has(ext)) return tr('请拖入 PNG、JPG、WebP、GIF、AVIF、SVG 素材或 ZIP 素材包');
      break;
    case 'library':
      break;
  }
  if (!path) return tr('无法读取本地路径，请先保存文件或使用文件选择器');
}

// Leave clicks, keyboard shortcuts, clipboard handling and non-file drags
// (including slide/project reordering) to the existing controls.
export function useFileDrop({ target, disabled, disabledHint, rootRef, onFiles }: DropOptions) {
  const { message } = App.useApp();
  const [count, setCount] = useState(0);
  const hintShown = useRef(false);
  const zone = useDropzone({
    noClick: true,
    noKeyboard: true,
    noPaste: true,
    noDragEventsBubbling: true,
    preventDropOnDocument: false,
    getFilesFromEvent: nativeFiles,
    validator(file) {
      const reason = rejection(file, target);
      return reason ? { code: 'unsupported', message: reason } : null;
    },
    onDrop(accepted, rejected) {
      const total = accepted.length + rejected.length;
      if (rejected.length) {
        const label = rejected.length === 1 ? tr('「{0}」', rejected[0].file.name) : tr('{0} 个文件', rejected.length);
        const reasons = new Set(rejected.map(item => item.errors[0].message));
        message.warning(tr('已跳过{0}。{1}', label, [...reasons].join(tr('。'))));
      }
      if (!accepted.length) return;
      const paths = new Set<string>();
      const images: File[] = [];
      for (const file of accepted) {
        const path = filePaths.get(file);
        if (path) paths.add(path);
        else images.push(file);
      }
      void Promise.resolve(onFiles({ paths: [...paths], images, total })).catch(() => {
        message.error(tr('文件处理失败，请重试'));
      });
    },
    onError: () => message.error(tr('无法读取拖入的文件，请使用文件选择器')),
  });

  const { clearFiles, acceptedFiles, fileRejections } = zone;
  useEffect(() => {
    if (acceptedFiles.length || fileRejections.length) clearFiles();
  }, [acceptedFiles, fileRejections, clearFiles]);

  useEffect(() => {
    if (!zone.isDragGlobal || !disabled) hintShown.current = false;
  }, [zone.isDragGlobal, disabled]);

  useEffect(() => {
    const clearDragActive = () => {
      hintShown.current = false;
      setCount(0);
    };
    window.addEventListener('dragend', clearDragActive, true);
    window.addEventListener('drop', clearDragActive, true);
    window.addEventListener('blur', clearDragActive);
    return () => {
      window.removeEventListener('dragend', clearDragActive, true);
      window.removeEventListener('drop', clearDragActive, true);
      window.removeEventListener('blur', clearDragActive);
    };
  }, []);

  const { onDragEnter, onDragOver, onDragLeave, onDrop } = zone.getRootProps<DropzoneRootProps>();
  const nativeRef: MutableRefObject<HTMLElement | null> = zone.rootRef;
  const ref = useCallback((el: HTMLElement | null) => {
    nativeRef.current = el;
    if (rootRef) rootRef.current = el;
  }, [nativeRef, rootRef]);

  function fileOnly(handler: DropzoneRootProps['onDrop']) {
    return (event: DragEvent<HTMLElement>) => {
      if (!hasFiles(event.dataTransfer) || !event.currentTarget.contains(event.target as Node)) return;
      if (event.type === 'dragleave' && event.relatedTarget instanceof Node &&
          !event.currentTarget.contains(event.relatedTarget)) {
        hintShown.current = false;
        setCount(0);
      }
      if (disabled) {
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'none';
        // A rejected native drag usually ends without a drop event.
        if (disabledHint && !hintShown.current && (event.type === 'dragenter' || event.type === 'dragover')) {
          hintShown.current = true;
          message.info({ key: `file-drop-disabled-${target}`, content: disabledHint });
        }
        return;
      }
      if (event.type === 'dragenter') {
        setCount(Array.from(event.dataTransfer.items).filter(item => item.kind === 'file').length || 1);
      }
      handler?.(event);
    };
  }

  return {
    dragCount: !disabled && zone.isDragGlobal && zone.isDragActive ? count : 0,
    dropProps: {
      ref,
      onDragEnter: fileOnly(onDragEnter),
      onDragOver: fileOnly(onDragOver),
      onDragLeave: fileOnly(onDragLeave),
      onDrop: fileOnly(onDrop),
    },
  };
}
