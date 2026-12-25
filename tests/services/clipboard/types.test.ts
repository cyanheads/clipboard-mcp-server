/**
 * @fileoverview Tests for shared domain utilities in types.ts — buildInspectResult,
 * the classified-outcome sentinel, and the ranged-read envelope parser.
 * @module tests/services/clipboard/types.test
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  abortReason,
  attachAbortKill,
  buildInspectResult,
  type ClipboardFormat,
  clipboardOutcome,
  inspectUnreadable,
  isAbortOrTimeout,
  isClipboardOutcome,
  isInspectUnreadable,
  KILL_GRACE_MS,
  parseNativeTypeEntries,
  parseRangedReadEnvelope,
  toRawReadResult,
  toReadResult,
} from '@/services/clipboard/types.js';

describe('parseNativeTypeEntries', () => {
  describe('characterization: measured listings', () => {
    it('parses a list of measured entries, zero bytes included', () => {
      expect(
        parseNativeTypeEntries(
          '[{"type":"public.html","bytes":12},{"type":"public.utf8-plain-text","bytes":0}]',
          'macOS',
        ),
      ).toEqual([
        { type: 'public.html', bytes: 12 },
        { type: 'public.utf8-plain-text', bytes: 0 },
      ]);
    });

    it('parses a single object as a one-entry listing, and null as an empty one', () => {
      expect(parseNativeTypeEntries('{"type":"Text","bytes":5}', 'Windows')).toEqual([
        { type: 'Text', bytes: 5 },
      ]);
      expect(parseNativeTypeEntries('null', 'Windows')).toEqual([]);
    });

    it.each([
      ['non-JSON output', 'not json'],
      ['entries missing a type', '[{"bytes":12}]'],
      ['entries with a non-numeric size', '[{"type":"public.html","bytes":"big"}]'],
      ['a bare string', '"public.html"'],
    ])('rejects %s as unreadable', (_label, raw) => {
      expect(() => parseNativeTypeEntries(raw, 'macOS')).toThrow(/unreadable/);
    });
  });

  describe('#41 — unmeasured and failed entries', () => {
    it('accepts an entry the helper did not size, keeping bytes absent', () => {
      const [entry] = parseNativeTypeEntries('[{"type":"Bitmap"}]', 'Windows');
      expect(entry).toEqual({ type: 'Bitmap' });
      expect(entry).not.toHaveProperty('bytes');
    });

    it('accepts a failed measurement, keeping bytes absent', () => {
      expect(
        parseNativeTypeEntries(
          '[{"type":"public.utf8-plain-text","measurementFailed":true},{"type":"public.rtf","bytes":9}]',
          'macOS',
        ),
      ).toEqual([
        { type: 'public.utf8-plain-text', measurementFailed: true },
        { type: 'public.rtf', bytes: 9 },
      ]);
    });

    it.each([
      [
        'a failed measurement that also carries a size',
        '[{"type":"x","bytes":3,"measurementFailed":true}]',
      ],
      ['a failure flag that is not true', '[{"type":"x","measurementFailed":false}]'],
      ['a non-boolean failure flag', '[{"type":"x","measurementFailed":"yes"}]'],
      ['a negative size', '[{"type":"x","bytes":-1}]'],
      ['a fractional size', '[{"type":"x","bytes":1.5}]'],
    ])('still rejects %s as unreadable', (_label, raw) => {
      let caught: unknown;
      try {
        parseNativeTypeEntries(raw, 'Windows');
      } catch (error) {
        caught = error;
      }
      expect(isInspectUnreadable(caught)).toBe(true);
    });
  });
});

describe('clipboardOutcome (#36)', () => {
  it('builds an Error carrying its category, platform, and cause', () => {
    const cause = Object.assign(new Error('spawn xclip ENOENT'), { code: 'ENOENT' });
    const outcome = clipboardOutcome(
      'Linux X11',
      'xclip not found',
      { category: 'clipboard_unavailable', recoveryHint: 'apt install xclip' },
      cause,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome).toMatchObject({
      message: 'xclip not found',
      category: 'clipboard_unavailable',
      platform: 'Linux X11',
      recoveryHint: 'apt install xclip',
      cause,
    });
    expect(isClipboardOutcome(outcome)).toBe(true);
  });

  it.each(['empty', 'format_unavailable'] as const)(
    'builds a %s outcome with no hint',
    (category) => {
      const outcome = clipboardOutcome('Linux Wayland', 'x', { category });
      expect(outcome.category).toBe(category);
      expect(outcome).not.toHaveProperty('recoveryHint');
      expect(outcome).not.toHaveProperty('cause');
    },
  );

  it.each([
    ['a plain Error', new Error('format not found on clipboard')],
    ['the unreadable-inspection sentinel', inspectUnreadable('macOS', 'x')],
    ['a look-alike with a non-true marker', { _clipboardOutcome: 'yes', category: 'empty' }],
    ['null', null],
    ['a string', 'format_unavailable'],
  ])('rejects %s', (_label, value) => {
    expect(isClipboardOutcome(value)).toBe(false);
  });
});

describe('buildInspectResult — format priority', () => {
  /** The semantic format a type name spells, for entries named after their format. */
  const toFormat = (type: string) =>
    ['text', 'html', 'rtf', 'image', 'files'].includes(type) ? (type as ClipboardFormat) : null;

  /** Inspect entries whose type names are the semantic formats themselves. */
  function inspectOf(...types: string[]) {
    return buildInspectResult(
      types.map((type) => ({ type, bytes: 1 })),
      toFormat,
      1,
    );
  }

  it('ranks files above image, so a file-manager copy resolves to its paths (#59)', () => {
    const result = inspectOf('image', 'files', 'text', 'html');
    expect(result.primaryFormat).toBe('files');
    expect(result.availableFormats).toEqual(['text', 'html', 'image', 'files']);
  });

  it('a files entry whose measurement failed does not make files available', () => {
    expect(buildInspectResult([{ type: 'files', bytes: 1 }], toFormat, 1).availableFormats).toEqual(
      ['files'],
    );
    const result = buildInspectResult(
      [
        { type: 'files', measurementFailed: true },
        { type: 'image', bytes: 9 },
      ],
      toFormat,
      1,
    );
    expect(result.availableFormats).toEqual(['image']);
    expect(result.primaryFormat).toBe('image');
  });

  it.each([0, 1, 3])('reports the itemCount it is given (%i) (#57)', (itemCount) => {
    const entries = itemCount === 0 ? [] : [{ type: 'text', bytes: 1 }];
    expect(buildInspectResult(entries, toFormat, itemCount)).toEqual({
      rawTypes: entries,
      availableFormats: itemCount === 0 ? [] : ['text'],
      itemCount,
      primaryFormat: itemCount === 0 ? 'empty' : 'text',
    });
  });

  it('returns empty primary format when no formats present', () => {
    const result = inspectOf();
    expect(result.primaryFormat).toBe('empty');
    expect(result.availableFormats).toEqual([]);
  });

  it('returns text as primary when only text is present', () => {
    const result = inspectOf('text');
    expect(result.primaryFormat).toBe('text');
    expect(result.availableFormats).toEqual(['text']);
  });

  it('returns image as primary when image and text are present', () => {
    const result = inspectOf('image', 'text');
    expect(result.primaryFormat).toBe('image');
    expect(result.availableFormats).toEqual(['text', 'image']);
  });

  it('returns html as primary over rtf and text', () => {
    const result = inspectOf('text', 'rtf', 'html');
    expect(result.primaryFormat).toBe('html');
  });

  it('ignores types with no semantic format and collapses duplicates', () => {
    const result = inspectOf('TARGETS', 'text', 'text');
    expect(result.availableFormats).toEqual(['text']);
    expect(result.primaryFormat).toBe('text');
  });
});

