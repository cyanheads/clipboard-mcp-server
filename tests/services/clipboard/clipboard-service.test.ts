/**
 * @fileoverview Tests for platform-specific clipboard backend selection.
 * @module tests/services/clipboard/clipboard-service.test
 */

import { execFile } from 'node:child_process';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

import {
  CALL_TIMEOUT_MS,
  ClipboardService,
  getClipboardService,
  initClipboardService,
  isContentTooLarge,
  PRE_WRITE_TIMEOUT_MS,
  SIZE_LIMITS,
} from '@/services/clipboard/clipboard-service.js';
import { LinuxWaylandBackend } from '@/services/clipboard/linux-wayland-backend.js';
import { LinuxX11Backend } from '@/services/clipboard/linux-x11-backend.js';
import { MacosBackend } from '@/services/clipboard/macos-backend.js';
import { MAX_SCALE_SOURCE_BYTES, MAX_SCALE_SOURCE_PIXELS } from '@/services/clipboard/png-scale.js';
import type {
  ByteRange,
  ClipboardBackend,
  ClipboardFormat,
  ItemScope,
  RawReadResult,
  ReadResult,
  WriteResult,
} from '@/services/clipboard/types.js';
import { clipboardOutcome } from '@/services/clipboard/types.js';
import { WindowsBackend } from '@/services/clipboard/windows-backend.js';
import { buildPng, buildSolidPng } from './png-fixtures.js';

const mockExecFile = vi.mocked(execFile);

function selectedBackend(): ClipboardBackend {
  return (getClipboardService() as unknown as { backend: ClipboardBackend }).backend;
}

function mockToolAvailable(): void {
  mockExecFile.mockImplementation((_file, _args, callback) => {
    (callback as (error: null, stdout: string, stderr: string) => void)(null, '', '');
    return {} as ReturnType<typeof execFile>;
  });
}

/**
 * Build a ClipboardBackend whose read/write are vi mocks. `read` may be a
 * ReadResult to resolve with or an error to reject with.
 */
function fakeBackend(opts: {
  listTypes?: string[] | Error;
  platform?: string;
  read?: ReadResult | Error;
  readConfidentialHint?: ReturnType<typeof vi.fn>;
  readRaw?: RawReadResult | Error;
  write: WriteResult;
}): ClipboardBackend & {
  clear: ReturnType<typeof vi.fn>;
  listTypes: ReturnType<typeof vi.fn>;
  read: ReturnType<typeof vi.fn>;
  readRaw: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
} {
  const read =
    opts.read instanceof Error
      ? vi.fn().mockRejectedValue(opts.read)
      : vi.fn().mockResolvedValue(
          opts.read && {
            totalByteSize: opts.read.content.byteLength,
            revision: 'rev-1',
            ...opts.read,
          },
        );
  const readRaw =
    opts.readRaw instanceof Error
      ? vi.fn().mockRejectedValue(opts.readRaw)
      : vi.fn().mockResolvedValue(
          opts.readRaw && {
            totalByteSize: opts.readRaw.content.byteLength,
            revision: 'rev-1',
            ...opts.readRaw,
          },
        );
  const listTypes =
    opts.listTypes instanceof Error
      ? vi.fn().mockRejectedValue(opts.listTypes)
      : opts.listTypes !== undefined
        ? vi.fn().mockResolvedValue(opts.listTypes)
        : vi.fn().mockRejectedValue(new Error('listTypes not configured'));
  return {
    ...(opts.platform !== undefined && { platform: opts.platform }),
    clear: vi.fn().mockResolvedValue(undefined),
    inspect: vi.fn(),
    listTypes,
    read,
    readRaw,
    ...(opts.readConfidentialHint !== undefined && {
      readConfidentialHint: opts.readConfidentialHint,
    }),
    write: vi.fn().mockResolvedValue(opts.write),
  } as unknown as ClipboardBackend & {
    clear: ReturnType<typeof vi.fn>;
    listTypes: ReturnType<typeof vi.fn>;
    read: ReturnType<typeof vi.fn>;
    readRaw: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  };
}

async function initService(): Promise<void> {
  await initClipboardService({} as AppConfig, {} as StorageService);
}

describe('ClipboardService backend selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('selects macOS unconditionally without probing PATH', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');

    await initService();

    expect(selectedBackend()).toBeInstanceOf(MacosBackend);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('selects Wayland after probing wl-paste with Unix which', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
    vi.stubEnv('DISPLAY', '');
    mockToolAvailable();

    await initService();

    expect(selectedBackend()).toBeInstanceOf(LinuxWaylandBackend);
    expect(mockExecFile).toHaveBeenCalledWith('which', ['wl-paste'], expect.any(Function));
  });

  it('probes wl-copy alongside wl-paste before selecting Wayland (#21)', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
    vi.stubEnv('DISPLAY', '');
    mockToolAvailable();

    await initService();

    expect(mockExecFile).toHaveBeenCalledWith('which', ['wl-copy'], expect.any(Function));
  });

  it.each([['wl-paste'], ['wl-copy']])(
    'refuses a Wayland session missing %s, with install guidance',
    async (missing) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
      vi.stubEnv('DISPLAY', '');
      mockExecFile.mockImplementation((_file, args, callback) => {
        const error = args?.[0] === missing ? new Error('missing') : null;
        (callback as (error: Error | null, stdout: string, stderr: string) => void)(error, '', '');
        return {} as ReturnType<typeof execFile>;
      });

      await expect(initService()).rejects.toMatchObject({
        message: expect.stringContaining(`${missing} not found`),
        data: {
          session: 'wayland',
          recovery: { hint: expect.stringContaining('apt install wl-clipboard') },
        },
      });
    },
  );

  it('selects X11 after probing xclip with Unix which', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('DISPLAY', ':0');
    mockToolAvailable();

    await initService();

    expect(selectedBackend()).toBeInstanceOf(LinuxX11Backend);
    expect(mockExecFile).toHaveBeenCalledWith('which', ['xclip'], expect.any(Function));
  });

  it('selects Windows after finding powershell.exe with the native probe', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    mockExecFile.mockImplementation((file, args, callback) => {
      const error =
        file === 'where.exe' && args?.[0] === 'powershell.exe' ? null : new Error('missing');
      (callback as (error: Error | null, stdout: string, stderr: string) => void)(error, '', '');
      return {} as ReturnType<typeof execFile>;
    });

    await initService();

    expect(selectedBackend()).toBeInstanceOf(WindowsBackend);
    expect(mockExecFile).toHaveBeenCalledWith(
      'where.exe',
      ['powershell.exe'],
      expect.any(Function),
    );
    expect(mockExecFile).not.toHaveBeenCalledWith('which', expect.anything(), expect.any(Function));
  });

  it('reports actionable guidance when the native Windows probe fails', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    mockExecFile.mockImplementation((_file, _args, callback) => {
      (callback as (error: Error, stdout: string, stderr: string) => void)(
        new Error('missing'),
        '',
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });

    await expect(initService()).rejects.toMatchObject({
      message: 'powershell.exe not found. Requires PowerShell 5.1+ (built-in on Windows 10+).',
      data: {
        platform: 'win32',
        recovery: {
          hint: 'Ensure PowerShell 5.1+ is available. It is built-in on Windows 10 and later.',
        },
      },
    });
    expect(mockExecFile).toHaveBeenNthCalledWith(
      1,
      'where.exe',
      ['powershell.exe'],
      expect.any(Function),
    );
    expect(mockExecFile).toHaveBeenNthCalledWith(
      2,
      'where.exe',
      ['powershell'],
      expect.any(Function),
    );
  });
});

describe('ClipboardService.write', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('delegates to the backend and returns the written format and byte size', async () => {
    const backend = fakeBackend({ write: { format: 'text', byteSize: 5 } });
    const svc = new ClipboardService(backend);

    const result = await svc.write('hello', 'text', createMockContext());

    expect(result).toMatchObject({ format: 'text', byteSize: 5 });
    expect(backend.write).toHaveBeenCalledWith('hello', 'text', expect.any(AbortSignal));
  });

  it('rejects content over the write size limit before touching the backend', async () => {
    const backend = fakeBackend({ write: { format: 'text', byteSize: 0 } });
    const svc = new ClipboardService(backend);
    const oversized = 'a'.repeat(SIZE_LIMITS.WRITE + 1);

    await expect(svc.write(oversized, 'text', createMockContext())).rejects.toMatchObject({
      _contentTooLarge: true,
      bytes: SIZE_LIMITS.WRITE + 1,
      limit: SIZE_LIMITS.WRITE,
    });
    expect(backend.write).not.toHaveBeenCalled();
  });

  it('propagates a backend write failure', async () => {
    const backend = fakeBackend({ write: { format: 'text', byteSize: 0 } });
    backend.write = vi.fn().mockRejectedValue(new Error('pbcopy exited 1'));
    const svc = new ClipboardService(backend);

    await expect(svc.write('x', 'text', createMockContext())).rejects.toThrow('pbcopy exited 1');
  });

  it('rejects without touching the backend when ctx.signal is already aborted (#63)', async () => {
    const backend = fakeBackend({
      read: { format: 'text', content: Buffer.from('old') },
      write: { format: 'text', byteSize: 3 },
    });
    const svc = new ClipboardService(backend);
    const controller = new AbortController();
    controller.abort();
    const ctx = createMockContext({ signal: controller.signal });

    await expect(svc.write('new', 'text', ctx)).rejects.toThrow();
    expect(backend.read).not.toHaveBeenCalled();
    expect(backend.write).not.toHaveBeenCalled();
  });
});

