/**
 * Chunked upload/download protocol, transport-agnostic.
 *
 * Every message is { type, id, ...fields }. Binary data is an ArrayBuffer in `data`.
 * The Socket.IO namespace in 02-express-server/modules/files.js speaks the same messages.
 *
 * Upload:
 *   client UPLOAD_FULL {id,size}          server: UPLOAD_FINISHED (already have it: dedupe, no bytes)
 *                                                 or UPLOAD_CHUNK {offset} (where to resume from)
 *   client UPLOAD_METADATA {meta}         at offset 0 only
 *   client UPLOAD_THUMBNAIL {data}        at offset 0 only, optional
 *   client UPLOAD_CHUNK {offset,data}     server: UPLOAD_CHUNK {offset: next byte it has}
 *   client UPLOAD_FINISHED                server verifies the hash: UPLOAD_FINISHED, or UNAVAILABLE
 *
 * Download:
 *   client DOWNLOAD_METADATA              server: DOWNLOAD_METADATA {meta} or UNAVAILABLE
 *   client DOWNLOAD_CHUNK {offset,chunkSize}  server: DOWNLOAD_CHUNK {offset,data}, or
 *                                         DOWNLOAD_FINISHED when the offset is at or past the end
 *   client DOWNLOAD_THUMBNAIL             server: DOWNLOAD_THUMBNAIL {data} or UNAVAILABLE
 *
 * Reliability:
 *   - Every request is idempotent on the server, so a request that timed out can be sent again.
 *     Only timeouts and disconnects are retried; a server UNAVAILABLE is final.
 *   - Uploads keep a window of chunks in flight. The server accepts only the offset it expects and
 *     always answers with the offset it has. So a lost or duplicated chunk makes the client rewind
 *     to the server's offset; the server's bytes are never corrupted.
 *   - Downloads keep a window of chunk requests in flight and assemble them in order.
 *   - A download is written to the store only after its content ID matches the requested ID.
 */
import { fileId } from './pure';
import { hashBlob } from './hash';
import type { FileStore, StoredMeta } from './store';

export const MSG = {
  UPLOAD_FULL: 'UPLOAD_FULL',
  UPLOAD_METADATA: 'UPLOAD_METADATA',
  UPLOAD_THUMBNAIL: 'UPLOAD_THUMBNAIL',
  UPLOAD_CHUNK: 'UPLOAD_CHUNK',
  UPLOAD_FINISHED: 'UPLOAD_FINISHED',
  DOWNLOAD_CHUNK: 'DOWNLOAD_CHUNK',
  DOWNLOAD_METADATA: 'DOWNLOAD_METADATA',
  DOWNLOAD_THUMBNAIL: 'DOWNLOAD_THUMBNAIL',
  DOWNLOAD_FINISHED: 'DOWNLOAD_FINISHED',
  UNAVAILABLE: 'UNAVAILABLE',
} as const;

export type UnavailableReason =
  | 'not-found'
  | 'too-large'
  | 'hash-mismatch'
  | 'unauthorized'
  | 'bad-request'
  | 'timeout'
  | 'disconnected'
  | 'closed';

export interface ProtoMsg {
  type: string;
  id: string;
  [field: string]: unknown;
}

/** Minimal Socket.IO-like surface, so tests can pass a fake. */
export interface Transport {
  send(msg: ProtoMsg): void;
  /** Subscribe to incoming messages. Returns the unsubscribe function. */
  onMessage(cb: (msg: ProtoMsg) => void): () => void;
}

export class ProtocolError extends Error {
  constructor(readonly reason: UnavailableReason | string, message?: string) {
    super(message ?? reason);
  }
}

export const REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_CHUNK_KB = 256;
/** Chunks in flight at once. 4 × 256 KB keeps a relayed phone link busy without a large memory cost. */
export const DEFAULT_WINDOW = 4;

export interface RetryPolicy {
  /** Total attempts, including the first. */
  tries: number;
  /** Delay before the second attempt; doubles each time. */
  baseMs: number;
}
export const DEFAULT_RETRY: RetryPolicy = { tries: 5, baseMs: 500 };