describe('parseRangedReadEnvelope — revision and mid-read changes (#38)', () => {
  const envelope = (fields: Record<string, unknown>) =>
    JSON.stringify({ present: true, total: 3, contentBase64: 'YWJj', ...fields });

  it('returns the helper revision with the window', () => {
    expect(parseRangedReadEnvelope(envelope({ revision: '42' }), 'macOS', 'Text')).toEqual({
      total: 3,
      contentBase64: 'YWJj',
      revision: '42',
    });
  });

  it.each([
    ['missing', {}],
    ['empty', { revision: '' }],
    ['a number', { revision: 42 }],
  ])('a revision that is %s makes the envelope unreadable', (_label, fields) => {
    expect(() => parseRangedReadEnvelope(envelope(fields), 'Windows', 'RTF')).toThrow(
      expect.objectContaining({ code: -32070 }),
    );
  });

  it('`changed: true` is the typed representation_changed outcome, never unreadable', () => {
    let thrown: unknown;
    try {
      parseRangedReadEnvelope(JSON.stringify({ changed: true }), 'macOS', 'HTML');
    } catch (err) {
      thrown = err;
    }
    expect(isClipboardOutcome(thrown)).toBe(true);
    expect(thrown).toMatchObject({
      category: 'representation_changed',
      platform: 'macOS',
      message: 'The clipboard changed while its HTML was being read.',
    });
  });

  it('characterization: `present: false` is still format_unavailable', () => {
    expect(() =>
      parseRangedReadEnvelope(JSON.stringify({ present: false }), 'macOS', 'RTF'),
    ).toThrow(expect.objectContaining({ category: 'format_unavailable' }));
  });
});

