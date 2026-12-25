/**
 * @fileoverview Unit tests for LinuxWaylandBackend — mocks child_process.spawn.
 * @module tests/services/clipboard/linux-wayland-backend.test
 */

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

import { spawn } from 'node:child_process';
import { LinuxWaylandBackend } from '@/services/clipboard/linux-wayland-backend.js';
import { KILL_GRACE_MS } from '@/services/clipboard/types.js';
import { REAL_PNG_13x7 } from './png-fixtures.js';
import { requestedType, scriptedSpawn } from './scripted-spawn.js';
import { URI_LIST, URI_LIST_OMITTED, URI_LIST_PATHS } from './uri-list-fixtures.js';

const mockSpawn = vi.mocked(spawn);

/** Full-representation range: what the service passes for an unranged read. */
const FULL = { offset: 0, limit: 8 * 1024 * 1024 } as const;

function fakeChild(opts: {
  stdout?: string | Buffer | Buffer[];
  stderr?: string;
  exitCode?: number;
  errorCode?: string;
}) {
  const child = new EventEmitter() as ReturnType<typeof spawn>;
  const stdoutEmitter = new EventEmitter();
  const stderrEmitter = new EventEmitter();
  const stdinEmitter = new EventEmitter() as typeof child.stdin;
  (stdinEmitter as unknown as { end: (data?: Buffer) => void }).end = vi.fn();
  Object.assign(child, { stdout: stdoutEmitter, stderr: stderrEmitter, stdin: stdinEmitter });

  setImmediate(() => {
    if (opts.errorCode) {
      child.emit('error', Object.assign(new Error('spawn error'), { code: opts.errorCode }));
      return;
    }
    const chunks = Array.isArray(opts.stdout)
      ? opts.stdout
      : opts.stdout
        ? [Buffer.isBuffer(opts.stdout) ? opts.stdout : Buffer.from(opts.stdout)]
        : [];
    for (const chunk of chunks) stdoutEmitter.emit('data', chunk);
    if (opts.stderr) stderrEmitter.emit('data', Buffer.from(opts.stderr ?? ''));
    stdoutEmitter.emit('end');
    child.emit('close', opts.exitCode ?? 0);
  });

  return child;
}

/** A `wl-paste --list-types` run offering `types` — what every read consults first. */
function listing(...types: string[]) {
  return fakeChild({ stdout: `${types.join('\n')}\n` });
}

/**
 * A wl-copy child under the test's control: nothing is emitted until the test
 * says so, so "did write() resolve yet?" is an observable question.
 */
function fakeWlCopyChild() {
  const child = new EventEmitter() as ReturnType<typeof spawn>;
  const stderrEmitter = new EventEmitter();
  const destroy = vi.fn();
  Object.assign(stderrEmitter, { destroy });
  const stdinEmitter = new EventEmitter() as typeof child.stdin;
  const end = vi.fn();
  (stdinEmitter as unknown as { end: typeof end }).end = end;
  const kill = vi.fn().mockReturnValue(true);
  Object.assign(child, {
    pid: 4242,
    stdout: null,
    stderr: stderrEmitter,
    stdin: stdinEmitter,
    unref: vi.fn(),
    kill,
  });
  return {
    child,
    stderr: stderrEmitter,
    stderrDestroy: destroy,
    stdin: stdinEmitter,
    stdinEnd: end,
    kill,
  };
}

/** Track settlement of a promise without awaiting it. */
function watch(promise: Promise<unknown>) {
  const state = { settled: false, status: '' as '' | 'resolved' | 'rejected', reason: '' };
  const done = promise.then(
    () => {
      state.settled = true;
      state.status = 'resolved';
    },
    (error: unknown) => {
      state.settled = true;
      state.status = 'rejected';
      state.reason = error instanceof Error ? error.message : String(error);
    },
  );
  return { state, done };
}

