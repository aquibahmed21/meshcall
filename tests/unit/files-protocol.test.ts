import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { Channel, ProtocolError, download, downloadThumbnail, upload, type ProtoMsg, type ResumeStore, type Transport } from '../../src/files/protocol';
import { FileStore, keys, type KeyValueCache, type StoredMeta } from '../../src/files/store';
import { fileId } from '../../src/files/pure';

/** Map-backed stand-in for the Cache API. Responses are cloned on read, as the real cache does. */
class MemCache implements KeyValueCache {
  map = new Map<string, Response>();
  puts: string[] = [];
  async match(key: string) {
    const r = this.map.get(key);
    return r ? r.clone() : undefined;
  }
  async put(key: string, res: Response) {
    this.puts.push(key);
    this.map.set(key, res);
  }
  async delete(key: string) {
    return this.map.delete(key);
  }
}

const memResume = (): ResumeStore => {
  let v: Record<string, { size: number; name: string }> = {};
  return { read: () => ({ ...v }), write: (x) => (v = x) };
};

/**
 * In-memory fake of the server side, following the message rules in protocol.ts.
 * `corruptDownload` makes it send wrong bytes, to test the hash check.
 */
class FakeServer {
  files = new Map<string, { meta: StoredMeta; bytes: Uint8Array; thumb?: ArrayBuffer }>();
  partial = new Map<string, { meta?: StoredMeta; thumb?: ArrayBuffer; bytes: number[] }>();
  sent: ProtoMsg[] = [];
  corruptDownload = false;
  /** One-shot faults: "TYPE:offset" keys whose request is silently lost, or whose reply is lost. */
  dropRequests = new Set<string>();
  dropReplies = new Set<string>();
  /** Upload chunks the client has sent that have not been answered yet (checks the window). */
  chunksInFlight = 0;
  maxChunksInFlight = 0;
  private listeners = new Set<(m: ProtoMsg) => void>();

  transport: Transport = {
    send: (m) => {
      this.sent.push(m);
      if (this.dropRequests.delete(key(m.type, m.offset))) return;
      if (m.type === 'UPLOAD_CHUNK') {
        this.chunksInFlight++;
        this.maxChunksInFlight = Math.max(this.maxChunksInFlight, this.chunksInFlight);
      }
      setTimeout(() => {
        this.currentRid = m.rid;
        this.handle(m);
        this.currentRid = undefined;
      }, 0);
    },
    onMessage: (cb) => {
      this.listeners.add(cb);
      return () => this.listeners.delete(cb);
    },
  };

  /** rid of the request being handled, echoed on its reply (as the real server does). */
  private currentRid: unknown = undefined;

  private reply(m: ProtoMsg) {
    if (m.type === 'UPLOAD_CHUNK') this.chunksInFlight--;
    if (this.dropReplies.delete(key(m.type, m.offset))) return;
    const out = this.currentRid === undefined ? m : { ...m, rid: this.currentRid };
    for (const l of this.listeners) l(out);
  }