describe('ClipboardService.write — prior contents capture (#28)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the plain text that was on the clipboard before the write', async () => {
    const backend = fakeBackend({
      read: { format: 'text', content: Buffer.from('the old note') },
      write: { format: 'text', byteSize: 3 },
    });
    const svc = new ClipboardService(backend);

    const result = await svc.write('new', 'text', createMockContext());

    expect(result).toEqual({ format: 'text', byteSize: 3, previousContent: 'the old note' });
    expect(backend.read).toHaveBeenCalledWith(
      'text',
      { offset: 0, limit: SIZE_LIMITS.READ_TEXT + 1 },
      undefined,
      expect.any(AbortSignal),
    );
  });

  it('reads the prior contents before overwriting them', async () => {
    const order: string[] = [];
    const backend = fakeBackend({
      read: { format: 'text', content: Buffer.from('old') },
      write: { format: 'text', byteSize: 3 },
    });
    backend.read.mockImplementation(async () => {
      order.push('read');
      return { format: 'text' as const, content: Buffer.from('old') };
    });
    backend.write.mockImplementation(async () => {
      order.push('write');
      return { format: 'text' as const, byteSize: 3 };
    });
    const svc = new ClipboardService(backend);

    await svc.write('new', 'text', createMockContext());

    expect(order).toEqual(['read', 'write']);
  });

  it('preserves unicode and emoji in the prior contents', async () => {
    const prior = 'Hello 世界 🌍';
    const backend = fakeBackend({
      read: { format: 'text', content: Buffer.from(prior, 'utf8') },
      write: { format: 'text', byteSize: 3 },
    });
    const svc = new ClipboardService(backend);

    const result = await svc.write('new', 'text', createMockContext());

    expect(result.previousContent).toBe(prior);
  });

  it('omits previousContent when the clipboard held no text representation', async () => {
    const backend = fakeBackend({
      read: new Error('text format not found on clipboard'),
      write: { format: 'text', byteSize: 3 },
    });
    const svc = new ClipboardService(backend);

    const result = await svc.write('new', 'text', createMockContext());

    expect(result).toEqual({ format: 'text', byteSize: 3 });
    expect(result).not.toHaveProperty('previousContent');
    expect(backend.write).toHaveBeenCalledWith('new', 'text', expect.any(AbortSignal));
  });

  it('omits previousContent when the prior text was empty', async () => {
    const backend = fakeBackend({
      read: { format: 'text', content: Buffer.alloc(0) },
      write: { format: 'text', byteSize: 3 },
    });
    const svc = new ClipboardService(backend);

    const result = await svc.write('new', 'text', createMockContext());

    expect(result).not.toHaveProperty('previousContent');
  });

  it('omits previousContent when the prior text exceeded the read size limit', async () => {
    const backend = fakeBackend({
      read: {
        format: 'text',
        content: Buffer.alloc(SIZE_LIMITS.READ_TEXT + 1, 'a'),
      },
      write: { format: 'text', byteSize: 3 },
    });
    const svc = new ClipboardService(backend);

    const result = await svc.write('new', 'text', createMockContext());

    expect(result).toEqual({ format: 'text', byteSize: 3 });
    expect(backend.write).toHaveBeenCalledWith('new', 'text', expect.any(AbortSignal));
  });

  it('returns prior text sitting exactly at the read size limit', async () => {
    const prior = 'a'.repeat(SIZE_LIMITS.READ_TEXT);
    const backend = fakeBackend({
      read: { format: 'text', content: Buffer.from(prior, 'utf8') },
      write: { format: 'text', byteSize: 3 },
    });
    const svc = new ClipboardService(backend);

    const result = await svc.write('new', 'text', createMockContext());

    expect(result.previousContent).toHaveLength(SIZE_LIMITS.READ_TEXT);
  });

  it('completes the write when the prior read fails unexpectedly', async () => {
    const backend = fakeBackend({
      read: new Error('osascript exited 1'),
      write: { format: 'html', byteSize: 12 },
    });
    const svc = new ClipboardService(backend);

    const result = await svc.write('<p>Hello</p>', 'html', createMockContext());

    expect(result).toEqual({ format: 'html', byteSize: 12 });
  });

  it('does not read the prior contents when the new content is over the write limit', async () => {
    const backend = fakeBackend({
      read: { format: 'text', content: Buffer.from('old') },
      write: { format: 'text', byteSize: 0 },
    });
    const svc = new ClipboardService(backend);

    await expect(
      svc.write('a'.repeat(SIZE_LIMITS.WRITE + 1), 'text', createMockContext()),
    ).rejects.toMatchObject({ _contentTooLarge: true });
    expect(backend.read).not.toHaveBeenCalled();
  });
});

describe('ClipboardService.clear (#24)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('delegates to the backend and reports a zero-byte cleared result', async () => {
    const backend = fakeBackend({ write: { format: 'text', byteSize: 0 } });
    const svc = new ClipboardService(backend);

    const result = await svc.clear(createMockContext());

    expect(result).toMatchObject({ byteSize: 0, cleared: true });
    expect(backend.clear).toHaveBeenCalledTimes(1);
    expect(backend.write).not.toHaveBeenCalled();
  });

  it('returns the plain text that was on the clipboard before the clear', async () => {
    const backend = fakeBackend({
      read: { format: 'text', content: Buffer.from('the old note') },
      write: { format: 'text', byteSize: 0 },
    });
    const svc = new ClipboardService(backend);

    const result = await svc.clear(createMockContext());

    expect(result).toEqual({ byteSize: 0, cleared: true, previousContent: 'the old note' });
  });

  it('reads the prior contents before clearing them', async () => {
    const order: string[] = [];
    const backend = fakeBackend({
      read: { format: 'text', content: Buffer.from('old') },
      write: { format: 'text', byteSize: 0 },
    });
    backend.read.mockImplementation(async () => {
      order.push('read');
      return { format: 'text' as const, content: Buffer.from('old') };
    });
    backend.clear.mockImplementation(async () => {
      order.push('clear');
    });
    const svc = new ClipboardService(backend);

    await svc.clear(createMockContext());

    expect(order).toEqual(['read', 'clear']);
  });

  it('clears a clipboard holding only an image, with no previousContent', async () => {
    const backend = fakeBackend({
      read: new Error('text format not found on clipboard'),
      write: { format: 'text', byteSize: 0 },
    });
    const svc = new ClipboardService(backend);

    const result = await svc.clear(createMockContext());

    expect(result).toEqual({ byteSize: 0, cleared: true });
    expect(backend.clear).toHaveBeenCalledTimes(1);
  });

  it('omits previousContent when the prior text was empty', async () => {
    const backend = fakeBackend({
      read: { format: 'text', content: Buffer.alloc(0) },
      write: { format: 'text', byteSize: 0 },
    });
    const svc = new ClipboardService(backend);

    await expect(svc.clear(createMockContext())).resolves.not.toHaveProperty('previousContent');
  });

  it('omits previousContent when the prior text exceeded the read size limit', async () => {
    const backend = fakeBackend({
      read: { format: 'text', content: Buffer.alloc(SIZE_LIMITS.READ_TEXT + 1, 'a') },
      write: { format: 'text', byteSize: 0 },
    });
    const svc = new ClipboardService(backend);

    const result = await svc.clear(createMockContext());

    expect(result).toEqual({ byteSize: 0, cleared: true });
  });

  it('propagates a backend clear failure', async () => {
    const backend = fakeBackend({ write: { format: 'text', byteSize: 0 } });
    backend.clear.mockRejectedValueOnce(new Error('xsel exited 1: cannot open display'));
    const svc = new ClipboardService(backend);

    await expect(svc.clear(createMockContext())).rejects.toThrow('xsel exited 1');
  });
});

