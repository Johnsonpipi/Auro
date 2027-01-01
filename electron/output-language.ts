import { uiLocale } from './i18n';

// Apply only to authoring instructions, never to transcripts, user input,
// imported files, classifier labels or tool results. Existing Chinese prompts
// and cache prefixes remain byte-for-byte identical in the default locale.
const ENGLISH_OUTPUT = `Output language
Write new user-facing content in concise, idiomatic English by default, including replies, headings, slide copy, speaker notes, cues and summaries. Honor an explicit request for a different language. When editing existing material, keep its language unless the user asks for translation. This language rule supersedes default Chinese wording and examples.
Keep quoted speech, proper names, source text, UI labels in screenshots, code, schema keys, enum values, tool names, IDs and citation markers intact. Fit the available space, using short English headings and natural line breaks. Never split an English word across lines. For a spoken script only, timing budgets use two units per English word. A 240-unit minute is roughly 120 words.`;

export function withOutputLanguage(systemPrompt: string, options?: { wiki?: boolean }): string {
  if (uiLocale() !== 'en') return systemPrompt;
  const citation = options?.wiki
    ? '\nFor new wiki citations, use [Source: file name]. Keep all previous citations and file names intact.'
    : '';
  return systemPrompt + '\n\n' + ENGLISH_OUTPUT + citation;
}