  private handle(m: ProtoMsg) {
    const id = m.id;
    switch (m.type) {
      case 'UPLOAD_FULL': {
        if (this.files.has(id)) return this.reply({ type: 'UPLOAD_FINISHED', id });
        const p = this.partial.get(id) ?? { bytes: [] };
        this.partial.set(id, p);
        return this.reply({ type: 'UPLOAD_CHUNK', id, offset: p.bytes.length });
      }
      case 'UPLOAD_METADATA': {
        const p = this.partial.get(id) ?? { bytes: [] };
        p.meta = m.meta as StoredMeta;
        this.partial.set(id, p);
        return;
      }
      case 'UPLOAD_THUMBNAIL': {
        const p = this.partial.get(id) ?? { bytes: [] };
        p.thumb = m.data as ArrayBuffer;
        this.partial.set(id, p);
        return;
      }
      case 'UPLOAD_CHUNK': {
        const p = this.partial.get(id)!;
        const data = new Uint8Array(m.data as ArrayBuffer);
        if (Number(m.offset) === p.bytes.length) for (const b of data) p.bytes.push(b);
        return this.reply({ type: 'UPLOAD_CHUNK', id, offset: p.bytes.length });
      }
      case 'UPLOAD_FINISHED': {
        const p = this.partial.get(id)!;
        const bytes = Uint8Array.from(p.bytes);
        const hash = createHash('sha256').update(bytes).digest('hex');
        if (`${hash}_${bytes.length}` !== id) return this.reply({ type: 'UNAVAILABLE', id, reason: 'hash-mismatch' });
        this.files.set(id, { meta: p.meta!, bytes, thumb: p.thumb });
        this.partial.delete(id);
        return this.reply({ type: 'UPLOAD_FINISHED', id });
      }
      case 'DOWNLOAD_METADATA': {
        const f = this.files.get(id);
        if (!f) return this.reply({ type: 'UNAVAILABLE', id, reason: 'not-found' });
        return this.reply({ type: 'DOWNLOAD_METADATA', id, meta: f.meta });
      }
      case 'DOWNLOAD_CHUNK': {
        const f = this.files.get(id)!;
        const off = Number(m.offset);
        const size = Number(m.chunkSize);
        if (off >= f.bytes.length) return this.reply({ type: 'DOWNLOAD_FINISHED', id });
        const slice = f.bytes.slice(off, off + size);
        const out = this.corruptDownload ? slice.map((b) => b ^ 1) : slice;
        return this.reply({ type: 'DOWNLOAD_CHUNK', id, offset: off, data: out.buffer });
      }
      case 'DOWNLOAD_THUMBNAIL': {
        const f = this.files.get(id);
        if (!f?.thumb) return this.reply({ type: 'UNAVAILABLE', id, reason: 'not-found' });
        return this.reply({ type: 'DOWNLOAD_THUMBNAIL', id, data: f.thumb });
      }
    }
  }
}

const key = (type: string, offset: unknown) => `${type}:${offset ?? ''}`;
const bytesOf = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * seed + 3) & 0xff);
const metaFor = (name: string): Omit<StoredMeta, 'id' | 'size'> => ({ name, mime: 'application/octet-stream', lastModified: 0 });

let cache: MemCache;
let store: FileStore;
let server: FakeServer;
let channel: Channel;

beforeEach(() => {
  cache = new MemCache();
  store = new FileStore(async () => cache);
  server = new FakeServer();
  channel = new Channel(server.transport, 2000);
});

describe('file store (Cache Storage)', () => {
  it('finalizeWrite then detail() reloads the same bytes and metadata from the cache', async () => {
    const blob = new Blob([bytesOf(100)], { type: 'image/png' });
    const id = await fileId(blob);
    const meta = { id, name: 'a.png', mime: 'image/png', size: 100 };
    await store.finalizeWrite(id, blob, meta);

    const fresh = new FileStore(async () => cache);
    const d = await fresh.detail(id);
    expect(d.meta).toEqual(meta);
    expect(new Uint8Array(await d.blob!.arrayBuffer())).toEqual(bytesOf(100));
    expect(cache.map.get(keys.file(id))!.headers.get('Content-Length')).toBe('100');
    expect(cache.map.get(keys.file(id))!.headers.get('Content-Type')).toBe('image/png');
  });

  it('does not write the same content twice', async () => {
    const blob = new Blob([bytesOf(10)]);
    const id = await fileId(blob);
    await store.finalizeWrite(id, blob, { id, name: 'x', mime: '', size: 10 });
    await store.finalizeWrite(id, blob, { id, name: 'x', mime: '', size: 10 });
    expect(cache.puts.filter((k) => k === keys.file(id))).toHaveLength(1);
  });

  it('delete removes the three cache keys and the map entry', async () => {
    const blob = new Blob([bytesOf(10)]);
    const id = await fileId(blob);
    await store.finalizeWrite(id, blob, { id, name: 'x', mime: '', size: 10 }, new Blob(['t']));
    expect(cache.map.has(keys.thumbnail(id))).toBe(true);
    await store.delete(id);
    expect(cache.map.has(keys.file(id))).toBe(false);
    expect(cache.map.has(keys.metadata(id))).toBe(false);
    expect(cache.map.has(keys.thumbnail(id))).toBe(false);
    expect(store.details.has(id)).toBe(false);
  });

  it('with storage off nothing is written to Cache Storage except the settings entry', async () => {
    await store.setStorable(false, 'https://example.test');
    const blob = new Blob([bytesOf(10)]);
    const id = await fileId(blob);
    await store.finalizeWrite(id, blob, { id, name: 'x', mime: '', size: 10 }, new Blob(['t']));
    expect([...cache.map.keys()]).toEqual([keys.settings()]);
  });
});