describe('LinuxWaylandBackend', () => {
  let backend: LinuxWaylandBackend;

  beforeEach(() => {
    backend = new LinuxWaylandBackend();
    vi.resetAllMocks();
  });

  describe('inspect()', () => {
    it('returns empty result when nothing is on clipboard', async () => {
      mockSpawn.mockReturnValueOnce(fakeChild({ stdout: '' }));
      const result = await backend.inspect();
      expect(result.primaryFormat).toBe('empty');
      expect(result.availableFormats).toEqual([]);
    });

    it('detects text/plain', async () => {
      mockSpawn
        .mockReturnValueOnce(fakeChild({ stdout: 'text/plain\n' }))
        .mockReturnValueOnce(fakeChild({ stdout: 'some text' }));
      const result = await backend.inspect();
      expect(result.availableFormats).toContain('text');
    });

    it('returns image as primaryFormat when image/png present', async () => {
      mockSpawn
        .mockReturnValueOnce(fakeChild({ stdout: 'text/plain\nimage/png\n' }))
        .mockReturnValueOnce(fakeChild({ stdout: 'hello' }))
        .mockReturnValueOnce(fakeChild({ stdout: Buffer.from([0x89, 0x50]) }));
      const result = await backend.inspect();
      expect(result.primaryFormat).toBe('image');
    });

    it('handles "Nothing is copied" as empty clipboard', async () => {
      mockSpawn.mockReturnValueOnce(fakeChild({ stderr: 'Nothing is copied', exitCode: 1 }));
      const result = await backend.inspect();
      expect(result.primaryFormat).toBe('empty');
    });

    it('marks a failed size measurement instead of reporting zero bytes (#23)', async () => {
      mockSpawn
        .mockReturnValueOnce(fakeChild({ stdout: 'text/plain\nimage/png\n' }))
        .mockReturnValueOnce(fakeChild({ stdout: 'hello' }))
        .mockReturnValueOnce(fakeChild({ exitCode: 1, stderr: 'wl-paste: no data for that type' }));

      const result = await backend.inspect();

      expect(result.rawTypes).toEqual([
        { type: 'text/plain', bytes: 5 },
        { type: 'image/png', measurementFailed: true },
      ]);
      // An unreadable representation cannot be returned by a read (#41).
      expect(result.availableFormats).toEqual(['text']);
      expect(result.primaryFormat).toBe('text');
    });

    it('reports a genuine zero-length representation as bytes: 0 (#23)', async () => {
      mockSpawn
        .mockReturnValueOnce(fakeChild({ stdout: 'text/plain\n' }))
        .mockReturnValueOnce(fakeChild({ stdout: '' }));

      const result = await backend.inspect();

      expect(result.rawTypes).toEqual([{ type: 'text/plain', bytes: 0 }]);
      expect(result.rawTypes[0]).not.toHaveProperty('measurementFailed');
    });

    it('marks every failed measurement when several types fail (#23)', async () => {
      mockSpawn
        .mockReturnValueOnce(fakeChild({ stdout: 'text/plain\ntext/html\nimage/png\n' }))
        .mockReturnValueOnce(fakeChild({ exitCode: 1, stderr: 'no data for that type' }))
        .mockReturnValueOnce(fakeChild({ stdout: '<b>ok</b>' }))
        .mockReturnValueOnce(fakeChild({ exitCode: 1, stderr: 'no data for that type' }));

      const result = await backend.inspect();

      expect(result.rawTypes).toEqual([
        { type: 'text/plain', measurementFailed: true },
        { type: 'text/html', bytes: 9 },
        { type: 'image/png', measurementFailed: true },
      ]);
    });

    it.each(['image/jpeg', 'image/bmp'])(
      'retains %s in rawTypes without advertising PNG-compatible image output',
      async (type) => {
        mockSpawn.mockReturnValueOnce(fakeChild({ stdout: `${type}\n` }));

        const result = await backend.inspect();

        expect(result).toEqual({
          primaryFormat: 'empty',
          availableFormats: [],
          itemCount: 1,
          rawTypes: [{ type }],
        });
      },
    );

    it('omits bytes for MIME types it does not recognize and never reads them (#41)', async () => {
      const fake = scriptedSpawn((_c, args) =>
        args.includes('--list-types')
          ? { stdout: 'application/x-probe\ntext/plain\nchromium/x-source-url\n' }
          : { stdout: 'hello' },
      );
      mockSpawn.mockImplementation(fake.spawnImpl as unknown as typeof spawn);

      const result = await backend.inspect();

      expect(result.rawTypes).toEqual([
        { type: 'application/x-probe' },
        { type: 'text/plain', bytes: 5 },
        { type: 'chromium/x-source-url' },
      ]);
      expect(fake.calls.map((c) => requestedType(c.args) ?? c.args[0])).toEqual([
        '--list-types',
        'text/plain',
      ]);
    });

    it('a format whose only type failed to measure is not available (#41)', async () => {
      mockSpawn
        .mockReturnValueOnce(fakeChild({ stdout: 'text/html\n' }))
        .mockReturnValueOnce(fakeChild({ exitCode: 1, stderr: 'wl-paste: read failed' }));

      const result = await backend.inspect();

      expect(result).toEqual({
        primaryFormat: 'empty',
        availableFormats: [],
        itemCount: 1,
        rawTypes: [{ type: 'text/html', measurementFailed: true }],
      });
    });
  });

  describe('read()', () => {
    it('reads text via wl-paste with -t text/plain', async () => {
      mockSpawn
        .mockReturnValueOnce(listing('text/plain'))
        .mockReturnValueOnce(fakeChild({ stdout: 'wayland text' }));
      const result = await backend.read('text', FULL);
      expect(result.format).toBe('text');
      expect(result.content.toString('utf8')).toBe('wayland text');
      const [cmd, args] = mockSpawn.mock.calls[1] as [string, string[]];
      expect(cmd).toBe('wl-paste');
      expect(args).toContain('text/plain');
    });

    it('keeps text/plain as the first text read MIME type', async () => {
      mockSpawn
        .mockReturnValueOnce(listing('STRING', 'text/plain', 'UTF8_STRING'))
        .mockReturnValueOnce(fakeChild({ stdout: 'primary text' }));

      await backend.read('text', FULL);

      expect(mockSpawn).toHaveBeenCalledTimes(2);
      expect(mockSpawn).toHaveBeenLastCalledWith(
        'wl-paste',
        ['--no-newline', '-t', 'text/plain'],
        expect.any(Object),
      );
    });

    it.each(['text/plain;charset=utf-8', 'UTF8_STRING', 'TEXT', 'STRING'])(
      'falls back to the advertised %s text MIME type',
      async (mime) => {
        const fallbackOrder = [
          'text/plain',
          'text/plain;charset=utf-8',
          'UTF8_STRING',
          'TEXT',
          'STRING',
        ];
        const targetIndex = fallbackOrder.indexOf(mime);
        mockSpawn.mockReturnValueOnce(listing(...fallbackOrder));
        for (let index = 0; index < targetIndex; index += 1) {
          mockSpawn.mockReturnValueOnce(
            fakeChild({ exitCode: 1, stderr: 'No suitable type of content copied' }),
          );
        }
        mockSpawn.mockReturnValueOnce(fakeChild({ stdout: `${mime} content` }));

        const result = await backend.read('text', FULL);

        expect(result.content.toString('utf8')).toBe(`${mime} content`);
        expect(mockSpawn.mock.calls.map(([, args]) => (args as string[]).at(-1))).toEqual([
          '--list-types',
          ...fallbackOrder.slice(0, targetIndex + 1),
        ]);
      },
    );

    it('reads html via wl-paste with -t text/html', async () => {
      mockSpawn
        .mockReturnValueOnce(listing('text/html'))
        .mockReturnValueOnce(fakeChild({ stdout: '<html><body>wayland</body></html>' }));
      const result = await backend.read('html', FULL);
      expect(result.format).toBe('html');
      expect(result.content.toString('utf8')).toContain('<html>');
      const [cmd, args] = mockSpawn.mock.calls[1] as [string, string[]];
      expect(cmd).toBe('wl-paste');
      expect(args).toContain('text/html');
    });

    it('throws format_unavailable when --list-types does not offer html', async () => {
      mockSpawn.mockReturnValueOnce(listing('text/plain'));
      await expect(backend.read('html', FULL)).rejects.toMatchObject({
        category: 'format_unavailable',
        message: expect.stringMatching(/No html representation/),
      });
    });

    it('reads rtf via wl-paste with -t text/rtf', async () => {
      const rtf = '{\\rtf1 test}';
      mockSpawn
        .mockReturnValueOnce(listing('text/rtf'))
        .mockReturnValueOnce(fakeChild({ stdout: rtf }));
      const result = await backend.read('rtf', FULL);
      expect(result.format).toBe('rtf');
      expect(result.content.toString('utf8')).toBe(rtf);
    });

    it('falls back to application/rtf when text/rtf fails', async () => {
      const rtf = '{\\rtf1 fallback}';
      // First read (text/rtf) fails, second (application/rtf) succeeds
      mockSpawn
        .mockReturnValueOnce(listing('text/rtf', 'application/rtf'))
        .mockReturnValueOnce(
          fakeChild({ exitCode: 1, stderr: 'No suitable type of content copied' }),
        )
        .mockReturnValueOnce(fakeChild({ stdout: rtf }));
      const result = await backend.read('rtf', FULL);
      expect(result.format).toBe('rtf');
      expect(result.content.toString('utf8')).toBe(rtf);
    });

    it('reads application/rtf directly when text/rtf is not offered', async () => {
      const rtf = '{\\rtf1 app}';
      mockSpawn
        .mockReturnValueOnce(listing('application/rtf'))
        .mockReturnValueOnce(fakeChild({ stdout: rtf }));
      const result = await backend.read('rtf', FULL);
      expect(result.content.toString('utf8')).toBe(rtf);
      expect(mockSpawn).toHaveBeenLastCalledWith(
        'wl-paste',
        ['--no-newline', '-t', 'application/rtf'],
        expect.any(Object),
      );
    });

    it('reads image/png via wl-paste and reports its dimensions', async () => {
      mockSpawn
        .mockReturnValueOnce(listing('image/png'))
        .mockReturnValueOnce(fakeChild({ stdout: REAL_PNG_13x7 }));
      const result = await backend.read('image', FULL);
      expect(result.format).toBe('image');
      expect(result.content).toEqual(REAL_PNG_13x7);
      expect(result.width).toBe(13);
      expect(result.height).toBe(7);
    });

    it('returns the bytes without dimensions when the PNG capture is truncated', async () => {
      const truncated = REAL_PNG_13x7.subarray(0, 16);
      mockSpawn
        .mockReturnValueOnce(listing('image/png'))
        .mockReturnValueOnce(fakeChild({ stdout: truncated }));

      const result = await backend.read('image', FULL);

      expect(result.content).toEqual(truncated);
      expect(result.width).toBeUndefined();
      expect(result.height).toBeUndefined();
    });
  });

  describe('write() html', () => {
    it('invokes wl-copy with text/html MIME type', async () => {
      const spawnCallArgs: unknown[] = [];
      const { child } = fakeWlCopyChild();
      mockSpawn.mockImplementationOnce((...args) => {
        spawnCallArgs.push(...args);
        setImmediate(() => child.emit('exit', 0, null));
        return child;
      });

      const result = await backend.write('<b>bold</b>', 'html');
      expect(result.format).toBe('html');
      const [cmd, args] = spawnCallArgs as [string, string[]];
      expect(cmd).toBe('wl-copy');
      expect(args).toContain('text/html');
    });
  });

  describe('write()', () => {
    it('invokes wl-copy detached (Wayland content persistence)', async () => {
      const spawnCallArgs: unknown[] = [];
      const { child } = fakeWlCopyChild();
      mockSpawn.mockImplementationOnce((...args) => {
        spawnCallArgs.push(...args);
        setImmediate(() => child.emit('exit', 0, null));
        return child;
      });

      const result = await backend.write('test text', 'text');
      expect(result.format).toBe('text');
      const [cmd, args] = spawnCallArgs as [string, string[]];
      expect(cmd).toBe('wl-copy');
      // MIME from enum, not content
      expect(args).toContain('text/plain');
      const [, , options] = spawnCallArgs as [string, string[], { detached?: boolean }];
      expect(options.detached).toBe(true);
    });
  });

  describe('write() completion signal (#21)', () => {
    it('stays pending until the wl-copy process exits', async () => {
      const { child, stdinEnd } = fakeWlCopyChild();
      mockSpawn.mockReturnValueOnce(child);

      const { state, done } = watch(backend.write('a big payload', 'text'));
      // stdin is queued immediately; that alone must not complete the write.
      expect(stdinEnd).toHaveBeenCalled();
      await Promise.resolve();
      expect(state.settled).toBe(false);

      child.emit('exit', 0, null);
      await done;
      expect(state.status).toBe('resolved');
    });

    it('does not resolve on a fixed delay while the child is still draining', async () => {
      vi.useFakeTimers();
      try {
        const { child } = fakeWlCopyChild();
        mockSpawn.mockReturnValueOnce(child);

        const { state, done } = watch(backend.write('slow payload', 'text'));
        await vi.advanceTimersByTimeAsync(10_000);
        expect(state.settled).toBe(false);

        child.emit('exit', 0, null);
        await done;
        expect(state.status).toBe('resolved');
      } finally {
        vi.useRealTimers();
      }
    });

    it('unrefs the child once it has exited so the process can detach', async () => {
      const { child, stderrDestroy } = fakeWlCopyChild();
      mockSpawn.mockReturnValueOnce(child);

      const write = backend.write('detach me', 'text');
      child.emit('exit', 0, null);
      await write;

      expect((child as unknown as { unref: ReturnType<typeof vi.fn> }).unref).toHaveBeenCalled();
      expect(stderrDestroy).toHaveBeenCalledTimes(1);
    });

    it('rejects with the captured stderr on a non-zero exit', async () => {
      const { child, stderr } = fakeWlCopyChild();
      mockSpawn.mockReturnValueOnce(child);

      const write = backend.write('doomed', 'text');
      stderr.emit('data', Buffer.from('Failed to connect to a Wayland server'));
      child.emit('exit', 1, null);
      child.emit('close', 1, null);

      await expect(write).rejects.toThrow(
        /wl-copy exited 1: Failed to connect to a Wayland server/,
      );
    });

    it('waits for close on a failed run, so stderr arriving after exit still reaches the error', async () => {
      const { child, stderr } = fakeWlCopyChild();
      mockSpawn.mockReturnValueOnce(child);

      const { state, done } = watch(backend.write('doomed', 'text'));
      child.emit('exit', 1, null);
      await Promise.resolve();
      expect(state.settled).toBe(false);
      stderr.emit('data', Buffer.from('Failed to connect to a Wayland server'));
      child.emit('close', 1, null);
      await done;

      expect(state.reason).toMatch(/wl-copy exited 1: Failed to connect to a Wayland server/);
    });

    it('rejects on a non-zero exit that arrives after part of stdin was written', async () => {
      const { child, stderr } = fakeWlCopyChild();
      mockSpawn.mockReturnValueOnce(child);

      const write = backend.write('x'.repeat(4096), 'text');
      // The child read some of stdin, then died mid-transfer.
      stderr.emit('data', Buffer.from('wl-copy: '));
      stderr.emit('data', Buffer.from('unexpected end of input'));
      child.emit('exit', 2, null);
      child.emit('close', 2, null);

      await expect(write).rejects.toThrow(/wl-copy exited 2: wl-copy: unexpected end of input/);
    });

    it('rejects with install guidance when wl-copy is missing', async () => {
      const { child } = fakeWlCopyChild();
      mockSpawn.mockReturnValueOnce(child);

      const write = backend.write('nowhere to go', 'text');
      child.emit('error', Object.assign(new Error('spawn wl-copy ENOENT'), { code: 'ENOENT' }));

      await expect(write).rejects.toThrow(
        'wl-copy not found — install with: apt install wl-clipboard',
      );
    });

    it('rejects when the stdin pipe errors, even if the child then exits 0', async () => {
      const { child, stdin } = fakeWlCopyChild();
      mockSpawn.mockReturnValueOnce(child);

      const { state, done } = watch(backend.write('broken pipe', 'text'));
      stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      child.emit('exit', 0, null);
      await done;

      expect(state.status).toBe('rejected');
      expect(state.reason).toMatch(/EPIPE/);
    });

    it('settles once when stdin errors and the child then exits non-zero, on the exit status', async () => {
      const { child, stdin } = fakeWlCopyChild();
      mockSpawn.mockReturnValueOnce(child);

      const { state, done } = watch(backend.write('broken pipe', 'text'));
      stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      child.emit('exit', 1, null);
      child.emit('close', 1, null);
      await done;

      expect(state.status).toBe('rejected');
      expect(state.reason).toMatch(/^wl-copy exited 1/);
    });
  });

  describe('clear() (#24)', () => {
    it('clears with wl-copy --clear instead of copying empty content', async () => {
      const spawnCallArgs: unknown[] = [];
      const { child, stdinEnd } = fakeWlCopyChild();
      mockSpawn.mockImplementationOnce((...args) => {
        spawnCallArgs.push(...args);
        setImmediate(() => child.emit('exit', 0, null));
        return child;
      });

      await backend.clear();

      const [cmd, args] = spawnCallArgs as [string, string[]];
      expect(cmd).toBe('wl-copy');
      expect(args).toEqual(['--clear']);
      // --clear reads no stdin; an empty copy would leave an owned selection.
      expect(stdinEnd).not.toHaveBeenCalled();
    });

    it('rejects when wl-copy --clear exits non-zero', async () => {
      const { child, stderr } = fakeWlCopyChild();
      mockSpawn.mockReturnValueOnce(child);

      const cleared = backend.clear();
      stderr.emit('data', Buffer.from('Failed to connect to a Wayland server'));
      child.emit('exit', 1, null);
      child.emit('close', 1, null);

      await expect(cleared).rejects.toThrow(/wl-copy exited 1/);
    });

    it('rejects with install guidance when wl-copy is missing', async () => {
      const { child } = fakeWlCopyChild();
      mockSpawn.mockReturnValueOnce(child);

      const cleared = backend.clear();
      child.emit('error', Object.assign(new Error('spawn wl-copy ENOENT'), { code: 'ENOENT' }));

      await expect(cleared).rejects.toThrow(
        'wl-copy not found — install with: apt install wl-clipboard',
      );
    });
  });

  describe('missing wl-paste detection', () => {
    it('throws informative error when wl-paste is not found', async () => {
      mockSpawn.mockReturnValueOnce(fakeChild({ errorCode: 'ENOENT' }));
      await expect(backend.read('text', FULL)).rejects.toThrow(/wl-paste not found/i);
    });
  });

  describe('security — injection prevention', () => {
    const INJECTION_PAYLOADS = ['"; $(whoami); "', '| cat /etc/passwd', '\x00'];

    it.each(INJECTION_PAYLOADS)(
      'write: MIME type comes from enum, not content (%s)',
      async (payload) => {
        const { child } = fakeWlCopyChild();
        mockSpawn.mockImplementationOnce(() => {
          setImmediate(() => child.emit('exit', 0, null));
          return child;
        });

        await backend.write(payload, 'text').catch(() => {
          /* ignore */
        });
        if (mockSpawn.mock.calls.length > 0) {
          const [, args] = mockSpawn.mock.calls[0] as [string, string[]];
          for (const arg of args) {
            expect(arg).not.toContain('$(');
            expect(arg).not.toContain('whoami');
          }
        }
      },
    );
  });
});

