/**
 * hashBlob: content ID for a Blob, choosing the cheapest correct way.
 *  - up to NATIVE_HASH_MAX: crypto.subtle on the main thread (fast, the buffer is small)
 *  - larger: streamed pure-JS SHA-256 in a Web Worker, so the page does not freeze
 * If Workers are unavailable or the worker fails, it falls back to fileId on the main thread.
 */
import { NATIVE_HASH_MAX, fileId } from './pure';

interface Pending {
  resolve: (id: string) => void;
  reject: (e: Error) => void;
}

let worker: Worker | null | undefined; // undefined = not tried yet, null = unavailable
let seq = 0;
const pending = new Map<number, Pending>();

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = new Worker(new URL('./hash.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<{ id: number; ok: boolean; fileId?: string; error?: string }>) => {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      if (e.data.ok && e.data.fileId) p.resolve(e.data.fileId);
      else p.reject(new Error(e.data.error || 'hash failed'));
    };
    worker.onerror = () => {
      // Fail every queued job; the next call tries a fresh worker.
      for (const p of pending.values()) p.reject(new Error('hash worker crashed'));
      pending.clear();
      worker?.terminate();
      worker = undefined;
    };
  } catch {
    worker = null;
  }
  return worker;
}

function hashInWorker(blob: Blob): Promise<string> {
  const w = getWorker();
  if (!w) return Promise.reject(new Error('no worker'));
  const id = ++seq;
  return new Promise<string>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    w.postMessage({ id, blob });
  });
}

export async function hashBlob(blob: Blob): Promise<string> {
  if (blob.size <= NATIVE_HASH_MAX || typeof Worker === 'undefined') return fileId(blob);
  try {
    return await hashInWorker(blob);
  } catch {
    return fileId(blob);
  }
}