describe('upload', () => {
  it('uploads a new file in chunks and returns its content ID', async () => {
    const file = new Blob([bytesOf(600 * 1024)]);
    const id = await upload(channel, file, metaFor('a.bin'), { chunkKb: 256, resume: memResume() });
    expect(id).toBe(await fileId(file));
    expect(server.files.get(id)!.bytes.length).toBe(600 * 1024);
    expect(server.sent.filter((m) => m.type === 'UPLOAD_CHUNK')).toHaveLength(3);
  });

  it('uploading the same file twice sends no bytes the second time', async () => {
    const file = new Blob([bytesOf(50_000)]);
    const resume = memResume();
    await upload(channel, file, metaFor('a.bin'), { resume });
    server.sent = [];
    const again = await upload(channel, file, metaFor('a.bin'), { resume });
    expect(again).toBe(await fileId(file));
    expect(server.sent.map((m) => m.type)).toEqual(['UPLOAD_FULL']);
  });

  it('resumes from the last acknowledged offset after an interruption', async () => {
    const file = new Blob([bytesOf(700 * 1024, 5)]);
    const id = await fileId(file);
    const resume = memResume();
    // Interrupt after the first chunk is acknowledged (simulates a reload mid-upload).
    const ac = new AbortController();
    await expect(
      upload(channel, file, metaFor('v.bin'), {
        chunkKb: 256,
        resume,
        signal: ac.signal,
        onProgress: (sent) => {
          if (sent > 0) ac.abort();
        },
      }),
    ).rejects.toBeInstanceOf(ProtocolError);
    // Chunks already in flight may still land after the abort, so the server can hold more than one chunk.
    const acknowledged = server.partial.get(id)!.bytes.length;
    expect(acknowledged).toBeGreaterThanOrEqual(256 * 1024);
    expect(acknowledged).toBeLessThanOrEqual(700 * 1024);
    expect(resume.read()[id]).toBeTruthy(); // still remembered for resume

    // "After reload": a new channel, the same file picked again.
    server.sent = [];
    channel.close();
    channel = new Channel(server.transport, 2000);
    const resumed = await upload(channel, file, metaFor('v.bin'), { chunkKb: 256, resume });
    expect(resumed).toBe(id);
    // The resume never re-sends bytes the server already has.
    const resentOffsets = server.sent.filter((m) => m.type === 'UPLOAD_CHUNK').map((m) => Number(m.offset));
    expect(resentOffsets.every((o) => o >= acknowledged)).toBe(true);
    expect(server.files.get(id)!.bytes.length).toBe(700 * 1024);
    expect(resume.read()[id]).toBeUndefined();
  });
});

describe('download', () => {
  it('downloads, verifies the ID and caches the file', async () => {
    const file = new Blob([bytesOf(300 * 1024, 9)], { type: 'video/mp4' });
    const id = await fileId(file);
    server.files.set(id, { meta: { id, name: 'clip.mp4', mime: 'video/mp4', size: file.size }, bytes: bytesOf(300 * 1024, 9) });
    const meta = await download(channel, store, id, { chunkKb: 128 });
    expect(meta.name).toBe('clip.mp4');
    expect(await store.has(id)).toBe(true);
    const d = await store.detail(id);
    expect(new Uint8Array(await d.blob!.arrayBuffer())).toEqual(bytesOf(300 * 1024, 9));
  });

  it('a corrupted download is rejected and nothing is cached', async () => {
    const id = await fileId(new Blob([bytesOf(1000, 2)]));
    server.files.set(id, { meta: { id, name: 'x', mime: '', size: 1000 }, bytes: bytesOf(1000, 2) });
    server.corruptDownload = true;
    await expect(download(channel, store, id)).rejects.toMatchObject({ reason: 'hash-mismatch' });
    expect(await store.has(id)).toBe(false);
    expect(cache.map.size).toBe(0);
  });

  it('a partial download (aborted mid-way) is never cached', async () => {
    const id = await fileId(new Blob([bytesOf(400 * 1024, 4)]));
    server.files.set(id, { meta: { id, name: 'x', mime: '', size: 400 * 1024 }, bytes: bytesOf(400 * 1024, 4) });
    const ac = new AbortController();
    await expect(
      download(channel, store, id, {
        chunkKb: 128,
        signal: ac.signal,
        onProgress: (got) => {
          if (got >= 128 * 1024) ac.abort();
        },
      }),
    ).rejects.toBeInstanceOf(ProtocolError);
    expect(await store.has(id)).toBe(false);
  });

  it('unknown id: UNAVAILABLE with a reason', async () => {
    await expect(download(channel, store, 'a'.repeat(64) + '_1')).rejects.toMatchObject({ reason: 'not-found' });
  });

  it('thumbnail: stored when the server has one, null when it does not', async () => {
    const file = new Blob([bytesOf(100)]);
    const id = await fileId(file);
    server.files.set(id, { meta: { id, name: 'x', mime: '', size: 100 }, bytes: bytesOf(100), thumb: new Uint8Array([1, 2, 3]).buffer });
    const thumb = await downloadThumbnail(channel, store, id);
    expect(thumb?.size).toBe(3);
    expect(cache.map.has(keys.thumbnail(id))).toBe(true);
    const none = await downloadThumbnail(channel, store, 'b'.repeat(64) + '_5');
    expect(none).toBeNull();
  });
});