describe('parseRangedReadEnvelope — itemCount and omittedPaths (#57, #59)', () => {
  const envelope = (fields: Record<string, unknown>) =>
    JSON.stringify({ present: true, total: 3, contentBase64: 'YWJj', revision: '7', ...fields });

  it('carries the item count and the omitted-path count a helper reports', () => {
    expect(
      parseRangedReadEnvelope(envelope({ itemCount: 3, omittedPaths: 2 }), 'macOS', 'Files'),
    ).toEqual({ total: 3, contentBase64: 'YWJj', revision: '7', itemCount: 3, omittedPaths: 2 });
  });

  it('keeps an omitted-path count of 0 as the helper printed it', () => {
    expect(parseRangedReadEnvelope(envelope({ omittedPaths: 0 }), 'macOS', 'Files')).toEqual({
      total: 3,
      contentBase64: 'YWJj',
      revision: '7',
      omittedPaths: 0,
    });
  });

  it('leaves both out when the helper reports neither', () => {
    const window = parseRangedReadEnvelope(envelope({}), 'Windows', 'Text');
    expect(window).not.toHaveProperty('itemCount');
    expect(window).not.toHaveProperty('omittedPaths');
  });

  it('accepts 0 as either count', () => {
    expect(
      parseRangedReadEnvelope(envelope({ itemCount: 0, omittedPaths: 0 }), 'macOS', 'Files'),
    ).toMatchObject({ itemCount: 0, omittedPaths: 0 });
  });

  it.each([
    ['a string itemCount', { itemCount: '3' }],
    ['a null itemCount', { itemCount: null }],
    ['a boolean itemCount', { itemCount: true }],
    ['a negative itemCount', { itemCount: -1 }],
    ['a fractional itemCount', { itemCount: 2.5 }],
    ['a string omittedPaths', { omittedPaths: '1' }],
    ['an array omittedPaths', { omittedPaths: [1] }],
    ['a negative omittedPaths', { omittedPaths: -2 }],
    ['a fractional omittedPaths', { omittedPaths: 0.5 }],
  ])('%s makes the envelope unreadable', (_label, fields) => {
    expect(() => parseRangedReadEnvelope(envelope(fields), 'macOS', 'Files')).toThrow(
      expect.objectContaining({ code: -32070 }),
    );
  });

  it.each(['itemCount', 'omittedPaths'])(
    'a %s past the largest double (JSON 1e400, parsed as Infinity) makes the envelope unreadable',
    (field) => {
      const raw = envelope({}).replace(/\}$/, `,"${field}":1e400}`);
      expect(() => parseRangedReadEnvelope(raw, 'macOS', 'Files')).toThrow(
        expect.objectContaining({ code: -32070 }),
      );
    },
  );

  it('an absent envelope stays format_unavailable whatever counts ride it', () => {
    const raw = JSON.stringify({ present: false, itemCount: -1, omittedPaths: 0.5 });
    expect(() => parseRangedReadEnvelope(raw, 'macOS', 'Files')).toThrow(
      expect.objectContaining({ category: 'format_unavailable' }),
    );
  });
});

