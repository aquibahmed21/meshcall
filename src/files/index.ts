/**
 * Public API for shared files, used by the UI:
 *   Files.upload(file, onProgress) -> id          (dedupes by content; resumes after reload)
 *   Files.url(id, {thumbnail, download}) -> URL   (works in <img>, <video>, <audio>, links)
 *   Files.getMetadata(id)                          (from the local store)
 *   Files.delete(id)                               (local copy only)
 *
 * configureFiles() must run once with the server base, the auth token and the storage setting.
 * attachFileBridge() must run once in the page: it answers the service worker when a /files/ URL
 * misses the cache.
 *
 * Not built yet (build-order steps 5 and 6 of the spec): browser thumbnail generation, Files.preview,
 * and UI wiring. The `profile` option of Files.url is not implemented.
 */
import { io, type Socket } from 'socket.io-client';
import { Channel, DEFAULT_CHUNK_KB, download, downloadThumbnail, socketTransport, upload, type SocketLike } from './protocol';
import { sanitizeName } from './pure';
import { hashBlob } from './hash';
import { FileStore, type StoredMeta } from './store';

export interface FilesConfig {
  /** Server base URL, e.g. https://example.test (no trailing slash needed). */
  base: string;
  /** Returns the current auth token; called when the connection is opened. */
  token: () => string | null;
  /** false: nothing is cached; the worker passes requests straight to the server. */
  storable: boolean;
  chunkKb?: number;
  /** Server folder for this app's files: 'voip' (MeshCall) or 'family'. Default 'voip'. */
  project?: string;
}

const project = () => cfg?.project ?? 'voip';

export const store = new FileStore();

let cfg: FilesConfig | null = null;
let socket: Socket | null = null;
let channel: Channel | null = null;

export async function configureFiles(next: FilesConfig): Promise<void> {
  cfg = next;
  socket?.close();
  socket = null;
  channel?.close();
  channel = null;
  await store.setStorable(next.storable, next.base);
}

function getChannel(): Channel {
  if (!cfg) throw new Error('files not configured');
  if (!channel) {
    socket = io(cfg.base, {
      path: '/files-io',
      auth: { token: cfg.token(), project: project() },
      transports: ['websocket', 'polling'],
    });
    channel = new Channel(socketTransport(socket as unknown as SocketLike));
  }
  return channel;
}

function chunkKb(): number {
  return cfg?.chunkKb ?? DEFAULT_CHUNK_KB;
}

export const Files = {
  /**
   * Hash the file, keep a local copy (when storage is on), and upload it. If the server already
   * has these bytes nothing is sent. If an earlier upload was interrupted, it resumes from the
   * server's offset.
   */
  async upload(file: File, onProgress?: (sent: number, total: number) => void): Promise<string> {
    const id = await hashBlob(file);
    const name = sanitizeName(file.name);
    const mime = file.type || 'application/octet-stream';
    const meta: StoredMeta = { id, name, mime, size: file.size, originalSize: file.size, lastModified: file.lastModified };
    await store.finalizeWrite(id, file, meta);
    await upload(getChannel(), file, { name, mime, originalSize: file.size, lastModified: file.lastModified }, { id, chunkKb: chunkKb(), onProgress });
    return id;
  },

  /** A URL on this app's origin. The service worker answers it from the cache, or fetches on a miss. */
  url(id: string, opts: { thumbnail?: boolean; download?: boolean } = {}): string {
    const u = new URL(`files/${id}`, document.baseURI);
    u.searchParams.set('project', project());
    if (opts.thumbnail) u.searchParams.set('t', '');
    if (opts.download) u.searchParams.set('download', '');
    if (!store.isStorable() && cfg) {
      // Storage off: the worker forwards the query. Send the token in the URL so <img>/<video> work.
      const token = cfg.token();
      if (token) u.searchParams.set('token', token);
    }
    return u.toString();
  },

  async getMetadata(id: string): Promise<StoredMeta | null> {
    const d = await store.detail(id);
    return d.meta;
  },

  /** Removes the local copy (the three cache keys and the in-memory entry). The server copy stays. */
  async delete(id: string): Promise<void> {
    await store.delete(id);
  },
};

/**
 * Page side of the worker's miss handling. The worker sends { type: 'files:fetch', id, kind } with a
 * MessageChannel port and waits up to 4.5 s for { ok }.
 */
export function attachFileBridge(): void {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;
  navigator.serviceWorker.addEventListener('message', async (event) => {
    const data = event.data as { type?: string; id?: string; kind?: 'file' | 'thumb' } | undefined;
    const port = event.ports?.[0];
    if (!data || data.type !== 'files:fetch' || !port || !data.id || !cfg) return;
    try {
      if (data.kind === 'thumb') {
        const t = await downloadThumbnail(getChannel(), store, data.id);
        port.postMessage({ ok: t !== null });
      } else {
        await download(getChannel(), store, data.id, { chunkKb: chunkKb() });
        port.postMessage({ ok: true });
      }
    } catch {
      port.postMessage({ ok: false });
    }
  });
}