describe('ClipboardService.read — bounded ranged reads (#7)', () => {
  /** A backend that honors the range the way the real ones do: slice + true total + revision. */
  function slicingBackend(full: Buffer, format: 'text' | 'image' = 'text') {
    const read = vi
      .fn()
      .mockImplementation(async (_format: string, range: { offset: number; limit: number }) => ({
        format,
        content: full.subarray(range.offset, range.offset + range.limit),
        totalByteSize: full.byteLength,
        revision: `rev-of-${full.byteLength}`,
      }));
    return {
      backend: {
        clear: vi.fn(),
        inspect: vi.fn(),
        read,
        write: vi.fn(),
      } as unknown as ClipboardBackend,
      read,
    };
  }

  it('unranged: requests limit + 1 bytes and throws content_too_large from the total, not the buffer', async () => {
    const { backend, read } = slicingBackend(Buffer.alloc(SIZE_LIMITS.READ_TEXT + 10, 'a'));
    const svc = new ClipboardService(backend);

    await expect(svc.read('text', createMockContext())).rejects.toMatchObject({
      _contentTooLarge: true,
      bytes: SIZE_LIMITS.READ_TEXT + 10,
      limit: SIZE_LIMITS.READ_TEXT,
    });
    expect(read).toHaveBeenCalledWith(
      'text',
      { offset: 0, limit: SIZE_LIMITS.READ_TEXT + 1 },
      undefined,
      expect.any(AbortSignal),
    );
  });

  it('unranged: content within the limit is one complete slice', async () => {
    const { backend } = slicingBackend(Buffer.from('hello world'));
    const result = await new ClipboardService(backend).read('text', createMockContext());
    expect(result).toEqual({
      format: 'text',
      content: Buffer.from('hello world'),
      byteSize: 11,
      totalByteSize: 11,
      complete: true,
      representationId: 'text:rev-of-11',
    });
  });

  it('ranged: first, middle, and exact-boundary final slices carry continuation metadata', async () => {
    const full = Buffer.from('0123456789ABCDEFGHIJ'); // 20 bytes
    const svc = new ClipboardService(slicingBackend(full).backend);
    const ctx = createMockContext();

    const first = await svc.read('text', ctx, { offset: 0, limit: 8 });
    expect(first.content.toString()).toBe('01234567');
    expect(first).toMatchObject({ byteSize: 8, totalByteSize: 20, complete: false, nextOffset: 8 });

    const middle = await svc.read('text', ctx, { offset: first.nextOffset ?? 0, limit: 8 });
    expect(middle.content.toString()).toBe('89ABCDEF');
    expect(middle).toMatchObject({ complete: false, nextOffset: 16 });

    const last = await svc.read('text', ctx, { offset: middle.nextOffset ?? 0, limit: 4 });
    expect(last.content.toString()).toBe('GHIJ');
    expect(last.complete).toBe(true);
    expect(last).not.toHaveProperty('nextOffset');
  });

  it('ranged: an offset at or past the end is an empty, complete slice with the real total', async () => {
    const svc = new ClipboardService(slicingBackend(Buffer.from('abc')).backend);
    for (const offset of [3, 999]) {
      const result = await svc.read('text', createMockContext(), { offset, limit: 8 });
      expect(result).toEqual({
        format: 'text',
        content: Buffer.alloc(0),
        byteSize: 0,
        totalByteSize: 3,
        complete: true,
        representationId: 'text:rev-of-3',
      });
    }
  });

  it('ranged: never splits a UTF-8 sequence and reassembles byte-identically', async () => {
    const original = Buffer.from('aé😀b', 'utf8'); // 1 + 2 + 4 + 1 = 8 bytes
    const svc = new ClipboardService(slicingBackend(original).backend);
    const ctx = createMockContext();
    const pieces: Buffer[] = [];
    const offsets: number[] = [];
    let offset = 0;
    for (;;) {
      const slice = await svc.read('text', ctx, { offset, limit: 4 });
      expect(slice.content.toString('utf8')).not.toContain('�');
      pieces.push(slice.content);
      offsets.push(offset);
      if (slice.complete) break;
      expect(slice.nextOffset).toBeGreaterThan(offset);
      offset = slice.nextOffset ?? offset;
    }
    // 'aé' | '😀' | 'b' — the 4-byte emoji is held back from the first window.
    expect(offsets).toEqual([0, 3, 7]);
    expect(Buffer.concat(pieces).equals(original)).toBe(true);
  });

  it('ranged: never throws content_too_large and clamps limit to the format size limit', async () => {
    const { backend, read } = slicingBackend(Buffer.alloc(SIZE_LIMITS.READ_TEXT + 10, 'a'));
    const svc = new ClipboardService(backend);
    const result = await svc.read('text', createMockContext(), {
      offset: 0,
      limit: Number.MAX_SAFE_INTEGER,
    });
    expect(read).toHaveBeenCalledWith(
      'text',
      { offset: 0, limit: SIZE_LIMITS.READ_TEXT },
      undefined,
      expect.any(AbortSignal),
    );
    expect(result.byteSize).toBe(SIZE_LIMITS.READ_TEXT);
    expect(result).toMatchObject({
      totalByteSize: SIZE_LIMITS.READ_TEXT + 10,
      complete: false,
      nextOffset: SIZE_LIMITS.READ_TEXT,
    });
  });

  it('ranged image: bytes are sliced raw, never trimmed as UTF-8', async () => {
    // 0x80-0xBF look like UTF-8 continuation bytes; an image window must keep them.
    const full = Buffer.from([0x89, 0x50, 0x80, 0x81, 0x82, 0x83, 0x84, 0x85]);
    const svc = new ClipboardService(slicingBackend(full, 'image').backend);
    const slice = await svc.read('image', createMockContext(), { offset: 2, limit: 4 });
    expect([...slice.content]).toEqual([0x80, 0x81, 0x82, 0x83]);
    expect(slice).toMatchObject({ byteSize: 4, totalByteSize: 8, complete: false, nextOffset: 6 });
  });
});

describe('ClipboardService.read — representationId (#38)', () => {
  function backendReturning(results: Array<{ format: 'text' | 'html'; revision: string }>) {
    const read = vi.fn();
    for (const { format, revision } of results) {
      read.mockResolvedValueOnce({
        format,
        content: Buffer.from('abcd'),
        totalByteSize: 8,
        revision,
      });
    }
    return new ClipboardService({
      clear: vi.fn(),
      inspect: vi.fn(),
      read,
      write: vi.fn(),
    } as unknown as ClipboardBackend);
  }

  it('composes the format and the backend revision into one token', async () => {
    const svc = backendReturning([{ format: 'text', revision: 'Zm9v' }]);
    const result = await svc.read('text', createMockContext(), { offset: 0, limit: 4 });
    expect(result.representationId).toBe('text:Zm9v');
  });

  it('the same revision read as another format is another token', async () => {
    const svc = backendReturning([
      { format: 'text', revision: 'same' },
      { format: 'html', revision: 'same' },
    ]);
    const ctx = createMockContext();
    const text = await svc.read('text', ctx);
    const html = await svc.read('html', ctx);
    expect(text.representationId).not.toBe(html.representationId);
  });

  it('carries the token on unranged, ranged, and past-the-end reads alike', async () => {
    const read = vi.fn(async (_format: string, range: { offset: number; limit: number }) => ({
      format: 'text' as const,
      content: Buffer.from('0123456789').subarray(range.offset, range.offset + range.limit),
      totalByteSize: 10,
      revision: 'r',
    }));
    const svc = new ClipboardService({
      clear: vi.fn(),
      inspect: vi.fn(),
      read,
      write: vi.fn(),
    } as unknown as ClipboardBackend);
    const ctx = createMockContext();
    for (const range of [undefined, { offset: 0, limit: 4 }, { offset: 50, limit: 4 }]) {
      expect((await svc.read('text', ctx, range)).representationId).toBe('text:r');
    }
  });

  it('a mid-read change the backend reports propagates as the typed outcome', async () => {
    const svc = new ClipboardService({
      clear: vi.fn(),
      inspect: vi.fn(),
      read: vi.fn().mockRejectedValue(
        Object.assign(new Error('changed'), {
          _clipboardOutcome: true,
          platform: 'macOS',
          category: 'representation_changed',
        }),
      ),
      write: vi.fn(),
    } as unknown as ClipboardBackend);
    await expect(svc.read('text', createMockContext())).rejects.toMatchObject({
      category: 'representation_changed',
    });
  });
});

