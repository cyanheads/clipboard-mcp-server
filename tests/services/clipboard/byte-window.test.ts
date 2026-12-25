/**
 * @fileoverview Unit tests for the streaming byte-window sink, its hashing
 * variant, and the UTF-8-boundary trimmer it feeds.
 * @module tests/services/clipboard/byte-window.test
 */

import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  collectByteWindow,
  collectHashedByteWindow,
  collectHashedRawByteWindow,
  countBytes,
  trimToUtf8Boundaries,
} from '@/services/clipboard/byte-window.js';

/** Feed `chunks` through a real PassThrough stream, one push per chunk. */
function streamOf(chunks: Buffer[]): PassThrough {
  const stream = new PassThrough();
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  return stream;
}

describe('collectByteWindow', () => {
  it('returns the whole stream when the window covers it entirely', async () => {
    const stream = streamOf([Buffer.from('hello '), Buffer.from('world')]);
    const result = await collectByteWindow(stream, { offset: 0, limit: 100 });
    expect(result.window.toString('utf8')).toBe('hello world');
    expect(result.totalByteSize).toBe(11);
  });

  it('returns an empty window with limit 0 while still counting the total (countBytes basis)', async () => {
    const stream = streamOf([Buffer.from('a'.repeat(5000)), Buffer.from('b'.repeat(5000))]);
    const result = await collectByteWindow(stream, { offset: 0, limit: 0 });
    expect(result.window.byteLength).toBe(0);
    expect(result.totalByteSize).toBe(10000);
  });

  it('takes a window that spans a chunk boundary', async () => {
    // Chunks: [0-4), [4-9), [9-14) — window [3, 11) crosses two boundaries.
    const stream = streamOf([Buffer.from('01234'), Buffer.from('56789'), Buffer.from('ABCDE')]);
    const result = await collectByteWindow(stream, { offset: 3, limit: 8 });
    expect(result.window.toString('utf8')).toBe('3456789A'.slice(0, 8));
    expect(result.totalByteSize).toBe(15);
  });

  it('takes a middle chunk with the window fully inside one chunk', async () => {
    const stream = streamOf([
      Buffer.from('AAAAA'),
      Buffer.from('BBBBBBBBBB'),
      Buffer.from('CCCCC'),
    ]);
    const result = await collectByteWindow(stream, { offset: 7, limit: 3 });
    expect(result.window.toString('utf8')).toBe('BBB');
    expect(result.totalByteSize).toBe(20);
  });

  it('takes the final chunk exactly at the end', async () => {
    const stream = streamOf([Buffer.from('0123456789')]);
    const result = await collectByteWindow(stream, { offset: 7, limit: 3 });
    expect(result.window.toString('utf8')).toBe('789');
    expect(result.totalByteSize).toBe(10);
  });

  it('returns an empty window when offset is exactly at the end', async () => {
    const stream = streamOf([Buffer.from('0123456789')]);
    const result = await collectByteWindow(stream, { offset: 10, limit: 5 });
    expect(result.window.byteLength).toBe(0);
    expect(result.totalByteSize).toBe(10);
  });

  it('returns an empty window when offset is past the end', async () => {
    const stream = streamOf([Buffer.from('0123456789')]);
    const result = await collectByteWindow(stream, { offset: 50, limit: 5 });
    expect(result.window.byteLength).toBe(0);
    expect(result.totalByteSize).toBe(10);
  });

  it('never retains more than limit bytes even with many large chunks', async () => {
    const chunks = Array.from({ length: 20 }, () => Buffer.alloc(64 * 1024, 'x'));
    const stream = streamOf(chunks);
    const result = await collectByteWindow(stream, { offset: 0, limit: 10 });
    expect(result.window.byteLength).toBe(10);
    expect(result.totalByteSize).toBe(20 * 64 * 1024);
  });

  it('rejects when the stream errors', async () => {
    const stream = new PassThrough();
    const promise = collectByteWindow(stream, { offset: 0, limit: 10 });
    stream.emit('error', new Error('boom'));
    await expect(promise).rejects.toThrow('boom');
  });
});

describe('countBytes', () => {
  it('counts every byte without retaining any of them', async () => {
    const chunks = Array.from({ length: 8 }, () => Buffer.alloc(32 * 1024, 'y'));
    const stream = streamOf(chunks);
    const total = await countBytes(stream);
    expect(total).toBe(8 * 32 * 1024);
  });

  it('counts zero for an empty stream', async () => {
    const total = await countBytes(streamOf([]));
    expect(total).toBe(0);
  });
});