describe('LinuxWaylandBackend — streamed measurement and windows (#26, #7)', () => {
  let backend: LinuxWaylandBackend;
  beforeEach(() => {
    backend = new LinuxWaylandBackend();
    vi.clearAllMocks();
  });

  it('inspect() counts a representation delivered in many chunks without buffering it', async () => {
    const chunks = Array.from({ length: 4 }, () => Buffer.alloc(2048, 'y'));
    mockSpawn
      .mockReturnValueOnce(fakeChild({ stdout: 'text/plain\n' }))
      .mockReturnValueOnce(fakeChild({ stdout: chunks }));
    const result = await backend.inspect();
    expect(result.rawTypes).toEqual([{ type: 'text/plain', bytes: 8192 }]);
  });

  it('read() returns only the requested window across chunk boundaries, with the true total', async () => {
    mockSpawn
      .mockReturnValueOnce(listing('text/html'))
      .mockReturnValueOnce(fakeChild({ stdout: [Buffer.from('abcdef'), Buffer.from('ghijkl')] }));
    const result = await backend.read('html', { offset: 4, limit: 5 });
    expect(result.content.toString()).toBe('efghi');
    expect(result.totalByteSize).toBe(12);
  });
});

describe('LinuxWaylandBackend — exact payload bytes (#35)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  /** Offer `types`, answering reads the way wl-paste does (newline unless --no-newline). */
  function offer(types: Record<string, string>) {
    const fake = scriptedSpawn((_command, args) => {
      if (args.includes('--list-types')) return { stdout: `${Object.keys(types).join('\n')}\n` };
      const value = types[requestedType(args) ?? ''] ?? '';
      return { stdout: args.includes('--no-newline') ? value : `${value}\n` };
    });
    mockSpawn.mockImplementation(fake.spawnImpl as unknown as typeof spawn);
    return fake;
  }

  it.each([
    ['text', 'text/plain'],
    ['html', 'text/html'],
    ['rtf', 'text/rtf'],
  ] as const)('reads %s with --no-newline', async (format, mime) => {
    const fake = offer({ [mime]: 'payload' });

    const result = await backend().read(format, FULL);

    expect(result.content.toString('utf8')).toBe('payload');
    expect(result.totalByteSize).toBe(7);
    const read = fake.calls.find((c) => requestedType(c.args) === mime);
    expect(read?.args).toEqual(['--no-newline', '-t', mime]);
  });

  it('measures every inspected representation with --no-newline, and lists types without it', async () => {
    const fake = offer({ 'text/plain': 'abc', 'text/html': '<b>x</b>', 'text/rtf': '{\\rtf1}' });

    const result = await backend().inspect();

    expect(result.rawTypes).toEqual([
      { type: 'text/plain', bytes: 3 },
      { type: 'text/html', bytes: 8 },
      { type: 'text/rtf', bytes: 7 },
    ]);
    expect(fake.calls[0]?.args).toEqual(['--list-types']);
    for (const call of fake.calls.slice(1)) expect(call.args[0]).toBe('--no-newline');
  });

  function backend() {
    return new LinuxWaylandBackend();
  }
});