describe('toReadResult — items (#57, #59)', () => {
  const window = { total: 3, contentBase64: 'YWJj', revision: 'r' };

  it('builds the result from the window and the item metadata', () => {
    expect(
      toReadResult('files', { ...window, omittedPaths: 2 }, { itemCount: 3, itemScope: 'all' }),
    ).toEqual({
      format: 'files',
      content: Buffer.from('abc'),
      totalByteSize: 3,
      revision: 'r',
      itemCount: 3,
      itemScope: 'all',
      omittedPaths: 2,
    });
  });

  it('takes itemCount from the item metadata, never from the window', () => {
    expect(toReadResult('text', { ...window, itemCount: 5 }, { itemCount: 2 }).itemCount).toBe(2);
  });

  it('leaves out an absent itemScope and an omitted-path count of 0', () => {
    const result = toReadResult('files', { ...window, omittedPaths: 0 }, { itemCount: 1 });
    expect(result).not.toHaveProperty('itemScope');
    expect(result).not.toHaveProperty('omittedPaths');
  });

  it.each(['first', 'joined', 'all'] as const)('carries the %s item scope', (itemScope) => {
    expect(toReadResult('html', window, { itemCount: 2, itemScope }).itemScope).toBe(itemScope);
  });

  it('characterization: image dimensions still pass through', () => {
    expect(
      toReadResult('image', { ...window, width: 13, height: 7 }, { itemCount: 1 }),
    ).toMatchObject({ width: 13, height: 7 });
  });

  it('carries confidential: true from the ranged envelope and omits it when false or absent (#64)', () => {
    const rawTrue = JSON.stringify({
      present: true,
      total: 3,
      contentBase64: 'YWJj',
      revision: '7',
      confidential: true,
    });
    const winTrue = parseRangedReadEnvelope(rawTrue, 'macOS', 'Text');
    expect(winTrue.confidential).toBe(true);
    expect(toReadResult('text', winTrue, { itemCount: 1 }).confidential).toBe(true);

    const rawFalse = JSON.stringify({
      present: true,
      total: 3,
      contentBase64: 'YWJj',
      revision: '7',
      confidential: false,
    });
    const winFalse = parseRangedReadEnvelope(rawFalse, 'Windows', 'Text');
    expect(winFalse).not.toHaveProperty('confidential');
    expect(toReadResult('text', winFalse, { itemCount: 1 })).not.toHaveProperty('confidential');

    for (const bad of ['yes', 1, null]) {
      const rawBad = JSON.stringify({
        present: true,
        total: 3,
        contentBase64: 'YWJj',
        revision: '7',
        confidential: bad,
      });
      expect(() => parseRangedReadEnvelope(rawBad, 'macOS', 'Text')).toThrow(
        expect.objectContaining({ code: -32070 }),
      );
    }
  });
});