/**
 * A backend holding one representation per clipboard item, sliced the way the
 * real ones slice. With no `item` it reads the clipboard whole the way macOS
 * does: text items joined by newlines, file paths listed one per line, any
 * other format from the first item. `item` reads that item alone, and an item
 * past the last fails `format_unavailable`, as the backends' contract says.
 */
function itemBackend(items: string[], revision = 'r', omittedPaths?: number) {
  const read = vi.fn(async (format: ClipboardFormat, range: ByteRange, item?: number) => {
    if (item !== undefined && item >= items.length) {
      throw clipboardOutcome('macOS', `${format} format not found on clipboard`, {
        category: 'format_unavailable',
      });
    }
    const whole =
      item !== undefined
        ? (items[item] ?? '')
        : format === 'text' || format === 'files'
          ? items.join('\n')
          : (items[0] ?? '');
    const full = Buffer.from(whole, 'utf8');
    const itemScope: ItemScope | undefined =
      item !== undefined || items.length <= 1
        ? undefined
        : format === 'files'
          ? 'all'
          : format === 'text' || format === 'rtf'
            ? 'joined'
            : 'first';
    return {
      format,
      content: full.subarray(range.offset, range.offset + range.limit),
      totalByteSize: full.byteLength,
      revision,
      itemCount: items.length,
      ...(itemScope && { itemScope }),
      ...(omittedPaths !== undefined && { omittedPaths }),
    } satisfies ReadResult;
  });
  return {
    read,
    svc: new ClipboardService({
      clear: vi.fn(),
      inspect: vi.fn(),
      read,
      write: vi.fn(),
    } as unknown as ClipboardBackend),
  };
}

/** Every slice of a ranged walk from offset 0, `limit` bytes at a time. */
async function walk(
  svc: ClipboardService,
  format: ClipboardFormat,
  limit: number,
  item?: number,
): Promise<Awaited<ReturnType<ClipboardService['read']>>[]> {
  const ctx = createMockContext();
  const slices: Awaited<ReturnType<ClipboardService['read']>>[] = [];
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const slice = await svc.read(format, ctx, { offset, limit }, item);
    slices.push(slice);
    if (slice.nextOffset !== undefined) expect(slice.nextOffset).toBeGreaterThan(offset);
    offset = slice.nextOffset;
  }
  return slices;
}

describe('ClipboardService.read — clipboard items (#57)', () => {
  it('characterization: a read with no item keeps the <format>:<revision> token', async () => {
    const { svc, read } = itemBackend(['one'], 'r');
    const result = await svc.read('text', createMockContext());
    expect(result.representationId).toBe('text:r');
    expect(read.mock.calls[0]?.[2]).toBeUndefined();
  });

  it('passes item to the backend beside the range', async () => {
    const { svc, read } = itemBackend(['a', 'b', 'c']);
    await svc.read('html', createMockContext(), undefined, 2);
    expect(read).toHaveBeenCalledWith(
      'html',
      { offset: 0, limit: SIZE_LIMITS.READ_TEXT + 1 },
      2,
      expect.any(AbortSignal),
    );
    await svc.read('image', createMockContext(), { offset: 4, limit: 8 }, 0);
    expect(read).toHaveBeenLastCalledWith(
      'image',
      { offset: 4, limit: 8 },
      0,
      expect.any(AbortSignal),
    );
  });

  it('encodes item in representationId, so each item and the whole clipboard are different tokens', async () => {
    const { svc } = itemBackend(['a', 'b'], 'r');
    const ctx = createMockContext();
    const tokens = [
      (await svc.read('text', ctx)).representationId,
      (await svc.read('text', ctx, undefined, 0)).representationId,
      (await svc.read('text', ctx, undefined, 1)).representationId,
    ];
    expect(tokens).toEqual(['text:r', 'text#0:r', 'text#1:r']);
    expect(new Set(tokens).size).toBe(3);
  });

  it('carries itemCount and itemScope from the backend, and no itemScope for one item or a given item', async () => {
    const { svc } = itemBackend(['<p>0</p>', '<p>1</p>', '<p>2</p>']);
    const ctx = createMockContext();
    expect(await svc.read('html', ctx)).toMatchObject({
      content: Buffer.from('<p>0</p>'),
      itemCount: 3,
      itemScope: 'first',
    });
    const one = await svc.read('html', ctx, undefined, 1);
    expect(one).toMatchObject({ content: Buffer.from('<p>1</p>'), itemCount: 3 });
    expect(one).not.toHaveProperty('itemScope');

    const single = await itemBackend(['only']).svc.read('text', ctx);
    expect(single.itemCount).toBe(1);
    expect(single).not.toHaveProperty('itemScope');
    expect(single).not.toHaveProperty('omittedPaths');
  });

  it('a multi-slice text walk with item stays on that item and keeps one token across slices', async () => {
    const { svc } = itemBackend(['AAAAAAAAAA', 'bé😀cdefgh€ij', 'CCCCCCCCCC'], 'r');
    const slices = await walk(svc, 'text', 4, 1);
    expect(slices.length).toBeGreaterThanOrEqual(3);
    expect(new Set(slices.map((s) => s.representationId))).toEqual(new Set(['text#1:r']));
    for (const slice of slices) expect(slice.content.toString('utf8')).not.toContain('�');
    expect(Buffer.concat(slices.map((s) => s.content)).toString('utf8')).toBe('bé😀cdefgh€ij');
  });

  it('an item past the last propagates the backend format_unavailable outcome', async () => {
    const { svc } = itemBackend(['a', 'b', 'c']);
    await expect(svc.read('text', createMockContext(), undefined, 3)).rejects.toMatchObject({
      category: 'format_unavailable',
    });
  });
});

describe('ClipboardService.read — files (#59)', () => {
  const paths = ['/Users/me/doc 0.txt', '/Users/me/dossier é/😀 notes.md', '/tmp/ünïcode.pdf'];

  it('characterization: an unranged files read is held to the text size limit', async () => {
    const huge = Array.from({ length: 20_000 }, (_, i) => `/very/long/path/number/${i}.txt`);
    const { svc, read } = itemBackend(huge);
    await expect(svc.read('files', createMockContext())).rejects.toMatchObject({
      _contentTooLarge: true,
      limit: SIZE_LIMITS.READ_TEXT,
      format: 'files',
    });
    expect(read.mock.calls[0]?.slice(0, 2)).toEqual([
      'files',
      { offset: 0, limit: SIZE_LIMITS.READ_TEXT + 1 },
    ]);
  });

  it('characterization: a ranged files read clamps its limit to the text size limit', async () => {
    const { svc, read } = itemBackend(paths);
    await svc.read('files', createMockContext(), { offset: 0, limit: Number.MAX_SAFE_INTEGER });
    expect(read.mock.calls[0]?.[1]).toEqual({ offset: 0, limit: SIZE_LIMITS.READ_TEXT });
  });

  it('characterization: a multi-slice files walk never splits a UTF-8 path and reassembles exactly', async () => {
    const { svc } = itemBackend(paths, 'r');
    const slices = await walk(svc, 'files', 5);
    expect(slices.length).toBeGreaterThanOrEqual(10);
    for (const slice of slices) expect(slice.content.toString('utf8')).not.toContain('�');
    expect(Buffer.concat(slices.map((s) => s.content)).toString('utf8')).toBe(paths.join('\n'));
    expect(slices.at(-1)).toMatchObject({ complete: true });
    expect(slices.at(-1)).not.toHaveProperty('nextOffset');
  });

  it('a files walk with no item reports every item, and with item reads that item alone', async () => {
    const { svc } = itemBackend(paths, 'r');
    const whole = await walk(svc, 'files', 7);
    expect(new Set(whole.map((s) => s.representationId))).toEqual(new Set(['files:r']));
    for (const slice of whole) expect(slice).toMatchObject({ itemCount: 3, itemScope: 'all' });

    const second = await walk(svc, 'files', 7, 1);
    expect(second.length).toBeGreaterThanOrEqual(3);
    expect(new Set(second.map((s) => s.representationId))).toEqual(new Set(['files#1:r']));
    expect(Buffer.concat(second.map((s) => s.content)).toString('utf8')).toBe(paths[1]);
    for (const slice of second) expect(slice).not.toHaveProperty('itemScope');
  });

  it('carries the count of paths left out for a line break', async () => {
    const { svc } = itemBackend(['/a', '/b'], 'r', 2);
    expect(await svc.read('files', createMockContext())).toMatchObject({ omittedPaths: 2 });
  });
});

