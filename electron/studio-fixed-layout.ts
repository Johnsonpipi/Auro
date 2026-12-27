import { parseFragment, serialize, type DefaultTreeAdapterTypes } from 'parse5';

// Pure punctuation/divider text nodes (e.g. "——", "›", "｜", "/", "·") are decorative chrome,
// never semantic content that the model should rewrite.
const DECORATIVE_TEXT_RE = /^[\s\-—–_·•|｜/\\›»‹«→←↑↓+*×÷=.,:;!?()[\]{}]+$/;

function extractStyleHint(el: DefaultTreeAdapterTypes.Element | null): string {
  if (!el) return '';
  const parts: string[] = [el.tagName];
  const styleAttr = el.attrs.find((a) => a.name === 'style')?.value ?? '';
  const sizeMatch = styleAttr.match(/font-size\s*:\s*([0-9.]+(?:px|rem|em))/i);
  if (sizeMatch) {
    parts.push(sizeMatch[1]);
    const px = parseFloat(sizeMatch[1]);
    if (sizeMatch[1].toLowerCase().endsWith('px') && px >= 100) {
      parts.push('超大装饰字，严禁填长词');
    }
  }
  const roleAttr = el.attrs.find((a) => a.name === 'data-studio-role')?.value;
  if (roleAttr) parts.push(roleAttr);
  return parts.join('·');
}

// Fixed frames keep their geometry, typography and assets. Only text and
// descriptive attributes become model outputs; no generated markup is parsed.
export function editableFrame(html: string) {
  const fragment = parseFragment(html);
  const fields: Record<string, string> = {};
  const writers: Array<(value: string) => void> = [];
  function field(label: string, example: string, write: (value: string) => void) {
    fields['f' + writers.length] = label + ' · ' + example.trim();
    writers.push(write);
  }

  function visit(node: DefaultTreeAdapterTypes.ChildNode, parentEl: DefaultTreeAdapterTypes.Element | null): void {
    if (node.nodeName === '#text' && 'value' in node) {
      const original = node.value;
      const trimmed = original.trim();
      if (!trimmed || DECORATIVE_TEXT_RE.test(trimmed)) return;
      const styleHint = extractStyleHint(parentEl);
      const lenHint = `约${trimmed.length}字`;
      const label = styleHint ? `文案(${styleHint}·${lenHint})` : `文案(${lenHint})`;
      field(label, original, value => {
        node.value = original.replace(/\S[\s\S]*\S|\S/, () => value);
      });
    } else if ('tagName' in node) {
      if (['style', 'script', 'textarea', 'noscript', 'template', 'title', 'xmp', 'plaintext', 'noembed', 'noframes'].includes(node.tagName)) return;
      const isAiImageSlot =
        node.tagName === 'image-slot' &&
        !node.attrs.some((a) => a.name === 'data-source' && a.value.trim().toLowerCase() === 'user');
      for (const attr of node.attrs) {
        if (['alt', 'title', 'aria-label', 'data-prompt', 'placeholder'].includes(attr.name) && attr.value.trim()) {
          const originalValue = attr.value;
          const preserveIfBlank = isAiImageSlot && attr.name === 'data-prompt';
          field(attr.name, originalValue, value => {
            attr.value = preserveIfBlank && !value.trim() ? originalValue : value;
          });
        }
      }
      for (const child of node.childNodes) visit(child, node);
    }
  }
  const sections = fragment.childNodes.filter(node => 'tagName' in node && node.tagName === 'section');
  if (sections.length !== 1 || /<(?:a|form|script|iframe|template)\b/i.test(html)) return null;
  visit(sections[0], null);
  if (!writers.length || writers.length > 64) return null;

  return {
    fields,
    fill(values: Record<string, string> | undefined): string | undefined {
      if (!values || !Object.keys(fields).every(key => typeof values[key] === 'string') ||
          !Object.keys(fields).some(key => values[key].trim())) return undefined;
      writers.forEach((write, i) => write(values['f' + i].trim()));
      return serialize(fragment);
    },
  };
}
