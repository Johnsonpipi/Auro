import type { PptState } from './types';

// No Electron here: the prep window uses this too.

// PowerPoint reports the path a deck was saved under, but file names can come back in another Unicode form.
export function samePresentation(a: string, b: string) {
  return a.normalize('NFC') === b.normalize('NFC');
}

// Whether PowerPoint or the built-in PDF stage player has this deck in front.
export function showsDeck(ppt: PptState, deck: { sourcePath: string } | null | undefined) {
  return Boolean(deck) && (ppt.kind === 'show' || ppt.kind === 'edit') && samePresentation(ppt.path, deck!.sourcePath);
}

export function isPdfPath(filePath: string): boolean {
  return /\.pdf$/i.test(filePath.trim());
}

export function isLegacyPptPath(filePath: string): boolean {
  return /\.ppt$/i.test(filePath.trim());
}

export function isSupportedDeckPath(filePath: string): boolean {
  return /\.(pptx|pdf)$/i.test(filePath.trim());
}

export function deckTitle(name: string): string {
  return name.replace(/\.(pptx?|pdf)$/i, '');
}