describe('LinuxWaylandBackend — typed outcomes from wl-clipboard diagnostics (#36)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  function script(fn: Parameters<typeof scriptedSpawn>[0]) {
    const fake = scriptedSpawn(fn);
    mockSpawn.mockImplementation(fake.spawnImpl as unknown as typeof spawn);
    return fake;
  }

  const EMPTY = [
    ['2.2', 'Nothing is copied'],
    ['2.1', 'No selection'],
  ] as const;
  const TYPE_ABSENT = [
    [
      '2.2',
      'Clipboard content is not available as requested type "text/html"\nUse "wl-paste --list-types" to view available types.',
    ],
    ['2.1', 'No suitable type of content copied'],
  ] as const;
  const NO_COMPOSITOR = [
    [
      '2.2',
      'Failed to connect to a Wayland server: No such file or directory\nNote: WAYLAND_DISPLAY is set to wayland-9\nNote: XDG_RUNTIME_DIR is set to /tmp/xdg\nPlease check whether /tmp/xdg/wayland-9 socket exists and is accessible.',
    ],
    [
      '2.2 (unset)',
      'Failed to connect to a Wayland server: No such file or directory\nNote: WAYLAND_DISPLAY is unset (falling back to wayland-0)\nNote: XDG_RUNTIME_DIR is set to /tmp/xdg\nPlease check whether /tmp/xdg/wayland-0 socket exists and is accessible.',
    ],
    ['2.2 snapshot', 'Failed to connect to a Wayland server: Connection refused'],
    ['2.1', 'Failed to connect to a Wayland server'],
  ] as const;

  it.each(EMPTY)('wl-paste %s "%s" on the listing is an empty clipboard', async (_v, stderr) => {
    script(() => ({ exitCode: 1, stderr }));
    await expect(new LinuxWaylandBackend().inspect()).resolves.toEqual({
      primaryFormat: 'empty',
      availableFormats: [],
      itemCount: 0,
      rawTypes: [],
    });
    await expect(new LinuxWaylandBackend().read('text', FULL)).rejects.toMatchObject({
      category: 'empty',
    });
  });

  it.each(EMPTY)(
    'wl-paste %s "%s" on a payload read (cleared after listing) is empty',
    async (_v, stderr) => {
      script((_c, args) =>
        args.includes('--list-types') ? { stdout: 'text/html\n' } : { exitCode: 1, stderr },
      );
      await expect(new LinuxWaylandBackend().read('html', FULL)).rejects.toMatchObject({
        category: 'empty',
      });
    },
  );

  it.each(TYPE_ABSENT)(
    'wl-paste %s type-absent diagnostic is format_unavailable',
    async (_v, stderr) => {
      script((_c, args) =>
        args.includes('--list-types') ? { stdout: 'text/html\n' } : { exitCode: 1, stderr },
      );
      await expect(new LinuxWaylandBackend().read('html', FULL)).rejects.toMatchObject({
        category: 'format_unavailable',
      });
    },
  );

  it.each(NO_COMPOSITOR)(
    'wl-paste %s no-compositor diagnostic is clipboard_unavailable',
    async (_v, stderr) => {
      script(() => ({ exitCode: 1, stderr }));
      for (const call of [
        () => new LinuxWaylandBackend().inspect(),
        () => new LinuxWaylandBackend().read('text', FULL),
      ]) {
        await expect(call()).rejects.toMatchObject({
          category: 'clipboard_unavailable',
          recoveryHint: expect.stringMatching(/WAYLAND_DISPLAY/),
        });
      }
    },
  );

  it.each(NO_COMPOSITOR)(
    'wl-copy %s no-compositor diagnostic is clipboard_unavailable',
    async (_v, stderr) => {
      script(() => ({ exitCode: 1, stderr }));
      await expect(new LinuxWaylandBackend().write('abc', 'text')).rejects.toMatchObject({
        category: 'clipboard_unavailable',
      });
      await expect(new LinuxWaylandBackend().clear()).rejects.toMatchObject({
        category: 'clipboard_unavailable',
      });
    },
  );

  it('wl-copy exiting before it drains stdin reports its own diagnostic, not the EPIPE', async () => {
    const { child, stderr, stdin } = fakeWlCopyChild();
    mockSpawn.mockReturnValueOnce(child);

    const write = new LinuxWaylandBackend().write('abc', 'text');
    stderr.emit('data', Buffer.from(NO_COMPOSITOR[0][1]));
    stdin.emit('error', Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' }));
    child.emit('exit', 1, null);
    child.emit('close', 1, null);

    await expect(write).rejects.toMatchObject({
      category: 'clipboard_unavailable',
      message: expect.stringMatching(/^wl-copy exited 1: Failed to connect to a Wayland server/),
    });
  });

  it.each(['wl-paste', 'wl-copy'])(
    '%s ENOENT is clipboard_unavailable naming the install command',
    async (helper) => {
      script((command) =>
        command === helper ? { errorCode: 'ENOENT' } : { stdout: 'text/plain\n' },
      );
      const call =
        helper === 'wl-paste'
          ? new LinuxWaylandBackend().inspect()
          : new LinuxWaylandBackend().write('abc', 'text');
      await expect(call).rejects.toMatchObject({
        category: 'clipboard_unavailable',
        recoveryHint: expect.stringMatching(/apt install wl-clipboard/),
      });
    },
  );

  it.each(['html', 'rtf', 'image'] as const)(
    'decides %s absence from --list-types without reading a payload',
    async (format) => {
      const fake = script(() => ({ stdout: 'text/plain\nUTF8_STRING\n' }));
      await expect(new LinuxWaylandBackend().read(format, FULL)).rejects.toMatchObject({
        category: 'format_unavailable',
      });
      expect(fake.calls.map((c) => c.args)).toEqual([['--list-types']]);
    },
  );

  it('reads a present zero-byte text/html as a success', async () => {
    script((_c, args) =>
      args.includes('--list-types') ? { stdout: 'text/html\n' } : { stdout: '' },
    );
    await expect(new LinuxWaylandBackend().read('html', FULL)).resolves.toMatchObject({
      format: 'html',
      totalByteSize: 0,
    });
  });

  it('an unrecognized wl-paste failure stays an ordinary error', async () => {
    script(() => ({ exitCode: 1, stderr: 'wl-paste: out of memory' }));
    const failure = new LinuxWaylandBackend().inspect();
    await expect(failure).rejects.toThrow('wl-paste exited 1: wl-paste: out of memory');
    await expect(failure).rejects.not.toHaveProperty('category');
  });
});

