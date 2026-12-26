import type { BriefFile } from './types';

// A brief's names also identify documents in the agent's citations and file picker.
export function uniqueDocumentName(files: ReadonlyArray<{ name: string }>, name: string): string {
  const used = new Set(files.map(f => f.name));
  if (!used.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let n = 2;
  while (used.has(`${stem} (${n})${ext}`)) n++;
  return `${stem} (${n})${ext}`;
}

export function upsertBriefFile(files: BriefFile[], file: BriefFile): string {
  const index = files.findIndex(f => file.sourceId && f.sourceId
    ? f.sourceId === file.sourceId
    : f.name === file.name && f.chars === file.chars && f.text === file.text);
  if (index >= 0) {
    const name = files[index].name;
    files[index] = { ...file, name };
    return name;
  }
  const name = uniqueDocumentName(files, file.name);
  files.push({ ...file, name });
  return name;
}
