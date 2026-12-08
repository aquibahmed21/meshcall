import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { HASH_SLICE, NATIVE_HASH_MAX, Sha256, categoryFor, fileId, isFileId, parseRange, sanitizeName } from '../../src/files/pure';

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

describe('Sha256 (incremental)', () => {
  it('matches node crypto for edge lengths around the 55/56/64 byte padding boundaries', () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 1000, 4097]) {
      const data = Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 0xff);
      expect(new Sha256().update(data).hex()).toBe(sha(data));
    }
  });

  it('gives the same digest however the input is split', () => {
    const data = Uint8Array.from({ length: 5000 }, (_, i) => (i * 13) & 0xff);
    const sha256 = new Sha256();
    for (let i = 0; i < data.length; i += 333) sha256.update(data.subarray(i, i + 333));
    expect(sha256.hex()).toBe(sha(data));
  });
});

describe('fileId', () => {
  it('is sha256_size and stable for the same bytes', async () => {
    const a = new Blob(['hello world']);
    const b = new Blob(['hello world']);
    const id = await fileId(a);
    expect(id).toBe(`${sha(new TextEncoder().encode('hello world'))}_11`);
    expect(await fileId(b)).toBe(id);
    expect(isFileId(id)).toBe(true);
  });

  it('differs for different bytes', async () => {
    expect(await fileId(new Blob(['a']))).not.toBe(await fileId(new Blob(['b'])));
  });

  it('the sliced path (used above the native limit) gives the same ID as the native digest', async () => {
    // Force the same code path the big-file branch uses, on a blob spanning several slices.
    const size = HASH_SLICE * 2 + 123;
    const data = new Uint8Array(size).map((_, i) => (i * 7) & 0xff);
    const sliced = new Sha256();
    const blob = new Blob([data]);
    for (let off = 0; off < size; off += HASH_SLICE) {
      sliced.update(new Uint8Array(await blob.slice(off, off + HASH_SLICE).arrayBuffer()));
    }
    expect(sliced.hex()).toBe(sha(data));
  });
});

describe('fileId above the native limit (streamed path)', () => {
  it('a blob just over NATIVE_HASH_MAX gets the same ID as a whole-buffer digest', async () => {
    const size = NATIVE_HASH_MAX + 1024;
    const data = new Uint8Array(size).map((_, i) => (i * 17 + (i >>> 9)) & 0xff);
    expect(await fileId(new Blob([data]))).toBe(`${sha(data)}_${size}`);
  }, 60_000);
});

describe('sanitizeName', () => {
  it('strips forbidden and control characters and collapses spaces', () => {
    expect(sanitizeName('  my<file>:"x"/y\\z|?*\u0007.pdf  ')).toBe('myfilexyz.pdf');
    expect(sanitizeName('a    b   c')).toBe('a b c');
    expect(sanitizeName('a\t\tb')).toBe('ab'); // tabs are control characters: removed, not spaces
  });

  it('falls back to "file" when nothing is left', () => {
    expect(sanitizeName('<>:"/')).toBe('file');
    expect(sanitizeName('')).toBe('file');
  });

  it('limits length', () => {
    expect(sanitizeName('x'.repeat(500))).toHaveLength(200);
  });
});

describe('parseRange', () => {
  const size = 1000;
  it('no header or multi-range: serve the whole file', () => {
    expect(parseRange(null, size)).toBeNull();
    expect(parseRange('bytes=0-1,5-6', size)).toBeNull();
    expect(parseRange('items=0-1', size)).toBeNull();
  });
  it('open-ended, closed and suffix ranges', () => {
    expect(parseRange('bytes=0-99', size)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=500-', size)).toEqual({ start: 500, end: 999 });
    expect(parseRange('bytes=-100', size)).toEqual({ start: 900, end: 999 });
    expect(parseRange('bytes=-5000', size)).toEqual({ start: 0, end: 999 });
  });
  it('clamps an end past the file', () => {
    expect(parseRange('bytes=900-5000', size)).toEqual({ start: 900, end: 999 });
  });
  it('unsatisfiable cases', () => {
    expect(parseRange('bytes=1000-', size)).toBe('unsatisfiable');
    expect(parseRange('bytes=5-4', size)).toBe('unsatisfiable');
    expect(parseRange('bytes=-0', size)).toBe('unsatisfiable');
    expect(parseRange('bytes=0-0', 0)).toBe('unsatisfiable');
  });
});

describe('categoryFor', () => {
  it('uses MIME first', () => {
    expect(categoryFor('image/png', 'x')).toBe('image');
    expect(categoryFor('video/mp4', 'x')).toBe('video');
    expect(categoryFor('audio/ogg', 'x')).toBe('audio');
    expect(categoryFor('application/pdf', 'x')).toBe('pdf');
    expect(categoryFor('application/zip', 'x')).toBe('zip');
    expect(categoryFor('text/plain', 'x')).toBe('text');
  });
  it('falls back to the extension when MIME is generic', () => {
    expect(categoryFor('application/octet-stream', 'clip.MP4')).toBe('video');
    expect(categoryFor('', 'report.docx')).toBe('document');
    expect(categoryFor(undefined, 'notes.md')).toBe('text');
    expect(categoryFor('', 'mystery.bin')).toBe('other');
  });
});