/** Intercept `AbortSignal.timeout` with controllable AbortControllers so deadline tests never sleep. */
function controlTimeouts() {
  const timeouts: Array<{ controller: AbortController; ms: number }> = [];
  const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
    const controller = new AbortController();
    timeouts.push({ controller, ms });
    return controller.signal;
  });
  return { timeouts, spy };
}

/** Wait until `signal` aborts, rejecting with its reason (models a hung backend helper). */
function waitForAbort(signal?: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
      return;
    }
    signal?.addEventListener(
      'abort',
      () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' })),
      { once: true },
    );
  });
}

describe('ClipboardService — deadlines, cancellation, and pre-write budget (#63)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to 20 s call deadline and 5 s pre-write budget', () => {
    expect(CALL_TIMEOUT_MS).toBe(20_000);
    expect(PRE_WRITE_TIMEOUT_MS).toBe(5_000);
  });

  it('inspect and read throw clipboard_timeout on 20 s deadline expiry', async () => {
    const { timeouts } = controlTimeouts();
    const backend: ClipboardBackend = {
      platform: 'macOS',
      inspect: vi.fn((signal?: AbortSignal) => waitForAbort(signal)),
      listTypes: vi.fn(),
      read: vi.fn((_f, _r, _i, signal?: AbortSignal) => waitForAbort(signal)),
      readRaw: vi.fn((_t, _r, _i, signal?: AbortSignal) => waitForAbort(signal)),
      write: vi.fn(),
      clear: vi.fn(),
    };
    const svc = new ClipboardService(backend);

    const inspectPromise = svc.inspect(createMockContext());
    expect(timeouts[0]?.ms).toBe(CALL_TIMEOUT_MS);
    timeouts[0]?.controller.abort(new DOMException('timed out', 'TimeoutError'));
    await expect(inspectPromise).rejects.toMatchObject({
      _clipboardOutcome: true,
      category: 'clipboard_timeout',
      platform: 'macOS',
    });

    const readPromise = svc.read('text', createMockContext());
    expect(timeouts[1]?.ms).toBe(CALL_TIMEOUT_MS);
    timeouts[1]?.controller.abort(new DOMException('timed out', 'TimeoutError'));
    await expect(readPromise).rejects.toMatchObject({
      _clipboardOutcome: true,
      category: 'clipboard_timeout',
      platform: 'macOS',
    });
  });

  it('ctx.signal.aborted always wins over callDeadline and propagates raw abort, never clipboard_timeout', async () => {
    const { timeouts } = controlTimeouts();
    const backend: ClipboardBackend = {
      platform: 'macOS',
      inspect: vi.fn((signal?: AbortSignal) => waitForAbort(signal)),
      listTypes: vi.fn(),
      read: vi.fn((_f, _r, _i, signal?: AbortSignal) => waitForAbort(signal)),
      readRaw: vi.fn((_t, _r, _i, signal?: AbortSignal) => waitForAbort(signal)),
      write: vi.fn(),
      clear: vi.fn(),
    };
    const svc = new ClipboardService(backend);
    const caller = new AbortController();
    const ctx = createMockContext({ signal: caller.signal });

    const readPromise = svc.read('text', ctx);
    // Abort BOTH caller and callDeadline; caller cancellation must win.
    timeouts[0]?.controller.abort(new DOMException('timed out', 'TimeoutError'));
    caller.abort(new DOMException('client disconnected', 'AbortError'));

    const err = await readPromise.catch((caught: unknown) => caught);
    expect(err).not.toHaveProperty('category', 'clipboard_timeout');
    expect(err).toMatchObject({ name: 'AbortError' });
  });

  it('withCallDeadline shares one 20 s AbortSignal.timeout across inspect and multiple reads', async () => {
    const { timeouts } = controlTimeouts();
    let resolveTextStarted!: () => void;
    const textStarted = new Promise<void>((resolve) => {
      resolveTextStarted = resolve;
    });
    const backend: ClipboardBackend = {
      platform: 'macOS',
      inspect: vi.fn(async () => ({
        primaryFormat: 'image' as const,
        availableFormats: ['text' as const, 'image' as const],
        itemCount: 1,
        rawTypes: [],
      })),
      listTypes: vi.fn(),
      read: vi.fn((format, _r, _i, signal?: AbortSignal) => {
        if (format === 'image') {
          return Promise.reject(
            clipboardOutcome('macOS', 'absent', { category: 'format_unavailable' }),
          );
        }
        resolveTextStarted();
        return waitForAbort(signal);
      }),
      readRaw: vi.fn(),
      write: vi.fn(),
      clear: vi.fn(),
    };
    const svc = new ClipboardService(backend);
    const ctx = createMockContext();

    const run = svc.withCallDeadline(ctx, async () => {
      await svc.inspect(ctx);
      try {
        await svc.read('image', ctx);
      } catch {
        return await svc.read('text', ctx);
      }
      return;
    });

    await textStarted;
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]?.ms).toBe(CALL_TIMEOUT_MS);

    timeouts[0]?.controller.abort(new DOMException('timed out', 'TimeoutError'));
    await expect(run).rejects.toMatchObject({
      _clipboardOutcome: true,
      category: 'clipboard_timeout',
    });
  });

  it('pre-write capture uses 5 s sub-deadline; expiry lets write and clear proceed with priorTimedOut: true', async () => {
    const { timeouts } = controlTimeouts();
    const backend = fakeBackend({ write: { format: 'text', byteSize: 3 } });
    backend.read.mockImplementation((_f, _r, _i, signal?: AbortSignal) => waitForAbort(signal));
    const svc = new ClipboardService(backend);

    // Write path
    const writePromise = svc.write('new', 'text', createMockContext());
    expect(timeouts.map((t) => t.ms)).toEqual([CALL_TIMEOUT_MS, PRE_WRITE_TIMEOUT_MS]);
    timeouts[1]?.controller.abort(new DOMException('pre-write timeout', 'TimeoutError'));
    const writeResult = await writePromise;
    expect(writeResult).toEqual({ format: 'text', byteSize: 3, priorTimedOut: true });
    expect(writeResult).not.toHaveProperty('previousContent');
    expect(backend.write).toHaveBeenCalledTimes(1);

    // Clear path
    const clearPromise = svc.clear(createMockContext());
    expect(timeouts.slice(2).map((t) => t.ms)).toEqual([CALL_TIMEOUT_MS, PRE_WRITE_TIMEOUT_MS]);
    timeouts[3]?.controller.abort(new DOMException('pre-write timeout', 'TimeoutError'));
    const clearResult = await clearPromise;
    expect(clearResult).toEqual({ byteSize: 0, cleared: true, priorTimedOut: true });
    expect(clearResult).not.toHaveProperty('previousContent');
    expect(backend.clear).toHaveBeenCalledTimes(1);
  });

  it('caller cancellation during or right after pre-write skips backend.write and backend.clear', async () => {
    controlTimeouts();
    const backend = fakeBackend({ write: { format: 'text', byteSize: 3 } });
    backend.read.mockImplementation((_f, _r, _i, signal?: AbortSignal) => waitForAbort(signal));
    const svc = new ClipboardService(backend);

    // Abort during pre-write read
    const caller1 = new AbortController();
    const writePromise = svc.write('new', 'text', createMockContext({ signal: caller1.signal }));
    caller1.abort();
    await expect(writePromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(backend.write).not.toHaveBeenCalled();

    // Abort right as pre-write read resolves (before backend.clear starts)
    const caller2 = new AbortController();
    backend.read.mockImplementationOnce(async () => {
      caller2.abort();
      return {
        format: 'text',
        content: Buffer.from('old'),
        totalByteSize: 3,
        revision: 'r',
        itemCount: 1,
      };
    });
    const clearPromise = svc.clear(createMockContext({ signal: caller2.signal }));
    await expect(clearPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(backend.clear).not.toHaveBeenCalled();
  });

  it('once backend.write or backend.clear starts, it receives only callDeadline (not ctx.signal)', async () => {
    const { timeouts } = controlTimeouts();
    let writeSignal: AbortSignal | undefined;
    let finishWrite!: () => void;
    let resolveWriteStarted!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      resolveWriteStarted = resolve;
    });
    const backend = fakeBackend({
      read: {
        format: 'text',
        content: Buffer.from('prior'),
        itemCount: 1,
        revision: 'r',
        totalByteSize: 5,
      },
      write: { format: 'text', byteSize: 3 },
    });
    backend.write.mockImplementation((_c, _f, signal?: AbortSignal) => {
      writeSignal = signal;
      resolveWriteStarted();
      return new Promise((resolve) => {
        finishWrite = () => resolve({ format: 'text', byteSize: 3 });
      });
    });

    const svc = new ClipboardService(backend);
    const caller = new AbortController();
    const writePromise = svc.write('new', 'text', createMockContext({ signal: caller.signal }));

    await writeStarted;
    expect(writeSignal).toBe(timeouts[0]?.controller.signal);

    // Caller disconnects while write is in flight: writeSignal must NOT abort.
    caller.abort();
    expect(writeSignal?.aborted).toBe(false);

    finishWrite();
    await expect(writePromise).resolves.toEqual({
      format: 'text',
      byteSize: 3,
      previousContent: 'prior',
    });
  });

  it('callDeadline expiry during backend.write or backend.clear throws clipboard_timeout with captured previousContent', async () => {
    const { timeouts } = controlTimeouts();
    let resolveWriteStarted!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      resolveWriteStarted = resolve;
    });
    let resolveClearStarted!: () => void;
    const clearStarted = new Promise<void>((resolve) => {
      resolveClearStarted = resolve;
    });
    const backend = fakeBackend({
      read: {
        format: 'text',
        content: Buffer.from('saved prior'),
        itemCount: 1,
        revision: 'r',
        totalByteSize: 11,
      },
      write: { format: 'text', byteSize: 3 },
    });
    backend.platform = 'macOS';
    backend.write.mockImplementation((_c, _f, signal?: AbortSignal) => {
      resolveWriteStarted();
      return waitForAbort(signal);
    });
    backend.clear.mockImplementation((signal?: AbortSignal) => {
      resolveClearStarted();
      return waitForAbort(signal);
    });

    const svc = new ClipboardService(backend);

    // Write times out after prior text was captured -> previousContent rides error.
    const writePromise = svc.write('new', 'text', createMockContext());
    await writeStarted;
    timeouts[0]?.controller.abort(new DOMException('timed out', 'TimeoutError'));
    await expect(writePromise).rejects.toMatchObject({
      _clipboardOutcome: true,
      category: 'clipboard_timeout',
      platform: 'macOS',
      previousContent: 'saved prior',
      message: expect.stringMatching(/empty or partly written/),
    });

    // Clear times out when pre-write also timed out -> no previousContent on error.
    backend.read.mockImplementationOnce((_f, _r, _i, signal?: AbortSignal) => waitForAbort(signal));
    const clearPromise = svc.clear(createMockContext());
    timeouts[3]?.controller.abort(new DOMException('pre-write timeout', 'TimeoutError'));
    await clearStarted;
    timeouts[2]?.controller.abort(new DOMException('timed out', 'TimeoutError'));
    const clearErr = await clearPromise.catch((caught: unknown) => caught);
    expect(clearErr).toMatchObject({
      _clipboardOutcome: true,
      category: 'clipboard_timeout',
      message: expect.stringMatching(/empty or partly written/),
    });
    expect(clearErr).not.toHaveProperty('previousContent');
  });
});

