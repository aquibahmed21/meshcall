/**
 * Pure helpers for the file store: name sanitising, content IDs, Range parsing, categories.
 * No DOM or service-worker APIs here, so these run in unit tests and in the worker alike.
 */

/**
 * Files up to this size are hashed with the native digest in one go. Measured in Node: native
 * ~374 MB/s, pure JS ~98 MB/s. The cap is low because native needs the whole file in memory.
 */
export const NATIVE_HASH_MAX = 32 * 1024 * 1024;
/** Larger files are hashed in slices of this size, so the whole file is never in memory. */
export const HASH_SLICE = 10 * 1024 * 1024;

const K = Uint32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const H0 = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

/** Incremental SHA-256 (FIPS 180-4). Feed slices with update(), read the hex digest once. */
export class Sha256 {
  private h = Uint32Array.from(H0);
  private buf = new Uint8Array(64);
  private bufLen = 0;
  private total = 0;
  private W = new Uint32Array(64);

  update(data: Uint8Array): this {
    this.total += data.length;
    let i = 0;
    if (this.bufLen > 0) {
      const take = Math.min(64 - this.bufLen, data.length);
      this.buf.set(data.subarray(0, take), this.bufLen);
      this.bufLen += take;
      i = take;
      if (this.bufLen === 64) {
        this.compress(this.buf, 0);
        this.bufLen = 0;
      }
    }
    while (data.length - i >= 64) {
      this.compress(data, i);
      i += 64;
    }
    if (i < data.length) {
      this.buf.set(data.subarray(i), 0);
      this.bufLen = data.length - i;
    }
    return this;
  }

  hex(): string {
    const bitLen = this.total * 8;
    const pad = new Uint8Array(128);
    pad[0] = 0x80;
    const padLen = this.bufLen < 56 ? 56 - this.bufLen : 120 - this.bufLen;
    const tail = new Uint8Array(padLen + 8);
    tail.set(pad.subarray(0, padLen), 0);
    const view = new DataView(tail.buffer);
    view.setUint32(padLen, Math.floor(bitLen / 0x100000000));
    view.setUint32(padLen + 4, bitLen >>> 0);
    const saved = this.total;
    this.update(tail);
    this.total = saved;
    let out = '';
    for (const word of this.h) out += (word >>> 0).toString(16).padStart(8, '0');
    return out;
  }

  private compress(b: Uint8Array, o: number) {
    const W = this.W;
    for (let i = 0; i < 16; i++) {
      const p = o + i * 4;
      W[i] = ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const x = W[i - 15];
      const y = W[i - 2];
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    const h = this.h;
    let a = h[0], bb = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & bb) ^ (a & c) ^ (bb & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = bb; bb = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + bb) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
}

const toHex = (buf: ArrayBuffer) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Content ID: "<sha256 hex>_<size>". The same bytes always give the same ID.
 * Up to NATIVE_HASH_MAX the native digest is used; above that the blob is hashed in 10 MB slices.
 */
export async function fileId(blob: Blob): Promise<string> {
  let hash: string;
  if (blob.size <= NATIVE_HASH_MAX) {
    hash = toHex(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  } else {
    const sha = new Sha256();
    for (let off = 0; off < blob.size; off += HASH_SLICE) {
      sha.update(new Uint8Array(await blob.slice(off, off + HASH_SLICE).arrayBuffer()));
    }
    hash = sha.hex();
  }
  return `${hash}_${blob.size}`;
}

/** Ids are only ever "<64 hex>_<digits>". Anything else is rejected before it touches a path or a key. */
export const ID_RE = /^[0-9a-f]{64}_\d+$/;
export const isFileId = (id: unknown): id is string => typeof id === 'string' && ID_RE.test(id);

const FORBIDDEN = /[<>:"/\\|?*]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g;

/** Strip path and control characters, collapse spaces, keep a sane length. */
export function sanitizeName(name: string, max = 200): string {
  const cleaned = String(name ?? '')
    .replace(CONTROL, '')
    .replace(FORBIDDEN, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || 'file').slice(0, max);
}

/**
 * Parse one "bytes=" range against a known size.
 * - null: no usable Range header, or a multi-range request (serve the whole file, 200)
 * - 'unsatisfiable': answer 416
 * - {start, end}: inclusive byte offsets for a 206
 */
export type ByteRange = { start: number; end: number } | 'unsatisfiable' | null;

export function parseRange(header: string | null | undefined, size: number): ByteRange {
  if (!header) return null;
  const h = header.trim();
  if (!h.startsWith('bytes=') || h.includes(',')) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h);
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  if (size <= 0) return 'unsatisfiable';

  if (a === '') {
    // suffix range: last N bytes
    const n = Number(b);
    if (n === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  if (start >= size) return 'unsatisfiable';
  const end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  if (end < start) return 'unsatisfiable';
  return { start, end };
}

export type FileCategory = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'zip' | 'document' | 'other';

const DOC_EXT = /\.(docx?|xlsx?|pptx?|odt|ods|odp|rtf|csv)$/i;
const TEXT_EXT = /\.(txt|md|log|json|xml|csv|html?|css|js|ts)$/i;

/** Category from MIME first, then the extension when the MIME is generic or missing. */
export function categoryFor(mime: string | undefined, name: string): FileCategory {
  const m = (mime || '').toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m === 'application/pdf') return 'pdf';
  if (m === 'application/zip' || m === 'application/x-zip-compressed') return 'zip';
  if (m.startsWith('text/')) return 'text';
  if (/\.(png|jpe?g|gif|webp|avif|bmp|heic)$/i.test(name)) return 'image';
  if (/\.(mp4|webm|mov|mkv|m4v|3gp)$/i.test(name)) return 'video';
  if (/\.(mp3|m4a|aac|ogg|oga|wav|flac|opus)$/i.test(name)) return 'audio';
  if (/\.pdf$/i.test(name)) return 'pdf';
  if (/\.zip$/i.test(name)) return 'zip';
  if (TEXT_EXT.test(name)) return 'text';
  if (DOC_EXT.test(name)) return 'document';
  return 'other';
}
