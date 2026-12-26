// The renderer and the canvas tests share this protocol without depending on React or Electron.
type CanvasEdit =
  | { __studioCmd: 'replace-section'; index: number; sectionHtml: string }
  | { __studioCmd: 'sync-sections'; sections: string[] };

type Mode = 'edit' | 'preview' | 'present';
export type CanvasSyncCommand = CanvasEdit
  | { __studioCmd: 'set-mode'; mode: Mode }
  | { __studioCmd: 'set-point-mode'; active: boolean }
  | { __studioCmd: 'goto'; index: number };

export function createCanvasSync(post: (command: CanvasSyncCommand) => void, reload: () => void) {
  let projectId: string | undefined;
  let phase: 'mounting' | 'loading' | 'ready' = 'loading';
  let pending: CanvasEdit[] = [];

  function send(edit: CanvasEdit) {
    if (phase === 'ready') post(edit);
    else pending.push(edit);
  }

  return {
    open(id: string | undefined) {
      projectId = id;
      pending = [];
      phase = 'loading';
    },
    sectionUpdated({ studioId, slideIndex, sectionHtml }: { studioId: string; slideIndex: number; sectionHtml: string }) {
      if (studioId === projectId) send({ __studioCmd: 'replace-section', index: slideIndex, sectionHtml });
    },
    railReconciled({ studioId, sections }: { studioId: string; sections?: string[] }) {
      if (studioId !== projectId) return;
      if (sections) {
        send({ __studioCmd: 'sync-sections', sections });
        return;
      }
      // The new file already contains all earlier edits. Keep only changes made from here on.
      pending = [];
      phase = 'mounting';
      reload();
    },
    mounted() {
      phase = 'loading';
    },
    ready(mode: Mode, pointMode: boolean, index: number) {
      // Until React commits the new iframe, the previous one can still send a valid ready event.
      if (phase === 'mounting') return false;
      post({ __studioCmd: 'set-mode', mode });
      if (pointMode && mode === 'edit') post({ __studioCmd: 'set-point-mode', active: true });
      pending.forEach(post);
      pending = [];
      phase = 'ready';
      if (index > 0) post({ __studioCmd: 'goto', index });
      return true;
    },
  };
}

// IPC can resolve before the running render. Keep suppression until that run finishes,
// or release it immediately when the edit fails or completes without starting a run.
export function createPointProgress(setSuppressed: (value: boolean) => void) {
  let phase: 'idle' | 'armed' | 'running' = 'idle';
  function reset() {
    phase = 'idle';
    setSuppressed(false);
  }
  return {
    start() {
      phase = 'armed';
      setSuppressed(true);
    },
    runningChanged(running: boolean) {
      if (running && phase === 'armed') phase = 'running';
      else if (!running && phase === 'running') reset();
    },
    settled() {
      if (phase === 'armed') reset();
    },
    reset,
  };
}