describe('ClipboardService — previousFormats (#65) and confidential omission (#64)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists raw types before priorText and reports previousFormats in FORMAT_PRIORITY order', async () => {
    const order: string[] = [];
    const backend = fakeBackend({
      platform: 'macOS',
      listTypes: [
        'public.file-url',
        'public.png',
        'public.html',
        'public.rtf',
        'public.utf8-plain-text',
      ],
      read: { format: 'text', content: Buffer.from('prior') },
      write: { format: 'text', byteSize: 3 },
    });
    backend.listTypes.mockImplementation(async () => {
      order.push('listTypes');
      return [
        'public.file-url',
        'public.png',
        'public.html',
        'public.rtf',
        'public.utf8-plain-text',
      ];
    });
    backend.read.mockImplementation(async () => {
      order.push('read');
      return {
        format: 'text' as const,
        content: Buffer.from('prior'),
        totalByteSize: 5,
        revision: 'r1',
        itemCount: 1,
      };
    });
    backend.write.mockImplementation(async () => {
      order.push('write');
      return { format: 'text' as const, byteSize: 3 };
    });

    const svc = new ClipboardService(backend);
    const result = await svc.write('new', 'text', createMockContext());

    expect(order).toEqual(['listTypes', 'read', 'write']);
    expect(result).toEqual({
      format: 'text',
      byteSize: 3,
      previousContent: 'prior',
      previousFormats: ['text', 'rtf', 'html', 'image', 'files'],
    });
  });

  it('skips priorText when previousFormats lacks text (image, files, empty, non-standard)', async () => {
    for (const [platform, rawTypes, expectedFormats, expectedUnrecognized] of [
      ['macOS', ['public.png'], ['image'], undefined],
      ['macOS', ['public.file-url'], ['files'], undefined],
      ['macOS', [], [], undefined],
      ['macOS', ['com.adobe.pdf'], [], true],
      [
        'Linux X11',
        [
          'TARGETS',
          'TIMESTAMP',
          'MULTIPLE',
          'SAVE_TARGETS',
          'DELETE',
          'INSERT_PROPERTY',
          'INSERT_SELECTION',
        ],
        [],
        undefined,
      ],
      ['Linux X11', ['TARGETS', 'TIMESTAMP', 'image/jpeg'], [], true],
      [
        'Linux Wayland',
        [
          'TARGETS',
          'TIMESTAMP',
          'MULTIPLE',
          'SAVE_TARGETS',
          'DELETE',
          'INSERT_PROPERTY',
          'INSERT_SELECTION',
        ],
        [],
        undefined,
      ],
      ['Linux Wayland', ['TARGETS', 'image/jpeg'], [], true],
    ] as const) {
      const backend = fakeBackend({
        platform,
        listTypes: [...rawTypes],
        read: { format: 'text', content: Buffer.from('should not be read') },
        write: { format: 'text', byteSize: 3 },
      });
      const svc = new ClipboardService(backend);
      const res = await svc.write('new', 'text', createMockContext());
      expect(backend.read).not.toHaveBeenCalled();
      expect(res.previousFormats).toEqual(expectedFormats);
      expect(res.priorHadUnrecognizedTypes).toBe(expectedUnrecognized);
      expect(res).not.toHaveProperty('previousContent');
    }
  });

  it('handles pre-write timeout during listTypes (omits previousFormats) vs during read (keeps previousFormats)', async () => {
    const { timeouts } = controlTimeouts();
    const backend = fakeBackend({
      platform: 'Linux X11',
      write: { format: 'text', byteSize: 3 },
    });
    backend.listTypes.mockImplementationOnce((signal?: AbortSignal) => waitForAbort(signal));
    const svc = new ClipboardService(backend);

    const p1 = svc.write('new', 'text', createMockContext());
    expect(timeouts.map((t) => t.ms)).toEqual([CALL_TIMEOUT_MS, PRE_WRITE_TIMEOUT_MS]);
    timeouts[1]?.controller.abort(new DOMException('pre-write timeout', 'TimeoutError'));
    const r1 = await p1;
    expect(r1).toEqual({ format: 'text', byteSize: 3, priorTimedOut: true });
    expect(r1).not.toHaveProperty('previousFormats');
    expect(backend.read).not.toHaveBeenCalled();

    let readStarted!: () => void;
    const waitRead = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    backend.listTypes.mockResolvedValueOnce(['UTF8_STRING', 'image/png']);
    backend.read.mockImplementationOnce((_f, _r, _i, signal?: AbortSignal) => {
      readStarted();
      return waitForAbort(signal);
    });
    const p2 = svc.clear(createMockContext());
    await waitRead;
    timeouts[3]?.controller.abort(new DOMException('pre-write timeout', 'TimeoutError'));
    const r2 = await p2;
    expect(r2).toEqual({
      byteSize: 0,
      cleared: true,
      previousFormats: ['text', 'image'],
      priorTimedOut: true,
    });
  });

  it('macOS ConcealedType and Windows ExcludeClipboardContentFromMonitorProcessing skip priorText and omit previousContent', async () => {
    for (const [platform, rawTypes] of [
      ['macOS', ['public.utf8-plain-text', 'org.nspasteboard.ConcealedType']],
      ['Windows', ['UnicodeText', 'ExcludeClipboardContentFromMonitorProcessing']],
    ] as const) {
      const backend = fakeBackend({
        platform,
        listTypes: [...rawTypes],
        read: { format: 'text', content: Buffer.from('top-secret') },
        write: { format: 'text', byteSize: 3 },
      });
      const svc = new ClipboardService(backend);
      const res = await svc.write('new', 'text', createMockContext());
      expect(backend.read).not.toHaveBeenCalled();
      expect(res).toEqual({
        format: 'text',
        byteSize: 3,
        previousFormats: ['text'],
        priorConfidential: true,
      });
      expect(res).not.toHaveProperty('previousContent');
    }
  });

  it('macOS TransientType and AutoGeneratedType alone are NOT confidential', async () => {
    for (const marker of ['org.nspasteboard.TransientType', 'org.nspasteboard.AutoGeneratedType']) {
      const backend = fakeBackend({
        platform: 'macOS',
        listTypes: ['public.utf8-plain-text', marker],
        read: { format: 'text', content: Buffer.from('ordinary') },
        write: { format: 'text', byteSize: 3 },
      });
      const svc = new ClipboardService(backend);
      const res = await svc.write('new', 'text', createMockContext());
      expect(res).toEqual({
        format: 'text',
        byteSize: 3,
        previousContent: 'ordinary',
        previousFormats: ['text'],
      });
    }
  });

  it('Windows CanIncludeInClipboardHistory reads text and omits confidential text on both success and #63 write timeout', async () => {
    const { timeouts } = controlTimeouts();
    const backend = fakeBackend({
      platform: 'Windows',
      listTypes: ['UnicodeText', 'CanIncludeInClipboardHistory'],
      read: {
        format: 'text',
        content: Buffer.from('secret-pw'),
        confidential: true,
        itemCount: 1,
        revision: 'r',
        totalByteSize: 9,
      },
      write: { format: 'text', byteSize: 3 },
    });
    const svc = new ClipboardService(backend);

    const res = await svc.write('new', 'text', createMockContext());
    expect(backend.read).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      format: 'text',
      byteSize: 3,
      previousFormats: ['text'],
      priorConfidential: true,
    });
    expect(res).not.toHaveProperty('previousContent');

    // Also verify confidential text NEVER enters #63 write-timeout error data.
    let writeStarted!: () => void;
    const waitWrite = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    backend.write.mockImplementationOnce((_c, _f, signal?: AbortSignal) => {
      writeStarted();
      return waitForAbort(signal);
    });
    const pending = svc.write('new', 'text', createMockContext());
    await waitWrite;
    timeouts[2]?.controller.abort(new DOMException('timed out', 'TimeoutError'));
    const err = await pending.catch((caught: unknown) => caught);
    expect(err).toMatchObject({ _clipboardOutcome: true, category: 'clipboard_timeout' });
    expect(err).not.toHaveProperty('previousContent');
  });

  it('Linux double-listing handles all confidential transition cases accurately', async () => {
    // 1. Listed on 1st listing and returns "secret" -> confidential, skips text read.
    {
      const hint = vi.fn().mockResolvedValueOnce(true);
      const backend = fakeBackend({
        platform: 'Linux X11',
        listTypes: ['UTF8_STRING', 'x-kde-passwordManagerHint'],
        read: { format: 'text', content: Buffer.from('pw') },
        readConfidentialHint: hint,
        write: { format: 'text', byteSize: 1 },
      });
      const res = await new ClipboardService(backend).write('x', 'text', createMockContext());
      expect(res).toEqual({
        format: 'text',
        byteSize: 1,
        previousFormats: ['text'],
        priorConfidential: true,
      });
      expect(backend.read).not.toHaveBeenCalled();
    }

    // 2. Listed on 1st listing and hint read fails -> confidential, skips text read.
    {
      const hint = vi.fn().mockRejectedValueOnce(new Error('conversion failed'));
      const backend = fakeBackend({
        platform: 'Linux Wayland',
        listTypes: ['text/plain', 'x-kde-passwordManagerHint'],
        read: { format: 'text', content: Buffer.from('pw') },
        readConfidentialHint: hint,
        write: { format: 'text', byteSize: 1 },
      });
      const res = await new ClipboardService(backend).write('x', 'text', createMockContext());
      expect(res).toEqual({
        format: 'text',
        byteSize: 1,
        previousFormats: ['text'],
        priorConfidential: true,
      });
      expect(backend.read).not.toHaveBeenCalled();
    }

    // 3. 1st listing clean -> text read -> 2nd listing fails -> omit previousContent WITHOUT false confidential claim.
    {
      const hint = vi.fn();
      const backend = fakeBackend({
        platform: 'Linux X11',
        read: { format: 'text', content: Buffer.from('maybe') },
        readConfidentialHint: hint,
        write: { format: 'text', byteSize: 1 },
      });
      backend.listTypes
        .mockResolvedValueOnce(['UTF8_STRING'])
        .mockRejectedValueOnce(new Error('xclip exited 1'));
      const res = await new ClipboardService(backend).write('x', 'text', createMockContext());
      expect(res).toEqual({ format: 'text', byteSize: 1, previousFormats: ['text'] });
      expect(res).not.toHaveProperty('previousContent');
      expect(res).not.toHaveProperty('priorConfidential');
    }

    // 4. 1st listing clean -> text read -> 2nd listing newly lists hint -> confidential, omit previousContent.
    {
      const hint = vi.fn();
      const backend = fakeBackend({
        platform: 'Linux X11',
        read: { format: 'text', content: Buffer.from('raced-secret') },
        readConfidentialHint: hint,
        write: { format: 'text', byteSize: 1 },
      });
      backend.listTypes
        .mockResolvedValueOnce(['UTF8_STRING'])
        .mockResolvedValueOnce(['UTF8_STRING', 'x-kde-passwordManagerHint']);
      const res = await new ClipboardService(backend).write('x', 'text', createMockContext());
      expect(res).toEqual({
        format: 'text',
        byteSize: 1,
        previousFormats: ['text'],
        priorConfidential: true,
      });
      expect(hint).not.toHaveBeenCalled();
    }

    // 5. 1st listing had non-secret hint -> text read -> 2nd listing still lists hint -> re-reads:
    //    (a) flipped to secret -> confidential; (b) re-read fails -> confidential; (c) still non-secret -> kept!
    for (const [outcome, expectKept] of [
      ['secret', false],
      ['fail', false],
      ['public', true],
    ] as const) {
      const hint = vi.fn().mockResolvedValueOnce(false);
      if (outcome === 'secret') hint.mockResolvedValueOnce(true);
      else if (outcome === 'fail') hint.mockRejectedValueOnce(new Error('read failed'));
      else hint.mockResolvedValueOnce(false);

      const backend = fakeBackend({
        platform: 'Linux Wayland',
        read: { format: 'text', content: Buffer.from('note') },
        readConfidentialHint: hint,
        write: { format: 'text', byteSize: 1 },
      });
      backend.listTypes
        .mockResolvedValueOnce(['text/plain', 'x-kde-passwordManagerHint'])
        .mockResolvedValueOnce(['text/plain', 'x-kde-passwordManagerHint']);
      const res = await new ClipboardService(backend).write('x', 'text', createMockContext());
      expect(hint).toHaveBeenCalledTimes(2);
      if (expectKept) {
        expect(res).toEqual({
          format: 'text',
          byteSize: 1,
          previousContent: 'note',
          previousFormats: ['text'],
        });
      } else {
        expect(res).toEqual({
          format: 'text',
          byteSize: 1,
          previousFormats: ['text'],
          priorConfidential: true,
        });
      }
    }
  });

  it('passes confidential: true through ClipboardService.read()', async () => {
    const backend = fakeBackend({
      read: {
        format: 'text',
        content: Buffer.from('pw'),
        confidential: true,
        itemCount: 1,
        revision: 'r',
        totalByteSize: 2,
      },
      write: { format: 'text', byteSize: 0 },
    });
    const res = await new ClipboardService(backend).read('text', createMockContext());
    expect(res.confidential).toBe(true);
  });

  it('marks priorTextEmpty when replacing zero-byte plain text so write does not warn about lost text', async () => {
    const backend = fakeBackend({
      platform: 'macOS',
      listTypes: ['public.utf8-plain-text'],
      read: { format: 'text', content: Buffer.alloc(0), totalByteSize: 0 },
      write: { format: 'text', byteSize: 5 },
    });
    const res = await new ClipboardService(backend).write('hello', 'text', createMockContext());
    expect(res).toEqual({
      format: 'text',
      byteSize: 5,
      previousFormats: ['text'],
      priorTextEmpty: true,
    });
    expect(res).not.toHaveProperty('previousContent');
  });
});