describe('clipboard_timeout and subprocess abort helpers (#63)', () => {
  it('builds clipboard_timeout outcomes with optional previousContent', () => {
    const plain = clipboardOutcome('macOS', 'timed out', { category: 'clipboard_timeout' });
    expect(isClipboardOutcome(plain)).toBe(true);
    expect(plain.category).toBe('clipboard_timeout');
    expect(plain).not.toHaveProperty('previousContent');
    expect(isAbortOrTimeout(plain)).toBe(true);

    const withPrev = clipboardOutcome('Linux X11', 'write timed out', {
      category: 'clipboard_timeout',
      previousContent: 'saved note',
    });
    expect(withPrev).toMatchObject({
      category: 'clipboard_timeout',
      previousContent: 'saved note',
    });
  });

  it('normalizes abortReason across Error, string, and default reasons', () => {
    const c1 = new AbortController();
    const custom = new Error('caller cancelled');
    c1.abort(custom);
    expect(abortReason(c1.signal)).toBe(custom);

    const c2 = new AbortController();
    c2.abort('stopped');
    expect(abortReason(c2.signal)).toMatchObject({ name: 'AbortError', message: 'stopped' });

    const c3 = new AbortController();
    c3.abort();
    expect(abortReason(c3.signal).name).toBe('AbortError');
    expect(isAbortOrTimeout(abortReason(c3.signal))).toBe(true);
  });

  it('attachAbortKill sends SIGTERM, escalates to SIGKILL after grace if hung, and clears timer on close', async () => {
    vi.useFakeTimers();
    try {
      const makeChild = () => {
        const child = new EventEmitter() as EventEmitter & {
          exitCode: number | null;
          kill: ReturnType<typeof vi.fn>;
          signalCode: NodeJS.Signals | null;
          stderr: { destroy: ReturnType<typeof vi.fn> };
          stdin: { destroy: ReturnType<typeof vi.fn> };
          stdout: { destroy: ReturnType<typeof vi.fn> };
        };
        child.exitCode = null;
        child.signalCode = null;
        child.kill = vi.fn().mockReturnValue(true);
        child.stdin = { destroy: vi.fn() };
        child.stdout = { destroy: vi.fn() };
        child.stderr = { destroy: vi.fn() };
        return child;
      };

      // Case 1: Hung child ignores SIGTERM -> escalates to SIGKILL after KILL_GRACE_MS.
      const hung = makeChild();
      const c1 = new AbortController();
      const onAbort1 = vi.fn();
      attachAbortKill(hung as unknown as ChildProcess, c1.signal, onAbort1);
      c1.abort();
      expect(hung.kill).toHaveBeenCalledTimes(1);
      expect(hung.kill).toHaveBeenCalledWith('SIGTERM');
      expect(hung.stdin.destroy).toHaveBeenCalledTimes(1);
      expect(hung.stdout.destroy).toHaveBeenCalledTimes(1);
      expect(hung.stderr.destroy).toHaveBeenCalledTimes(1);
      expect(onAbort1).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
      expect(hung.kill).toHaveBeenCalledTimes(2);
      expect(hung.kill).toHaveBeenLastCalledWith('SIGKILL');

      // Case 2: Cooperative child exits on SIGTERM -> grace timer cleared, SIGKILL never sent.
      const polite = makeChild();
      const c2 = new AbortController();
      attachAbortKill(polite as unknown as ChildProcess, c2.signal, vi.fn());
      c2.abort();
      expect(polite.kill).toHaveBeenCalledWith('SIGTERM');
      polite.emit('close', null, 'SIGTERM');
      await vi.advanceTimersByTimeAsync(KILL_GRACE_MS * 2);
      expect(polite.kill).toHaveBeenCalledTimes(1);

      // Case 3: Settled child detaches abort listener -> later abort never kills it.
      const settled = makeChild();
      const c3 = new AbortController();
      const onAbort3 = vi.fn();
      const detach = attachAbortKill(settled as unknown as ChildProcess, c3.signal, onAbort3);
      detach();
      c3.abort();
      expect(settled.kill).not.toHaveBeenCalled();
      expect(onAbort3).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('parseRangedReadEnvelope and toRawReadResult (#67)', () => {
  it('accepts utf-8 and base64 encoding fields and rejects invalid encoding values', () => {
    for (const encoding of ['utf-8', 'base64'] as const) {
      const win = parseRangedReadEnvelope(
        JSON.stringify({
          present: true,
          total: 3,
          contentBase64: Buffer.from('abc').toString('base64'),
          revision: 'r1',
          itemCount: 2,
          encoding,
          confidential: true,
        }),
        'macOS',
        'com.example.raw',
      );
      expect(win.encoding).toBe(encoding);
      const rawRes = toRawReadResult(
        'com.example.raw',
        { ...win, encoding },
        { itemCount: 2, itemScope: 'pasteboard' },
      );
      expect(rawRes).toEqual({
        type: 'com.example.raw',
        encoding,
        content: Buffer.from('abc'),
        totalByteSize: 3,
        revision: 'r1',
        itemCount: 2,
        itemScope: 'pasteboard',
        confidential: true,
      });
    }

    expect(() =>
      parseRangedReadEnvelope(
        JSON.stringify({
          present: true,
          total: 3,
          contentBase64: Buffer.from('abc').toString('base64'),
          revision: 'r1',
          encoding: 'ascii',
        }),
        'Windows',
        'CustomFormat',
      ),
    ).toThrow(/unreadable response/);
  });
});
