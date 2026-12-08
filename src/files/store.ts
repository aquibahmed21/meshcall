/**
 * Local file store on Cache Storage.
 *
 * Keys (inside the cache named CACHE_NAME, which deliberately does NOT start with "meshcall-"
 * because public/sw.js deletes every "meshcall-*" cache on activate):
 *   files/<id>            the bytes, as a Response with Content-Type and Content-Length
 *   files/<id>_metadata   FileMeta as JSON
 *   files/<id>_thumbnail  the thumbnail bytes
 *   files/_settings       {storable, base}, read by the service worker
 *
 * Memory: a Map id -> FileDetail. A FileDetail loads from the cache on first use (execute()).
 * Storage off: nothing is written to the cache; reads come from the server only.
 */
import type { FileMeta } from '../types/signaling';

/** Stored metadata: the shared FileMeta plus what the file store needs for display and seeking. */
export type StoredMeta = FileMeta & { originalSize?: number; lastModified?: number; duration?: number };

export const CACHE_NAME = 'files_cache';

/** The subset of the Cache API the store uses. The real `Cache` satisfies it; tests pass a Map-backed fake. */
export interface KeyValueCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, res: Response): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export const keys = {
  file: (id: string) => `files/${id}`,
  metadata: (id: string) => `files/${id}_metadata`,
  thumbnail: (id: string) => `files/${id}_thumbnail`,
  settings: () => 'files/_settings',
};

export interface StoreSettings {
  storable: boolean;
  /** Server base URL, so the worker can pass requests straight through when storage is off. */
  base: string;
}

/** One file in memory: metadata always, bytes once loaded. */
export class FileDetail {
  blob: Blob | null = null;
  thumbnail: Blob | null = null;
  meta: StoredMeta | null = null;
  loaded = false;

  constructor(readonly id: string, private store: FileStore) {}

  /**
   * Load from the cache on first use. isWrite=true also makes sure the entry exists in the
   * map, so callers can fill it in before FinalizeWrite.
   */
  async execute(isWrite = false): Promise<this> {
    if (!this.loaded) {
      this.loaded = true;
      const cache = await this.store.cache();
      if (cache) {
        this.meta = await readJson<StoredMeta>(cache, keys.metadata(this.id));
        this.blob = await readBlob(cache, keys.file(this.id));
        this.thumbnail = await readBlob(cache, keys.thumbnail(this.id));
      }
    }
    if (isWrite) this.store.details.set(this.id, this);
    return this;
  }
}

export class FileStore {
  readonly details = new Map<string, FileDetail>();
  private cacheP: Promise<KeyValueCache | undefined>;
  private storable = true;

  /**
   * @param open  opens the cache. Default: caches.open(CACHE_NAME). Tests pass a fake.
   */
  constructor(open: () => Promise<KeyValueCache> = () => caches.open(CACHE_NAME)) {
    this.cacheP = open().catch(() => undefined); // private mode / no Cache Storage: memory only
  }

  cache(): Promise<KeyValueCache | undefined> {
    return this.cacheP;
  }

  /** Storage on/off. When off, nothing is written to Cache Storage. */
  async setStorable(on: boolean, base: string): Promise<void> {
    this.storable = on;
    const cache = await this.cacheP;
    if (!cache) return;
    // The worker reads this entry: storable=false makes it pass requests straight to the server.
    // Already-cached files are left alone; only new writes are blocked.
    const settings: StoreSettings = { storable: on, base };
    await cache.put(keys.settings(), jsonResponse(settings));
  }

  isStorable(): boolean {
    return this.storable;
  }

  /** Get (or create) the in-memory entry for an id, loading it from the cache on first use. */
  async detail(id: string): Promise<FileDetail> {
    const existing = this.details.get(id);
    if (existing) return existing.execute(false);
    return new FileDetail(id, this).execute(false);
  }

  /**
   * Write a complete file. Only called once the bytes are fully received and verified.
   * Skipped when the cache already holds this id (same id = same bytes = no change).
   */
  async finalizeWrite(id: string, blob: Blob, meta: StoredMeta, thumbnail?: Blob): Promise<void> {
    const d = new FileDetail(id, this);
    d.loaded = true;
    d.blob = blob;
    d.meta = meta;
    d.thumbnail = thumbnail ?? null;
    this.details.set(id, d);
    if (!this.storable) return;
    const cache = await this.cacheP;
    if (!cache) return;
    const existing = await cache.match(keys.file(id));
    if (!existing) await cache.put(keys.file(id), blobResponse(blob));
    if (!(await cache.match(keys.metadata(id)))) await cache.put(keys.metadata(id), jsonResponse(meta));
    if (thumbnail && !(await cache.match(keys.thumbnail(id)))) {
      await cache.put(keys.thumbnail(id), blobResponse(thumbnail));
    }
  }

  /** Store a thumbnail on its own (used when the server sends one for a file this device has not downloaded). */
  async putThumbnail(id: string, thumbnail: Blob): Promise<void> {
    const d = this.details.get(id);
    if (d) d.thumbnail = thumbnail;
    if (!this.storable) return;
    const cache = await this.cacheP;
    if (cache && !(await cache.match(keys.thumbnail(id)))) await cache.put(keys.thumbnail(id), blobResponse(thumbnail));
  }

  /** Remove the three cache entries and the map entry. Missing entries are fine. */
  async delete(id: string): Promise<void> {
    this.details.delete(id);
    const cache = await this.cacheP;
    if (!cache) return;
    await cache.delete(keys.file(id));
    await cache.delete(keys.metadata(id));
    await cache.delete(keys.thumbnail(id));
  }

  /** Has the complete file (not a partial one) in the cache? */
  async has(id: string): Promise<boolean> {
    const cache = await this.cacheP;
    return !!cache && !!(await cache.match(keys.file(id)));
  }
}

export function blobResponse(blob: Blob): Response {
  return new Response(blob, {
    headers: {
      'Content-Type': blob.type || 'application/octet-stream',
      'Content-Length': String(blob.size),
    },
  });
}

export function jsonResponse(value: unknown): Response {
  const body = JSON.stringify(value);
  return new Response(body, {
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(new TextEncoder().encode(body).length) },
  });
}

async function readJson<T>(cache: KeyValueCache, key: string): Promise<T | null> {
  const res = await cache.match(key);
  if (!res) return null;
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function readBlob(cache: KeyValueCache, key: string): Promise<Blob | null> {
  const res = await cache.match(key);
  return res ? res.blob() : null;
}