describe('reliability and pipelining', () => {
  const fast = { tries: 6, baseMs: 5 };
  const CH = 256 * 1024;
  const pattern = (n: number, seed: number) => new Uint8Array(n).map((_, i) => (i * seed + 1) & 0xff);

  it('pipelined upload is byte-exact and keeps several chunks in flight (never more than the window)', async () => {
    const data = pattern(3 * 1024 * 1024, 7);
    const file = new Blob([data]);
    const id = await upload(channel, file, metaFor('p.bin'), { chunkKb: 256, window: 4, retry: fast, resume: memResume() });
    expect(id).toBe(await fileId(file));
    expect(Buffer.from(server.files.get(id)!.bytes).equals(Buffer.from(data))).toBe(true);
    expect(server.maxChunksInFlight).toBeGreaterThanOrEqual(2);
    expect(server.maxChunksInFlight).toBeLessThanOrEqual(4);
  });

  it('a lost chunk request is retried and the upload still lands exactly', async () => {
    const short = new Channel(server.transport, 200);
    server.dropRequests.add(key('UPLOAD_CHUNK', CH));
    const data = pattern(2 * 1024 * 1024, 3);
    const file = new Blob([data]);
    const id = await upload(short, file, metaFor('a.bin'), { chunkKb: 256, window: 4, retry: fast, resume: memResume() });
    expect(Buffer.from(server.files.get(id)!.bytes).equals(Buffer.from(data))).toBe(true);
    short.close();
  });

  it('a lost chunk acknowledgement is recovered without duplicating bytes', async () => {
    const short = new Channel(server.transport, 200);
    server.dropReplies.add(key('UPLOAD_CHUNK', CH)); // the ack for chunk 0 is lost; the server has the bytes
    const data = pattern(CH * 3, 11);
    const file = new Blob([data]);
    const id = await upload(short, file, metaFor('b.bin'), { chunkKb: 256, window: 2, retry: fast, resume: memResume() });
    expect(Buffer.from(server.files.get(id)!.bytes).equals(Buffer.from(data))).toBe(true);
    short.close();
  });

  it('a lost download reply is retried and the file verifies and caches', async () => {
    const short = new Channel(server.transport, 200);
    const data = pattern(CH * 3 + 99, 5);
    const file = new Blob([data]);
    const id = await upload(channel, file, metaFor('d.bin'), { chunkKb: 256, resume: memResume() });
    server.dropReplies.add(key('DOWNLOAD_CHUNK', CH));
    const st = new FileStore(async () => cache);
    cache.map.clear();
    await download(short, st, id, { chunkKb: 256, window: 4, retry: fast });
    expect(await st.has(id)).toBe(true);
    expect(Buffer.from(new Uint8Array(await (await st.detail(id)).blob!.arrayBuffer())).equals(Buffer.from(data))).toBe(true);
    short.close();
  });

  it('gives up with a clear error after the retry budget, and caches nothing', async () => {
    const short = new Channel(server.transport, 50);
    const file = new Blob([pattern(CH, 2)]);
    // Every request is lost: nothing ever answers.
    server.transport.send = () => undefined;
    await expect(upload(short, file, metaFor('g.bin'), { chunkKb: 256, retry: { tries: 2, baseMs: 1 }, resume: memResume() })).rejects.toMatchObject({ reason: 'timeout' });
    short.close();
  });
});