describe('LinuxWaylandBackend — streamed SHA-256 revision (#38)', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('base64url');
  const value = Buffer.from('AAAA1111é😀');

  /** Serve one read of `bytes`, delivered in three chunks. */
  function serve(bytes: Buffer, mime = 'text/plain') {
    mockSpawn
      .mockReturnValueOnce(listing(mime))
      .mockReturnValueOnce(
        fakeChild({ stdout: [bytes.subarray(0, 3), bytes.subarray(3, 9), bytes.subarray(9)] }),
      );
  }

  it.each([
    ['the whole representation', FULL],
    ['a first window', { offset: 0, limit: 4 }],
    ['a middle window spanning chunks', { offset: 2, limit: 8 }],
    ['a window past the end', { offset: 500, limit: 4 }],
  ])('%s is identified by the hash of every streamed byte', async (_label, range) => {
    serve(value);
    const result = await new LinuxWaylandBackend().read('text', range);
    expect(result.revision).toBe(sha256(value));
    expect(result.content.equals(value.subarray(range.offset, range.offset + range.limit))).toBe(
      true,
    );
  });

  it('a same-size replacement yields a different revision', async () => {
    const backend = new LinuxWaylandBackend();
    serve(Buffer.from('AAAA1111'));
    const before = await backend.read('text', { offset: 0, limit: 4 });
    serve(Buffer.from('BBBB2222'));
    const after = await backend.read('text', { offset: 4, limit: 4 });
    expect(after.totalByteSize).toBe(before.totalByteSize);
    expect(after.revision).not.toBe(before.revision);
  });

  it('an image and a zero-byte representation are hashed the same way', async () => {
    const backend = new LinuxWaylandBackend();
    serve(REAL_PNG_13x7, 'image/png');
    expect((await backend.read('image', { offset: 8, limit: 16 })).revision).toBe(
      sha256(REAL_PNG_13x7),
    );
    mockSpawn.mockReturnValueOnce(listing('text/html')).mockReturnValueOnce(fakeChild({}));
    expect((await backend.read('html', FULL)).revision).toBe(sha256(Buffer.alloc(0)));
  });
});