const isRetryable = (e: unknown) => e instanceof ProtocolError && (e.reason === 'timeout' || e.reason === 'disconnected');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Where interrupted uploads are remembered. Default: localStorage. */
export interface ResumeStore {
  read(): Record<string, { size: number; name: string }>;
  write(v: Record<string, { size: number; name: string }>): void;
}

export const localResumeStore: ResumeStore = {
  read() {
    try {
      return JSON.parse(localStorage.getItem('files:uploads') || '{}') || {};
    } catch {
      return {};
    }
  },
  write(v) {
    try {
      localStorage.setItem('files:uploads', JSON.stringify(v));
    } catch {
      /* storage blocked: resume only works within this page session */
    }
  },
};

interface Waiter {
  id: string;
  rid: number;
  accept: string[];
  resolve: (m: ProtoMsg) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Request/reply on top of a Transport. Replies are matched by type and id. */
export class Channel {
  private waiters = new Set<Waiter>();
  private off: () => void;
  private closed = false;
  private seq = 0;

  constructor(private transport: Transport, private timeoutMs = REQUEST_TIMEOUT_MS) {
    this.off = transport.onMessage((m) => this.dispatch(m));
  }

  close(): void {
    this.closed = true;
    this.off();
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.reject(new ProtocolError('closed'));
    }
    this.waiters.clear();
  }

  /**
   * Send one message and wait for its reply. Each request carries a request id (rid) that the server
   * echoes, so several requests for the same file can be in flight and each gets its own reply.
   */
  request(msg: ProtoMsg, accept: string[]): Promise<ProtoMsg> {
    if (this.closed) return Promise.reject(new ProtocolError('closed'));
    const rid = ++this.seq;
    return new Promise<ProtoMsg>((resolve, reject) => {
      const waiter: Waiter = {
        id: msg.id,
        rid,
        accept: [...accept, MSG.UNAVAILABLE],
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new ProtocolError('timeout', `no reply to ${msg.type}`));
        }, this.timeoutMs),
      };
      this.waiters.add(waiter);
      this.transport.send({ ...msg, rid });
    });
  }

  /**
   * request() with retries on timeout or disconnect. Safe because every request is idempotent:
   * the server answers with its current state, so a repeat cannot duplicate or corrupt data.
   */
  async requestRetry(msg: ProtoMsg, accept: string[], policy: RetryPolicy = DEFAULT_RETRY): Promise<ProtoMsg> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.request(msg, accept);
      } catch (e) {
        if (!isRetryable(e) || attempt >= policy.tries) throw e;
        await sleep(policy.baseMs * 2 ** (attempt - 1));
      }
    }
  }

  /** Send without waiting (uploads: the server's ack comes back as its own message). */
  send(msg: ProtoMsg): void {
    this.transport.send(msg);
  }

  private dispatch(m: ProtoMsg): void {
    for (const w of this.waiters) {
      if (w.id !== m.id || w.rid !== m.rid || !w.accept.includes(m.type)) continue;
      clearTimeout(w.timer);
      this.waiters.delete(w);
      if (m.type === MSG.UNAVAILABLE) w.reject(new ProtocolError(String(m.reason ?? 'not-found')));
      else w.resolve(m);
      return;
    }
  }
}

export interface UploadOptions {
  chunkKb?: number;
  /** Chunks in flight at once. */
  window?: number;
  retry?: RetryPolicy;
  thumbnail?: Blob;
  onProgress?: (sent: number, total: number) => void;
  resume?: ResumeStore;
  /** Precomputed content ID (use hashBlob so a large file is hashed off the main thread). */
  id?: string;
  signal?: AbortSignal;
}

/**
 * Upload a file. Resolves with its content ID. If the server already has the bytes it resolves
 * without sending any. If the upload was interrupted, it resumes from the server's offset.
 */
