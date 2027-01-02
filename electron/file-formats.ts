// Shared by Electron file pickers, main-process readers and renderer drop targets.
// Keep this module free of Node imports.
export const BRIEF_EXTENSIONS = [
  'md',
  'markdown',
  'txt',
  'docx',
  'doc',
  'pdf',
  'pptx',
  'xlsx',
  'csv',
  'tsv',
  'json',
  'yaml',
  'yml',
  'xml',
  'rtf',
  'html',
  'htm',
  'log',
];

export const HUB_DOC_EXTENSIONS = BRIEF_EXTENSIONS;
export const HUB_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'avif', 'bmp'];
export const HUB_VIDEO_EXTENSIONS = ['mp4', 'm4v', 'webm', 'mov'];
export const HUB_ALL_EXTENSIONS = Array.from(
  new Set([...HUB_DOC_EXTENSIONS, ...HUB_IMAGE_EXTENSIONS, ...HUB_VIDEO_EXTENSIONS]),
);
export const TEMPLATE_SOURCE_EXTENSIONS = ['pdf', 'html', 'htm', 'pptx'];
export const MAX_CROSS_PLATFORM_PDF_BYTES = 80 * 1024 * 1024;

export const SUPPORTED_IMPORT_AUDIO_EXTS = new Set(['.m4a', '.mp3', '.wav', '.aac', '.mp4', '.flac', '.ogg', '.caf', '.aiff', '.aif']);
export const MAX_IMPORT_AUDIO_BYTES = 500 * 1024 * 1024;

export const MAX_WIKI_CHAT_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_WIKI_CHAT_IMAGES = 4;
export const MAX_WIKI_CHAT_PICK_FILES = 6;
export const WIKI_CHAT_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif'] as const;

// Save dialogs append the extension. Leave room for it on both UTF-8 and
// UTF-16 filesystems, without splitting a surrogate pair or changing a path
// the user has explicitly chosen in the dialog.
export function sanitizeDialogFilename(raw: string | undefined | null, fallback: string): string {
  const text = (raw || '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').trim().replace(/^\.+/, '').trimStart();
  const encoder = new TextEncoder();
  let stem = '';
  let size = 0;
  for (const char of text) {
    size += encoder.encode(char).length;
    if (size > 220) break;
    stem += char;
  }
  stem = stem.replace(/[.\s]+$/, '');
  if (!stem) return fallback;
  const reserved = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i;
  return reserved.test(stem) ? '_' + stem : stem;
}