/**
 * Serve a Wayland offer of `types`: `--list-types` lists them, and each listed
 * type streams its value in `chunkSize`-byte chunks; any other type fails the
 * way wl-clipboard 2.2 reports it. Returns the types requested, in order
 * (`--list-types` for a listing).
 */
function offer(types: Record<string, string | Buffer>, chunkSize = 16) {
  const requested: (string | undefined)[] = [];
  mockSpawn.mockImplementation(((_command: string, args: readonly string[]) => {
    if (args.includes('--list-types')) {
      requested.push('--list-types');
      return listing(...Object.keys(types));
    }
    const type = requestedType(args);
    requested.push(type);
    const value = type === undefined ? undefined : types[type];
    if (value === undefined) {
      return fakeChild({
        exitCode: 1,
        stderr: `Clipboard content is not available as requested type "${type}"`,
      });
    }
    const bytes = Buffer.from(value);
    const chunks = Array.from({ length: Math.ceil(bytes.byteLength / chunkSize) }, (_, i) =>
      bytes.subarray(i * chunkSize, (i + 1) * chunkSize),
    );
    return fakeChild({ stdout: chunks });
  }) as unknown as typeof spawn);
  return requested;
}

describe('LinuxWaylandBackend — one item per offer (#57)', () => {
  let backend: LinuxWaylandBackend;
  beforeEach(() => {
    backend = new LinuxWaylandBackend();
    vi.resetAllMocks();
  });

  it('inspect reports one item for an offer', async () => {
    offer({ 'text/plain': 'abc' });
    expect((await backend.inspect()).itemCount).toBe(1);
  });

  it('inspect reports no items when nothing is copied', async () => {
    mockSpawn.mockReturnValueOnce(fakeChild({ exitCode: 1, stderr: 'Nothing is copied' }));
    expect((await backend.inspect()).itemCount).toBe(0);
  });

  it.each([
    ['text', { 'text/plain': 'abc' }],
    ['html', { 'text/html': '<b>x</b>' }],
    ['rtf', { 'text/rtf': '{\\rtf1 x}' }],
    ['image', { 'image/png': REAL_PNG_13x7 }],
    ['files', { 'text/uri-list': 'file:///a' }],
  ] as const)('a %s read reports one item and no item scope', async (format, types) => {
    offer(types);
    const result = await backend.read(format, FULL);
    expect(result.itemCount).toBe(1);
    expect(result).not.toHaveProperty('itemScope');
  });

  it('item 0 reads exactly what a read without item does', async () => {
    offer({ 'text/plain': 'abc' });
    const whole = await backend.read('text', FULL);
    expect(await backend.read('text', FULL, 0)).toEqual(whole);
  });

  it.each([1, 2, 41])(
    'item %i fails format_unavailable after listing the types, reading none',
    async (item) => {
      const requested = offer({ 'text/plain': 'abc', 'text/uri-list': 'file:///a' });
      await expect(backend.read('text', FULL, item)).rejects.toMatchObject({
        category: 'format_unavailable',
        message: expect.stringContaining(`item ${item}`),
      });
      expect(requested).toEqual(['--list-types']);
    },
  );

  it('item 1 when nothing is copied is still an empty clipboard', async () => {
    mockSpawn.mockReturnValueOnce(fakeChild({ exitCode: 1, stderr: 'Nothing is copied' }));
    await expect(backend.read('text', FULL, 1)).rejects.toMatchObject({ category: 'empty' });
  });
});