describe('ClipboardService — image maxDimension scaling (#66)', () => {
  it('fetches up to 64 MiB + 1, scales PNG, encodes maxDimension in representationId, and supports ranged continuations', async () => {
    const src = buildSolidPng(120, 60);
    const backend = fakeBackend({
      platform: 'macOS',
      read: {
        format: 'image',
        content: src,
        totalByteSize: src.byteLength,
        revision: '42',
        itemCount: 2,
        itemScope: 'first',
        width: 120,
        height: 60,
        confidential: true,
      },
      write: { format: 'text', byteSize: 0 },
    });
    const svc = new ClipboardService(backend);
    const whole = await svc.read('image', createMockContext(), undefined, undefined, 40);

    expect(backend.read).toHaveBeenCalledWith(
      'image',
      { offset: 0, limit: MAX_SCALE_SOURCE_BYTES + 1 },
      undefined,
      expect.any(AbortSignal),
    );
    expect(whole.width).toBe(40);
    expect(whole.height).toBe(20);
    expect(whole.scaledFrom).toEqual({ width: 120, height: 60 });
    expect(whole.representationId).toBe('image@40:42');
    expect(whole.confidential).toBe(true);
    expect(whole.itemScope).toBe('first');
    expect(whole.complete).toBe(true);

    // Sliced continuations reassemble the exact scaled PNG bytes.
    const part1 = await svc.read('image', createMockContext(), { offset: 0, limit: 32 }, 1, 40);
    expect(part1.representationId).toBe('image#1@40:42');
    expect(part1.complete).toBe(false);
    expect(part1.nextOffset).toBe(32);
    const part2 = await svc.read(
      'image',
      createMockContext(),
      { offset: part1.nextOffset!, limit: 10_000 },
      1,
      40,
    );
    expect(part2.complete).toBe(true);
    expect(Buffer.concat([part1.content, part2.content]).equals(whole.content)).toBe(true);
  });

  it('keeps original bytes and omits scaledFrom when already within maxDimension, while still tagging representationId', async () => {
    const src = buildSolidPng(20, 10);
    const backend = fakeBackend({
      platform: 'macOS',
      read: {
        format: 'image',
        content: src,
        totalByteSize: src.byteLength,
        revision: 'r9',
        itemCount: 1,
        width: 20,
        height: 10,
      },
      write: { format: 'text', byteSize: 0 },
    });
    const res = await new ClipboardService(backend).read(
      'image',
      createMockContext(),
      undefined,
      undefined,
      100,
    );
    expect(res.content.equals(src)).toBe(true);
    expect(res.scaledFrom).toBeUndefined();
    expect(res.representationId).toBe('image@100:r9');
  });

  it('ignores maxDimension on non-image reads without altering representationId', async () => {
    const backend = fakeBackend({
      platform: 'macOS',
      read: {
        format: 'text',
        content: Buffer.from('hello'),
        totalByteSize: 5,
        revision: 'r1',
        itemCount: 1,
      },
      write: { format: 'text', byteSize: 0 },
    });
    const res = await new ClipboardService(backend).read(
      'text',
      createMockContext(),
      undefined,
      undefined,
      128,
    );
    expect(res.representationId).toBe('text:r1');
    expect(res.scaledFrom).toBeUndefined();
    expect(backend.read).toHaveBeenCalledWith(
      'text',
      { offset: 0, limit: SIZE_LIMITS.READ_TEXT + 1 },
      undefined,
      expect.any(AbortSignal),
    );
  });

  it('throws ContentTooLargeError with scaleCap for >64 MiB source, >64 MP source, and >5 MiB scaled result', async () => {
    const overBytesBackend = fakeBackend({
      platform: 'macOS',
      read: {
        format: 'image',
        content: Buffer.alloc(16),
        totalByteSize: MAX_SCALE_SOURCE_BYTES + 1,
        revision: 'r1',
        itemCount: 1,
      },
      write: { format: 'text', byteSize: 0 },
    });
    const errBytes = await new ClipboardService(overBytesBackend)
      .read('image', createMockContext(), undefined, undefined, 128)
      .catch((e: unknown) => e);
    expect(isContentTooLarge(errBytes)).toBe(true);
    expect(errBytes).toMatchObject({ scaleCap: 'source_bytes', limit: MAX_SCALE_SOURCE_BYTES });

    const overPixels = buildPng(8001, 8000);
    const overPixelsBackend = fakeBackend({
      platform: 'macOS',
      read: {
        format: 'image',
        content: overPixels,
        totalByteSize: overPixels.byteLength,
        revision: 'r2',
        itemCount: 1,
      },
      write: { format: 'text', byteSize: 0 },
    });
    const errPixels = await new ClipboardService(overPixelsBackend)
      .read('image', createMockContext(), undefined, undefined, 128)
      .catch((e: unknown) => e);
    expect(isContentTooLarge(errPixels)).toBe(true);
    expect(errPixels).toMatchObject({
      scaleCap: 'source_pixels',
      pixels: 64_008_000,
      pixelLimit: MAX_SCALE_SOURCE_PIXELS,
    });

    // Already within maxDimension (>5 MiB buffer with small valid IHDR) trips unscaled_bytes when unranged.
    const bigHeader = buildSolidPng(4, 4);
    const padded = Buffer.concat([bigHeader, Buffer.alloc(SIZE_LIMITS.READ_IMAGE + 10)]);
    const overUnscaledBackend = fakeBackend({
      platform: 'macOS',
      read: {
        format: 'image',
        content: padded,
        totalByteSize: padded.byteLength,
        revision: 'r3',
        itemCount: 1,
      },
      write: { format: 'text', byteSize: 0 },
    });
    const errUnscaled = await new ClipboardService(overUnscaledBackend)
      .read('image', createMockContext(), undefined, undefined, 128)
      .catch((e: unknown) => e);
    expect(isContentTooLarge(errUnscaled)).toBe(true);
    expect(errUnscaled).toMatchObject({
      scaleCap: 'unscaled_bytes',
      limit: SIZE_LIMITS.READ_IMAGE,
    });
  });
});