export async function upload(channel: Channel, file: Blob, meta: Omit<StoredMeta, 'id' | 'size'>, opts: UploadOptions = {}): Promise<string> {
  const id = opts.id ?? (await fileId(file));
  const size = file.size;
  const chunk = Math.max(1, opts.chunkKb ?? DEFAULT_CHUNK_KB) * 1024;
  const retry = opts.retry ?? DEFAULT_RETRY;
  const resume = opts.resume ?? localResumeStore;
  const remember = (on: boolean) => {
    const all = resume.read();
    if (on) all[id] = { size, name: meta.name };
    else delete all[id];
    resume.write(all);
  };

  remember(true);
  const first = await channel.requestRetry({ type: MSG.UPLOAD_FULL, id, size }, [MSG.UPLOAD_FINISHED, MSG.UPLOAD_CHUNK], retry);
  if (first.type === MSG.UPLOAD_FINISHED) {
    remember(false);
    opts.onProgress?.(size, size);
    return id;
  }

  const start = Number(first.offset) || 0;
  if (start === 0) {
    channel.send({ type: MSG.UPLOAD_METADATA, id, meta: { ...meta, id, size } });
    if (opts.thumbnail) channel.send({ type: MSG.UPLOAD_THUMBNAIL, id, data: await opts.thumbnail.arrayBuffer() });
  }

  await sendChunks(channel, file, id, start, { chunk, window: opts.window ?? DEFAULT_WINDOW, retry, onProgress: opts.onProgress, signal: opts.signal });

  const done = await channel.requestRetry({ type: MSG.UPLOAD_FINISHED, id }, [MSG.UPLOAD_FINISHED], retry);
  if (done.type !== MSG.UPLOAD_FINISHED) throw new ProtocolError('bad-request');
  remember(false);
  return id;
}

interface ChunkOpts {
  chunk: number;
  window: number;
  retry: RetryPolicy;
  onProgress?: (sent: number, total: number) => void;
  signal?: AbortSignal;
}

/**
 * The pipelined send loop. `done` is the offset the server has confirmed; `sendPos` is where the next
 * chunk starts. Each ack either confirms its chunk (the server now has exactly off+len bytes) or
 * reports a different offset: then the window is discarded (epoch bump) and sending restarts from
 * the server's offset. Acks from an older epoch are ignored.
 */
async function sendChunks(channel: Channel, file: Blob, id: string, start: number, o: ChunkOpts): Promise<void> {
  const size = file.size;
  let done = start;
  let sendPos = start;
  let epoch = 0;
  let stopped = false;
  let failure: unknown = undefined;
  const inflight = new Set<Promise<void>>();

  const launch = (off: number) => {
    const len = Math.min(o.chunk, size - off);
    const myEpoch = epoch;
    const p: Promise<void> = (async () => {
      const data = await file.slice(off, off + len).arrayBuffer();
      if (stopped) return;
      const ack = await channel.requestRetry({ type: MSG.UPLOAD_CHUNK, id, offset: off, data }, [MSG.UPLOAD_CHUNK], o.retry);
      if (stopped || myEpoch !== epoch) return;
      const next = Number(ack.offset);
      if (!Number.isInteger(next) || next < 0 || next > size) throw new ProtocolError('bad-request', 'bad offset from server');
      if (next === off + len) {
        if (next > done) done = next;
      } else {
        epoch++;
        sendPos = next;
        done = next;
      }
      o.onProgress?.(done, size);
    })()
      .catch((e: unknown) => {
        failure ??= e;
      })
      .finally(() => inflight.delete(p));
    inflight.add(p);
  };

  try {
    while (done < size) {
      if (failure !== undefined) throw failure;
      if (o.signal?.aborted) throw new ProtocolError('closed', 'upload aborted');
      // Nothing in flight, but the server is behind what we sent: restart from its offset.
      if (inflight.size === 0 && sendPos >= size) {
        epoch++;
        sendPos = done;
      }
      while (inflight.size < o.window && sendPos < size) {
        const off = sendPos;
        sendPos += Math.min(o.chunk, size - off);
        launch(off);
      }
      if (inflight.size) await Promise.race([...inflight]);
    }
    if (failure !== undefined) throw failure;
  } finally {
    stopped = true;
    await Promise.allSettled([...inflight]);
  }
}

export interface DownloadOptions {
  chunkKb?: number;
  window?: number;
  retry?: RetryPolicy;
  onProgress?: (received: number, total: number) => void;
  signal?: AbortSignal;
}

/**
 * Download a file into the store. Nothing is written until every byte has arrived and the
 * content ID matches the requested ID. A partial file is never cached.
 */