describe('trimToUtf8Boundaries', () => {
  it('returns the window unchanged when it holds only complete ASCII codepoints', () => {
    const window = Buffer.from('hello world', 'utf8');
    const result = trimToUtf8Boundaries(window, false);
    expect(result.content).toEqual(window);
    expect(result.consumed).toBe(window.byteLength);
  });

  it('drops a trailing incomplete 4-byte sequence when not final', () => {
    const emoji = Buffer.from('😀', 'utf8'); // 4 bytes: F0 9F 98 80
    expect(emoji.byteLength).toBe(4);
    // Window holds "hi " (3 bytes) + only the first 2 bytes of the emoji.
    const window = Buffer.concat([Buffer.from('hi '), emoji.subarray(0, 2)]);
    const result = trimToUtf8Boundaries(window, false);
    expect(result.content.toString('utf8')).toBe('hi ');
    expect(result.consumed).toBe(3);
  });

  it('keeps a trailing incomplete sequence when isFinal is true', () => {
    const emoji = Buffer.from('😀', 'utf8');
    const window = Buffer.concat([Buffer.from('hi '), emoji.subarray(0, 2)]);
    const result = trimToUtf8Boundaries(window, true);
    expect(result.content).toEqual(window);
    expect(result.consumed).toBe(window.byteLength);
  });

  it('drops leading continuation bytes from a mid-codepoint offset', () => {
    const emoji = Buffer.from('😀', 'utf8');
    // Window starts mid-codepoint: last 2 continuation bytes of the emoji, then "bye".
    const window = Buffer.concat([emoji.subarray(2), Buffer.from('bye')]);
    const result = trimToUtf8Boundaries(window, false);
    expect(result.content.toString('utf8')).toBe('bye');
  });

  it('reassembles byte-identical text when chunks are trimmed and concatenated in order', () => {
    const original = Buffer.from('Hello 世界 🌍 — end', 'utf8');
    const chunkSize = 5;
    const parts: Buffer[] = [];
    let offset = 0;
    // Simulate paging with trimToUtf8Boundaries the way the service does.
    while (offset < original.byteLength) {
      const rawWindow = original.subarray(offset, offset + chunkSize);
      const isFinal = offset + rawWindow.byteLength >= original.byteLength;
      const { content, consumed } = trimToUtf8Boundaries(rawWindow, isFinal);
      parts.push(content);
      offset += consumed === 0 ? rawWindow.byteLength : consumed;
    }
    expect(Buffer.concat(parts)).toEqual(original);
  });

  it('handles an empty window', () => {
    const result = trimToUtf8Boundaries(Buffer.alloc(0), false);
    expect(result.content.byteLength).toBe(0);
    expect(result.consumed).toBe(0);
  });

  it('handles a window that is entirely continuation bytes', () => {
    const emoji = Buffer.from('😀', 'utf8');
    const window = emoji.subarray(1, 4); // three continuation bytes, no lead byte
    const result = trimToUtf8Boundaries(window, false);
    expect(result.content.byteLength).toBe(0);
    expect(result.consumed).toBe(window.byteLength);
  });
});