describe('ClipboardService — readRaw (#67)', () => {
  it('enforces 512 KiB cap, trims utf-8 only, leaves base64 untrimmed, and builds collision-free representationIds', async () => {
    const oversizedBackend = fakeBackend({
      platform: 'macOS',
      readRaw: {
        type: 'com.example.big',
        encoding: 'base64',
        content: Buffer.alloc(SIZE_LIMITS.READ_TEXT + 1),
        totalByteSize: SIZE_LIMITS.READ_TEXT + 1,
        revision: 'r1',
        itemCount: 1,
      },
      write: { format: 'text', byteSize: 0 },
    });
    await expect(
      new ClipboardService(oversizedBackend).readRaw('com.example.big', createMockContext()),
    ).rejects.toMatchObject({
      _contentTooLarge: true,
      limit: SIZE_LIMITS.READ_TEXT,
      format: 'raw',
    });

    // UTF-8 slice trims incomplete trailing codepoint; base64 slice does NOT trim.
    const emojiBytes = Buffer.from('a😀b', 'utf8'); // [0x61, 0xF0, 0x9F, 0x98, 0x80, 0x62]
    const utf8Backend = fakeBackend({
      platform: 'Linux X11',
      readRaw: {
        type: 'a:b#c@d "space"\n',
        encoding: 'utf-8',
        content: emojiBytes.subarray(0, 3), // cuts mid-emoji
        totalByteSize: emojiBytes.byteLength,
        revision: 'revX',
        itemCount: 1,
      },
      write: { format: 'text', byteSize: 0 },
    });
    const utf8Slice = await new ClipboardService(utf8Backend).readRaw(
      'a:b#c@d "space"\n',
      createMockContext(),
      { offset: 0, limit: 3 },
    );
    expect(utf8Slice.content.toString('utf8')).toBe('a');
    expect(utf8Slice.nextOffset).toBe(1);
    expect(utf8Slice.representationId).toBe(
      `raw:${Buffer.from('a:b#c@d "space"\n', 'utf8').toString('base64url')}:revX`,
    );
    expect(utf8Slice.representationId).toMatch(/^raw:[A-Za-z0-9_-]+:revX$/);

    const binBytes = Buffer.from([0x61, 0xf0, 0x9f, 0x00, 0x80, 0x62]);
    const binBackend = fakeBackend({
      platform: 'Linux X11',
      readRaw: {
        type: 'application/octet-stream',
        encoding: 'base64',
        content: binBytes.subarray(0, 3),
        totalByteSize: binBytes.byteLength,
        revision: 'revB',
        itemCount: 1,
      },
      write: { format: 'text', byteSize: 0 },
    });
    const binSlice = await new ClipboardService(binBackend).readRaw(
      'application/octet-stream',
      createMockContext(),
      { offset: 0, limit: 3 },
      0,
    );
    expect(binSlice.content.equals(binBytes.subarray(0, 3))).toBe(true);
    expect(binSlice.nextOffset).toBe(3);
    expect(binSlice.representationId).toBe(
      `raw#0:${Buffer.from('application/octet-stream', 'utf8').toString('base64url')}:revB`,
    );
  });
});
