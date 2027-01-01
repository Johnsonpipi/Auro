import { useCallback, useEffect, useSyncExternalStore, type RefObject } from 'react';
import { subscribeUiLocale, uiLocale } from '../../electron/i18n';

// Memoized views also subscribe so changing language preserves in-flight
// edits, scroll positions and active recordings without remounting the app.
export function useUiLocale() {
  return useSyncExternalStore(subscribeUiLocale, uiLocale);
}

// Studio frames have a separate document and origin. Update just the controls
// on load or locale change, without reloading the deck or touching slide text.
export function useDeckLocale(frame: RefObject<HTMLIFrameElement | null>, origin: string) {
  const language = useUiLocale();
  const sync = useCallback(() => {
    frame.current?.contentWindow?.postMessage({ type: '__studio_ui_language', language }, origin);
  }, [frame, origin, language]);
  useEffect(() => {
    const onReady = (event: MessageEvent) => {
      if (event.source === frame.current?.contentWindow && event.origin === origin &&
          event.data?.type === '__studio_controls_ready') sync();
    };
    window.addEventListener('message', onReady);
    sync();
    return () => window.removeEventListener('message', onReady);
  }, [sync, frame, origin]);
  return sync;
}
