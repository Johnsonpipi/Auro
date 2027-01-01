import { normalizeUnit, unitPattern } from './studio-charts/units';
import type { StudioRefTarget } from './types';

// Shared by the renderer's history/composer and the main process at dispatch time.
// A point reference follows its slide even when another page now occupies the old index.
export function resolveStudioRefTarget(
  ref: StudioRefTarget,
  slides: readonly (string | { id: string })[],
  isTemplate = false,
): StudioRefTarget | undefined {
  if (!ref.elementPath?.length) return ref;
  const slideIndex = slides.findIndex((slide) => (typeof slide === 'string' ? slide : slide.id) === ref.slideId);
  if (!ref.slideId || slideIndex < 0) return undefined;
  const page = (isTemplate ? 'L' : 'P') + String(slideIndex + 1).padStart(2, '0');
  const label = ref.label.replace(/^[PL]\d+\b/, page);
  return slideIndex === ref.slideIndex && label === ref.label ? ref : { ...ref, slideIndex, label };
}

const syncTarget = '(?:关联)?(?:指标|数据|结论卡|文案|标题|结论)';
const syncClause = new RegExp(`(?:^|[，,。；;]并?|并)请?(?:(?:同步|联动)(?=$)|(?:同步|联动|一起|一并|同时)(?:更新|修改)?(?:本页|同页|该页)?${syncTarget}(?:[和及与、]${syncTarget})*)(?:[，,。；;！]|$)`);
const valuePattern = new RegExp(String.raw`^(?:请)?(?:把|将)?(?:数值|数字|数据|这里|这一项|(Q[1-4]|第[一二三四]季度))?改(?:成|为|到)([+−-]?\d{1,9}(?:\.\d{1,6})?)(${unitPattern})?$`, 'i');

// Require a complete, positive instruction. A question, a quoted example or a
// negative clause must never authorize an update to other figures on the slide.
const englishValue = new RegExp(
  String.raw`^(?:please )?(?:set|change|update)(?: (?:the |this )?(?:value|number|cell|it|(Q[1-4])))? to ([+−-]?\d{1,9}(?:\.\d{1,6})?)\s?(${unitPattern})?$`,
  'i',
);
const englishSync = /^(?:please )?(?:sync|update|recalculate) (?:the )?(?:linked|related) (?:metrics|figures|values)(?: on this slide)?$/i;
const englishSyncClause = /(?:,?\s+and|\s*,|\s*;)\s+(?:please\s+)?(?:sync|update|recalculate)\s+(?:the\s+)?(?:linked|related)\s+(?:metrics|figures|values)(?:\s+on this slide)?$/i;
const englishUnsafeSync = /[?？"“”'‘’]|\b(?:do not|don['’]t|never|without|not|should|would|could|can we|whether|if)\b|\d\s+\d/i;
function englishEdit(text: string) {
  const prompt = text.trim().replace(/[.!]$/, '').replace(/[ \t]+/g, ' ');
  if (englishSync.test(prompt)) return { command: '', sync: true };
  if (!englishUnsafeSync.test(prompt)) {
    const syncMatch = prompt.match(englishSyncClause);
    if (syncMatch) {
      const lead = prompt.slice(0, syncMatch.index).trim();
      if (lead) return { command: lead, sync: true };
    }
  }
  if (englishValue.test(prompt)) return { command: prompt, sync: false };
}

// The same explicit clause authorizes both a direct edit and a model tool call.
export function linkedEditRequest(text: string) {
  const edit = englishEdit(text);
  if (edit) return edit;
  const prompt = text.replace(/\s+/g, '');
  const command = /[?？]|是否|不要|不用|无需|别同步|不同步/.test(prompt) ? prompt : prompt.replace(syncClause, '');
  return { command, sync: command !== prompt };
}

// The small, unambiguous subset can use the same write tool without a model round trip.
// No inference of units, columns or row identities here. Main validates those against the project.
export function pointCommand(text: string, ref?: StudioRefTarget, fieldType?: 'number' | 'text') {
  if (!ref?.blockId || !ref.elementPath?.length) return;
  const prompt = text.trim().replace(/[。！]$/, '');
  if (!ref.partId) {
    const title = prompt.match(/^(?:把)?(?:组件|图表|卡片)?标题改(?:成|为)\s*(.{1,100})$/)
      ?? prompt.match(/^(?:please )?(?:change|set|update) (?:the )?(?:chart |card )?title to ([^?？\n]{1,100})$/i);
    if (title) return { op: 'setLabel' as const, text: title[1] };
    return;
  }
  const { command: compact, sync } = linkedEditRequest(prompt);
  const highlight = compact.match(/^(?:请)?(?:只|仅)?(?:强调|突出|高亮)(?:这(?:一项|根柱子|个季度|一列)|这里|它|(Q[1-4]|第[一二三四]季度))?$/i)
    ?? prompt.match(/^(?:please )?(?:only )?highlight(?: (?:this(?: bar| item| quarter| column)?|it|(Q[1-4])))?[.!]?$/i);
  if (highlight) return { op: 'setHighlight' as const, label: highlight[1] };
  const value = fieldType !== 'text' && !/\d\s+\d/.test(prompt) && (compact.match(valuePattern) ?? compact.match(englishValue));
  if (value) return { op: 'setValue' as const, label: value[1], value: value[2].replace('−', '-').replace(/^\+/, ''),
    unit: normalizeUnit(value[3] ?? ''), sync };
  if (fieldType === 'text' || (!fieldType && ref.blockId === 'table')) {
    const cell = prompt.match(/^(?:请)?(?:把|将)?(?:这里|这一项|文字|文本|状态)?改(?:成|为|到)\s*(.{1,120})$/)
      ?? prompt.match(/^(?:please )?(?:set|change|update) (?:the )?(?:status|text|cell) to ([^?？\n]{1,120})$/i);
    if (cell) return { op: 'setValue' as const, value: cell[1] };
  }
}