describe('LinuxWaylandBackend — files from text/uri-list (#59)', () => {
  let backend: LinuxWaylandBackend;
  beforeEach(() => {
    backend = new LinuxWaylandBackend();
    vi.resetAllMocks();
  });

  const joined = Buffer.from(URI_LIST_PATHS.join('\n'));
  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('base64url');

  it('inspect lists files, the richest format, beside the text and icon a file manager offers', async () => {
    offer({
      'text/uri-list': URI_LIST,
      'text/plain;charset=utf-8': 'a b.txt',
      'image/png': REAL_PNG_13x7,
      'application/vnd.portal.filetransfer': 'abc123',
    });
    expect(await backend.inspect()).toEqual({
      primaryFormat: 'files',
      availableFormats: ['text', 'image', 'files'],
      itemCount: 1,
      rawTypes: [
        { type: 'text/uri-list', bytes: Buffer.byteLength(URI_LIST) },
        { type: 'text/plain;charset=utf-8', bytes: 7 },
        { type: 'image/png', bytes: REAL_PNG_13x7.byteLength },
        { type: 'application/vnd.portal.filetransfer' },
      ],
    });
  });

  it('reads file:///a%20b beside https://x.test as /a b', async () => {
    offer({ 'text/uri-list': 'file:///a%20b\r\nhttps://x.test\r\n' });
    expect((await backend.read('files', FULL)).content.toString('utf8')).toBe('/a b');
  });

  it('reads the local paths LF-joined, hashed, with the left-out count and one item', async () => {
    const requested = offer({ 'text/uri-list': URI_LIST });
    expect(await backend.read('files', FULL)).toEqual({
      format: 'files',
      content: joined,
      totalByteSize: joined.byteLength,
      revision: sha256(joined),
      itemCount: 1,
      omittedPaths: URI_LIST_OMITTED,
    });
    expect(requested).toEqual(['--list-types', 'text/uri-list']);
    expect(mockSpawn).toHaveBeenLastCalledWith(
      'wl-paste',
      ['--no-newline', '-t', 'text/uri-list'],
      expect.any(Object),
    );
  });

  it('an unterminated one-line uri-list lists files, and the read returns its path', async () => {
    offer({ 'text/uri-list': 'file:///a' });
    expect(await backend.inspect()).toEqual({
      primaryFormat: 'files',
      availableFormats: ['files'],
      itemCount: 1,
      rawTypes: [{ type: 'text/uri-list', bytes: 9 }],
    });
    expect((await backend.read('files', FULL)).content.toString('utf8')).toBe('/a');
  });

  it('carries no left-out count when every path is listed', async () => {
    offer({ 'text/uri-list': 'file:///a\r\nfile:///b\r\n' });
    const paths = Buffer.from('/a\n/b');
    expect(await backend.read('files', FULL)).toEqual({
      format: 'files',
      content: paths,
      totalByteSize: paths.byteLength,
      revision: sha256(paths),
      itemCount: 1,
    });
  });

  it('pages through the paths: every window reassembles them under one revision', async () => {
    for (const limit of [1, 5, 13]) {
      const pieces: Buffer[] = [];
      for (let offset = 0; offset < joined.byteLength; offset += limit) {
        offer({ 'text/uri-list': URI_LIST }, 7);
        const slice = await backend.read('files', { offset, limit });
        expect(slice.totalByteSize).toBe(joined.byteLength);
        expect(slice.revision).toBe(sha256(joined));
        pieces.push(slice.content);
      }
      expect(Buffer.concat(pieces).equals(joined)).toBe(true);
    }
    offer({ 'text/uri-list': URI_LIST });
    const past = await backend.read('files', { offset: joined.byteLength + 10, limit: 10 });
    expect(past.content.byteLength).toBe(0);
    expect(past.totalByteSize).toBe(joined.byteLength);
  });

  it.each([
    ['no file URI', 'https://x.test/\r\nurn:isbn:1\r\n'],
    ['only remote hosts', 'file://other/srv/x\r\n'],
    ['only paths it cannot list', 'file:///a%0Ab\r\nfile:///c%FF\r\n'],
    ['only comments', '# file:///a\r\n'],
    ['nothing', ''],
  ])(
    'a uri-list with %s offers no files: inspect leaves files out and a read is format_unavailable',
    async (_label, list) => {
      offer({ 'text/uri-list': list, 'text/plain': 'x' });
      const inspected = await backend.inspect();
      expect(inspected.availableFormats).toEqual(['text']);
      expect(inspected.primaryFormat).toBe('text');
      expect(inspected.rawTypes).toContainEqual({
        type: 'text/uri-list',
        bytes: Buffer.byteLength(list),
      });
      await expect(backend.read('files', FULL)).rejects.toMatchObject({
        category: 'format_unavailable',
      });
    },
  );

  it('an offer without text/uri-list has no files, and nothing is read to say so', async () => {
    const requested = offer({ 'text/plain': '/home/u/a.txt' });
    await expect(backend.read('files', FULL)).rejects.toMatchObject({
      category: 'format_unavailable',
      message: expect.stringMatching(/No files representation/),
    });
    expect(requested).toEqual(['--list-types']);
  });

  it('a uri-list that fails to read is a failed measurement, and files is not offered', async () => {
    mockSpawn
      .mockReturnValueOnce(listing('text/uri-list'))
      .mockReturnValueOnce(fakeChild({ exitCode: 1, stderr: 'wl-paste: read failed' }));
    expect(await backend.inspect()).toEqual({
      primaryFormat: 'empty',
      availableFormats: [],
      itemCount: 1,
      rawTypes: [{ type: 'text/uri-list', measurementFailed: true }],
    });
  });

  it('characterization: a text read beside a uri-list reads the text and never reads the list', async () => {
    const requested = offer({ 'text/uri-list': URI_LIST, 'text/plain': 'plain' });
    expect((await backend.read('text', FULL)).content.toString('utf8')).toBe('plain');
    expect(requested).toEqual(['--list-types', 'text/plain']);
  });
});

