import { parentPort, workerData } from 'worker_threads';
import { setUiLocale, type UiLocale } from './i18n';
import { runDeckFactCheckSync, type RunDeckFactCheckInput } from './wiki-fact-check';

type FactCheckWorkerInput = Omit<RunDeckFactCheckInput, 'llmVerifier' | 'signal' | 'timeoutMs'>;

interface FactCheckWorkerRequest {
  id: number;
  input: FactCheckWorkerInput;
  locale: UiLocale;
}

interface LegacyFactCheckWorkerPayload {
  input: FactCheckWorkerInput;
  locale: UiLocale;
}

function handleJob(payload: LegacyFactCheckWorkerPayload, id?: number): void {
  if (!parentPort) return;
  try {
    if (payload.locale) {
      setUiLocale(payload.locale);
    }
    const report = runDeckFactCheckSync(payload.input);
    parentPort.postMessage(id !== undefined ? { id, ok: true, report } : { ok: true, report });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    parentPort.postMessage(
      id !== undefined ? { id, ok: false, kind: 'runtime', error } : { ok: false, kind: 'runtime', error },
    );
  }
}

if (parentPort) {
  const legacy = workerData as LegacyFactCheckWorkerPayload | undefined;
  if (legacy?.input) {
    handleJob(legacy);
  } else {
    parentPort.on('message', (req: FactCheckWorkerRequest) => {
      if (!req || typeof req.id !== 'number' || !req.input) return;
      handleJob(req, req.id);
    });
    // Signal bootstrap completion so the main thread distinguishes bootstrap errors from runtime failures.
    parentPort.postMessage({ type: 'ready' });
  }
}
