import type { StudioMediaCandidateRegion, StudioOutlineSlide, StudioProject } from '../types';
import { usableTarget } from './focus';
import type { ShowcaseCalloutMarker, ShowcaseStepItem } from './types';

/** CLI engines see images during outline planning, but the later slide compiler is text-only. */
export function readScreenshotBinding(
  raw: unknown, project: StudioProject, inspected?: Set<string>,
): StudioOutlineSlide['screenshot'] {
  if (!raw || typeof raw !== 'object') return;
  const { asset: rawAsset, regions } = raw as Record<string, unknown>;
  if (typeof rawAsset !== 'string' || !Array.isArray(regions)) return;
  const asset = rawAsset.trim().replace(/^\/+/, '');
  if (!asset || !inspected?.has(asset)) return;
  const image = project.uploadedImages?.find(img => !img.isLogo && img.assetRelPath === asset);
  if (!image) return;
  const clean: StudioMediaCandidateRegion[] = [];
  for (const region of regions) {
    if (!region || typeof region !== 'object') continue;
    const { label, box } = region as Record<string, unknown>;
    if (typeof label !== 'string' || !label.trim() || !usableTarget(box)) continue;
    clean.push({ label: label.trim().slice(0, 32), box: [box[0], box[1], box[2], box[3]] });
    if (clean.length === 5) break;
  }
  if (clean.length) return { asset, regions: clean };
}

export function controlText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s【】「」“”]/gu, '')
    .replace(/^(左上角|左下角|右上角|右下角|顶部|底部|左侧|右侧)/u, '')
    .replace(/(按钮|选项卡|页签|菜单项|输入框|下拉框)$/u, '');
}

/** Link steps to observed labels only. Never infer a position from step order or from prose. */
export function matchStepMarkers(
  steps: ShowcaseStepItem[],
  regions: StudioMediaCandidateRegion[],
  hints: Record<string, unknown>[] = [],
): ShowcaseCalloutMarker[] {
  const used = new Set<string>();
  const markers: ShowcaseCalloutMarker[] = [];
  for (const step of steps) {
    const hint = hints.find(h => h && Number(h.num) === step.num);
    const label = controlText(String(hint?.label || ''));
    const action = controlText(step.action);
    // Hard-gate only on UI bracket delimiters (【】/「」); Chinese quotes (“...”) often wrap typed values or toast text.
    const bracketed = Array.from(step.action.matchAll(/[【「]([^】」]+)[】」]/gu), m => controlText(m[1])).filter(Boolean);
    const quoted = Array.from(step.action.matchAll(/“([^”]+)”/gu), m => controlText(m[1])).filter(Boolean);
    const controls = [...bracketed, ...quoted];
    const menu = controlText(step.menuPath?.at(-1) ?? '');
    const allMatches = regions.flatMap((region, index) => {
      if (!region || !usableTarget(region.box) || !region.label?.trim()) return [];
      const name = controlText(region.label);
      if (!name) return [];
      // If the author names a specific target in brackets, a different button
      // (including one whose label is only a substring) cannot stand in for it.
      if (bracketed.length && !bracketed.includes(name)) return [];
      const exact = controls.includes(name) || name === menu;
      const mentioned = name.length >= 2 && action.includes(name);
      const indexed = hint?.regionIdx === index && name === label;
      if (!exact && !mentioned && !indexed) return [];
      // Prefer an explicit control in the action to a model index pointing at a different control.
      const score = (exact ? 8 : mentioned ? 4 : 0) + (indexed ? 2 : 0) + (label === name ? 1 : 0);
      return [{ region, name, key: region.box.join(','), score }];
    }).sort((a, b) => b.score - a.score);
    // Drop already-claimed regions before tie-checking unless an unused match shares the same label
    // (preserving conservative ambiguity rejection for duplicate-label controls like two "确定" buttons).
    const unusedNames = new Set(allMatches.filter(m => !used.has(m.key)).map(m => m.name));
    const matches = allMatches.filter(m => !used.has(m.key) || unusedNames.has(m.name));
    if (!matches.length || matches[0].score === matches[1]?.score) continue;
    const { region, key } = matches[0];
    if (used.has(key)) continue;
    used.add(key);
    const anchor = hint?.anchor;
    markers.push({
      num: step.num, label: region.label.trim(), box: [region.box[0], region.box[1], region.box[2], region.box[3]],
      anchor: anchor === 'top-right' || anchor === 'bottom-left' || anchor === 'bottom-right' ? anchor : 'top-left',
    });
  }
  return markers;
}