describe('collectHashedByteWindow (#38)', () => {
  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('base64url');
  const full = Buffer.from('0123456789ABCDEFGHIJ');

  it.each([
    ['one chunk', [full]],
    ['uneven chunks', [full.subarray(0, 1), full.subarray(1, 13), full.subarray(13)]],
    ['one byte per chunk', [...full].map((byte) => Buffer.from([byte]))],
  ])('hashes the whole stream however it is chunked (%s)', async (_label, chunks) => {
    const result = await collectHashedByteWindow(streamOf(chunks), { offset: 4, limit: 3 });
    expect(result.sha256).toBe(sha256(full));
    expect(result.window.toString()).toBe('456');
    expect(result.totalByteSize).toBe(20);
  });

  it.each([
    { offset: 0, limit: 0 },
    { offset: 0, limit: 100 },
    { offset: 19, limit: 5 },
    { offset: 20, limit: 5 },
    { offset: 500, limit: 5 },
  ])('the digest is independent of the window %j', async (range) => {
    const result = await collectHashedByteWindow(streamOf([full]), range);
    expect(result.sha256).toBe(sha256(full));
    expect(result.window.byteLength).toBe(
      Math.max(0, Math.min(range.limit, full.byteLength - range.offset)),
    );
  });

  it('an empty stream hashes to the SHA-256 of nothing', async () => {
    const result = await collectHashedByteWindow(streamOf([]), { offset: 0, limit: 8 });
    expect(result).toEqual({
      window: Buffer.alloc(0),
      totalByteSize: 0,
      sha256: sha256(Buffer.alloc(0)),
    });
  });

  it('different bytes of the same length hash differently', async () => {
    const a = await collectHashedByteWindow(streamOf([Buffer.from('AAAA1111')]), {
      offset: 0,
      limit: 4,
    });
    const b = await collectHashedByteWindow(streamOf([Buffer.from('AAAA2222')]), {
      offset: 0,
      limit: 4,
    });
    expect(a.window.equals(b.window)).toBe(true);
    expect(a.sha256).not.toBe(b.sha256);
  });

  it('rejects when the stream errors', async () => {
    const stream = new PassThrough();
    const promise = collectHashedByteWindow(stream, { offset: 0, limit: 10 });
    stream.emit('error', new Error('boom'));
    await expect(promise).rejects.toThrow('boom');
  });
});

describe('collectHashedRawByteWindow (#67)', () => {
  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('base64url');

  it('reports utf-8 for empty stream, ASCII, UTF-8 BOM, and multi-byte sequences split across chunks', async () => {
    const empty = await collectHashedRawByteWindow(streamOf([]), { offset: 0, limit: 10 });
    expect(empty).toEqual({
      window: Buffer.alloc(0),
      totalByteSize: 0,
      sha256: sha256(Buffer.alloc(0)),
      encoding: 'utf-8',
    });

    const emoji = Buffer.from('\uFEFFHello 🌍 世界', 'utf8');
    // Split mid-codepoint across chunks (bytes 0..8, 8..10, 10..end).
    const split = await collectHashedRawByteWindow(
      streamOf([emoji.subarray(0, 8), emoji.subarray(8, 10), emoji.subarray(10)]),
      { offset: 0, limit: 64 },
    );
    expect(split.encoding).toBe('utf-8');
    expect(split.window.equals(emoji)).toBe(true);
    expect(split.sha256).toBe(sha256(emoji));
  });

  it('reports base64 consistently across slice 0 and later slices when NUL or invalid UTF-8 lies past slice 0', async () => {
    const withLateNul = Buffer.concat([
      Buffer.from('abcdefgh'),
      Buffer.from([0x00]),
      Buffer.from('ijkl'),
    ]);
    const nulSlice0 = await collectHashedRawByteWindow(streamOf([withLateNul]), {
      offset: 0,
      limit: 4,
    });
    const nulSlice1 = await collectHashedRawByteWindow(streamOf([withLateNul]), {
      offset: 4,
      limit: 16,
    });
    expect(nulSlice0.encoding).toBe('base64');
    expect(nulSlice1.encoding).toBe('base64');
    expect(nulSlice0.window.toString('utf8')).toBe('abcd');
    expect(nulSlice0.sha256).toBe(nulSlice1.sha256);

    const withLateBadUtf8 = Buffer.concat([Buffer.from('abcdefgh'), Buffer.from([0xff, 0xfe])]);
    const badSlice0 = await collectHashedRawByteWindow(streamOf([withLateBadUtf8]), {
      offset: 0,
      limit: 4,
    });
    const badSlice1 = await collectHashedRawByteWindow(streamOf([withLateBadUtf8]), {
      offset: 4,
      limit: 16,
    });
    expect(badSlice0.encoding).toBe('base64');
    expect(badSlice1.encoding).toBe('base64');
    expect(badSlice0.sha256).toBe(badSlice1.sha256);
  });

  it('reports base64 when a multi-byte UTF-8 sequence is truncated at EOF', async () => {
    // Leading 2 bytes of a 4-byte emoji with no continuation bytes at EOF.
    const truncated = Buffer.from([0x61, 0x62, 0xf0, 0x9f]);
    const res = await collectHashedRawByteWindow(streamOf([truncated]), { offset: 0, limit: 2 });
    expect(res.encoding).toBe('base64');
    expect(res.totalByteSize).toBe(4);
  });
});
