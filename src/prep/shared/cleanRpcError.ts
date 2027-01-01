import { tr } from '../../../electron/i18n';
/** Electron adds the channel and exception type to rejected IPC calls. Keep the original error for logs. */
export function cleanRpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return raw.replace(/^(?:Error:\s*)?Error invoking remote method '[^']+':\s*(?:\w*Error:\s*)?/, '') || tr('操作失败');
}