export async function download(channel: Channel, store: FileStore, id: string, opts: DownloadOptions = {}): Promise<StoredMeta> {
  const cached = await store.detail(id);
  if (cached.blob && cached.meta) return cached.meta;

  const retry = opts.retry ?? DEFAULT_RETRY;
  const metaReply = await channel.requestRetry({ type: MSG.DOWNLOAD_METADATA, id }, [MSG.DOWNLOAD_METADATA], retry);
  const meta = metaReply.meta as StoredMeta;
  if (!meta || typeof meta.size !== 'number' || !Number.isSafeInteger(meta.size) || meta.size < 0) {
    throw new ProtocolError('bad-request', 'bad metadata');
  }

  const chunk = Math.max(1, opts.chunkKb ?? DEFAULT_CHUNK_KB) * 1024;
  const parts = await fetchChunks(channel, id, meta.size, { chunk, window: opts.window ?? DEFAULT_WINDOW, retry, onProgress: opts.onProgress, signal: opts.signal });

  const blob = new Blob(parts, { type: meta.mime || 'application/octet-stream' });
  if ((await hashBlob(blob)) !== id) throw new ProtocolError('hash-mismatch');
  await store.finalizeWrite(id, blob, meta);
  return meta;
}

/** Request every chunk with a window in flight; returns the chunks in order, each length checked. */
async function fetchChunks(channel: Channel, id: string, size: number, o: ChunkOpts): Promise<ArrayBuffer[]> {
  const count = Math.ceil(size / o.chunk);
  const parts: ArrayBuffer[] = new Array(count);
  let nextIndex = 0;
  let received = 0;
  let failed = false;

  const worker = async () => {
    while (nextIndex < count && !failed) {
      const i = nextIndex++;
      if (o.signal?.aborted) throw new ProtocolError('closed', 'download aborted');
      const off = i * o.chunk;
      const len = Math.min(o.chunk, size - off);
      const reply = await channel.requestRetry({ type: MSG.DOWNLOAD_CHUNK, id, offset: off, chunkSize: o.chunk }, [MSG.DOWNLOAD_CHUNK, MSG.DOWNLOAD_FINISHED], o.retry);
      if (o.signal?.aborted) throw new ProtocolError('closed', 'download aborted');
      if (reply.type !== MSG.DOWNLOAD_CHUNK || Number(reply.offset) !== off) throw new ProtocolError('bad-request', 'unexpected chunk reply');
      const data = await toArrayBuffer(reply.data);
      if (data.byteLength !== len) throw new ProtocolError('bad-request', 'wrong chunk length');
      parts[i] = data;
      received += len;
      o.onProgress?.(received, size);
    }
  };

  await Promise.all(Array.from({ length: Math.min(o.window, count) }, () => worker().catch((e) => { failed = true; throw e; })));
  return parts;
}

/**
 * Binary frames arrive as different types depending on the runtime: ArrayBuffer in browsers,
 * Buffer or Uint8Array in Node, sometimes Blob. Normalise to an ArrayBuffer.
 */
export async function toArrayBuffer(data: unknown): Promise<ArrayBuffer> {
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.arrayBuffer();
  throw new ProtocolError('bad-request', 'unexpected binary payload');
}

/** Thumbnail from the server. Returns null when the server has none (the caller shows an icon). */
export async function downloadThumbnail(channel: Channel, store: FileStore, id: string): Promise<Blob | null> {
  try {
    const reply = await channel.requestRetry({ type: MSG.DOWNLOAD_THUMBNAIL, id }, [MSG.DOWNLOAD_THUMBNAIL]);
    const blob = new Blob([await toArrayBuffer(reply.data)], { type: 'image/jpeg' });
    await store.putThumbnail(id, blob);
    return blob;
  } catch {
    return null;
  }
}

/** Socket.IO adapter: one event name "files:msg" carries every message. */
export interface SocketLike {
  emit(event: string, ...args: unknown[]): unknown;
  on(event: string, cb: (...args: unknown[]) => void): unknown;
  off(event: string, cb: (...args: unknown[]) => void): unknown;
}

export function socketTransport(socket: SocketLike): Transport {
  return {
    send: (msg) => socket.emit('files:msg', msg),
    onMessage(cb) {
      const handler = (m: unknown) => cb(m as ProtoMsg);
      socket.on('files:msg', handler);
      return () => socket.off('files:msg', handler);
    },
  };
}
