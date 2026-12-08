/**
 * Hashes a large Blob off the main thread (so the UI stays responsive while a 1 GB file is read).
 * Protocol: in {id, blob} -> out {id, ok:true, fileId} | {id, ok:false, error}.
 */
import { fileId } from './pure';

interface WorkerScope {
  onmessage: ((e: MessageEvent<{ id: number; blob: Blob }>) => void) | null;
  postMessage(message: unknown): void;
}
const scope = self as unknown as WorkerScope;

scope.onmessage = async (e) => {
  const { id, blob } = e.data;
  try {
    scope.postMessage({ id, ok: true, fileId: await fileId(blob) });
  } catch (err) {
    scope.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
};
