import * as systemVoices from '../system-voices';
import * as wikiLocale from '../wiki-locale';
import * as i18n from '../i18n';
import * as studioLocale from '../studio-locale';

// The renderer tests load individual TSX files in isolation without Vite or React.
// Use the actual catalog and a synchronous snapshot for those test renders.
export function rendererRequire(fallback: (id: string) => unknown) {
  return (id: string): unknown => {
    if (id.endsWith('/system-voices')) return systemVoices;
    if (id.endsWith('/studio-locale')) return studioLocale;
    if (id.endsWith('/wiki-locale')) return wikiLocale;
    if (id.endsWith('/i18n')) return i18n;
    if (id.endsWith('/useUiLocale')) return { useUiLocale: i18n.uiLocale, useDeckLocale: () => () => {} };
    return fallback(id);
  };
}