describe('LinuxWaylandBackend — AbortSignal, hung helpers, and settled daemon safety (#63)', () => {
  let backend: LinuxWaylandBackend;

  beforeEach(() => {
    backend = new LinuxWaylandBackend();
    vi.resetAllMocks();
  });

  it('rejects immediately without spawning wl-paste or wl-copy when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(backend.inspect(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(backend.read('text', FULL, undefined, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    await expect(backend.write('hi', 'text', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    await expect(backend.clear(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it.each([
    ['wl-paste (inspect)', (b: LinuxWaylandBackend, s: AbortSignal) => b.inspect(s)],
    ['wl-copy (write)', (b: LinuxWaylandBackend, s: AbortSignal) => b.write('hi', 'text', s)],
    ['wl-copy --clear (clear)', (b: LinuxWaylandBackend, s: AbortSignal) => b.clear(s)],
  ])('kills hung %s with SIGTERM then SIGKILL on abort', async (_label, invoke) => {
    vi.useFakeTimers();
    try {
      const fake = scriptedSpawn(() => ({ hang: 'ignore-sigterm' }));
      mockSpawn.mockImplementation(fake.spawnImpl as unknown as typeof spawn);
      const controller = new AbortController();

      const pending = invoke(backend, controller.signal);
      controller.abort();

      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(fake.calls[0]?.killSignals).toEqual(['SIGTERM']);
      await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
      expect(fake.calls[0]?.killSignals).toEqual(['SIGTERM', 'SIGKILL']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('inspectSelection rethrows abort instead of marking measurementFailed and continuing', async () => {
    const controller = new AbortController();
    let resolveHungSpawn!: () => void;
    const hungSpawned = new Promise<void>((resolve) => {
      resolveHungSpawn = resolve;
    });
    const fake = scriptedSpawn((_cmd, args) => {
      if (args.includes('--list-types')) return { stdout: 'text/plain\ntext/html\n' };
      resolveHungSpawn();
      return { hang: true };
    });
    mockSpawn.mockImplementation(fake.spawnImpl as unknown as typeof spawn);

    const inspectPromise = backend.inspect(controller.signal);
    await hungSpawned;
    expect(fake.calls).toHaveLength(2);

    controller.abort();
    await expect(inspectPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(fake.calls).toHaveLength(2);
  });

  it('settled wl-copy daemon is never killed if the signal aborts after write resolves', async () => {
    const fake = scriptedSpawn(() => ({ forks: true }));
    mockSpawn.mockImplementation(fake.spawnImpl as unknown as typeof spawn);
    const controller = new AbortController();

    await backend.write('keep alive', 'text', controller.signal);
    controller.abort();

    expect(fake.calls[0]?.killSignals).toEqual([]);
  });
});

describe('LinuxWaylandBackend — listTypes (#65) and x-kde-passwordManagerHint (#64)', () => {
  let backend: LinuxWaylandBackend;

  beforeEach(() => {
    backend = new LinuxWaylandBackend();
    vi.resetAllMocks();
  });

  it('listTypes() calls wl-paste --list-types without reading payloads and returns [] when empty', async () => {
    const fake = scriptedSpawn((_cmd, args) => {
      expect(args).toEqual(['--list-types']);
      return { stdout: 'text/plain\ntext/html\n' };
    });
    mockSpawn.mockImplementation(fake.spawnImpl as unknown as typeof spawn);

    await expect(backend.listTypes()).resolves.toEqual(['text/plain', 'text/html']);
    expect(fake.calls).toHaveLength(1);

    mockSpawn.mockReturnValueOnce(fakeChild({ exitCode: 1, stderr: 'Nothing is copied' }));
    await expect(backend.listTypes()).resolves.toEqual([]);
  });

  it('readConfidentialHint() passes --no-newline and matches exact UTF-8 "secret"', async () => {
    const fake = scriptedSpawn((_cmd, args) => {
      expect(args).toEqual(['--no-newline', '-t', 'x-kde-passwordManagerHint']);
      return { stdout: 'secret' };
    });
    mockSpawn.mockImplementation(fake.spawnImpl as unknown as typeof spawn);
    await expect(backend.readConfidentialHint()).resolves.toBe(true);

    const fakeNewline = scriptedSpawn(() => ({ stdout: 'secret\n' }));
    mockSpawn.mockImplementation(fakeNewline.spawnImpl as unknown as typeof spawn);
    await expect(backend.readConfidentialHint()).resolves.toBe(false);
  });

  it('read() sets confidential: true when listed as "secret" and adds zero spawns when unlisted', async () => {
    const fakeSecret = scriptedSpawn((_cmd, args) => {
      if (args.includes('--list-types'))
        return { stdout: 'text/plain\nx-kde-passwordManagerHint\n' };
      if (requestedType(args) === 'x-kde-passwordManagerHint') {
        expect(args).toContain('--no-newline');
        return { stdout: 'secret' };
      }
      return { stdout: 'pw123' };
    });
    mockSpawn.mockImplementation(fakeSecret.spawnImpl as unknown as typeof spawn);
    const res = await backend.read('text', FULL);
    expect(res.confidential).toBe(true);
    expect(fakeSecret.calls).toHaveLength(3);

    const fakeUnlisted = scriptedSpawn((_cmd, args) => {
      if (args.includes('--list-types')) return { stdout: 'text/plain\n' };
      return { stdout: 'plain' };
    });
    mockSpawn.mockImplementation(fakeUnlisted.spawnImpl as unknown as typeof spawn);
    const plain = await backend.read('text', FULL);
    expect(plain).not.toHaveProperty('confidential');
    expect(fakeUnlisted.calls).toHaveLength(2);
  });
});

describe('LinuxWaylandBackend — readRaw (#67)', () => {
  let backend: LinuxWaylandBackend;

  beforeEach(() => {
    backend = new LinuxWaylandBackend();
    vi.resetAllMocks();
  });

  it.each(['DELETE', 'INSERT_PROPERTY', 'INSERT_SELECTION', 'MULTIPLE', 'SAVE_TARGETS'])(
    'refuses selection protocol control target %s with ValidationError before spawning wl-paste',
    async (target) => {
      await expect(backend.readRaw(target, FULL)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
      });
      expect(mockSpawn).not.toHaveBeenCalled();
    },
  );

  it('reads an exact offered MIME type with --no-newline, validates full-payload UTF-8, and checks confidential hint', async () => {
    const payload = Buffer.concat([
      Buffer.from('hello'),
      Buffer.from([0xff]),
      Buffer.from('world'),
    ]);
    const fake = scriptedSpawn((_cmd, args) => {
      if (args.includes('--list-types')) {
        return {
          stdout: 'chromium/x-source-url\napplication/octet-stream\nx-kde-passwordManagerHint\n',
        };
      }
      expect(args).toContain('--no-newline');
      const t = requestedType(args);
      if (t === 'chromium/x-source-url') return { stdout: 'https://example.com' };
      if (t === 'application/octet-stream') return { stdout: payload };
      if (t === 'x-kde-passwordManagerHint') return { stdout: 'secret' };
      return { exitCode: 1, stderr: `Clipboard content is not available as requested type "${t}"` };
    });
    mockSpawn.mockImplementation(fake.spawnImpl as unknown as typeof spawn);

    const url = await backend.readRaw('chromium/x-source-url', FULL);
    expect(url).toMatchObject({
      type: 'chromium/x-source-url',
      encoding: 'utf-8',
      confidential: true,
      itemCount: 1,
    });
    expect(url.content.toString('utf8')).toBe('https://example.com');

    // Invalid UTF-8 byte 0xff sits past slice 0 ([0, 4)): encoding is base64 on slice 0.
    const bin0 = await backend.readRaw('application/octet-stream', { offset: 0, limit: 4 });
    expect(bin0.encoding).toBe('base64');
    expect(bin0.content.toString('utf8')).toBe('hell');
  });

  it('returns format_unavailable when requested type is absent from --list-types', async () => {
    mockSpawn.mockReturnValueOnce(listing('text/plain'));
    await expect(backend.readRaw('text/vcard', FULL)).rejects.toMatchObject({
      _clipboardOutcome: true,
      category: 'format_unavailable',
      platform: 'Linux Wayland',
    });
  });
});
