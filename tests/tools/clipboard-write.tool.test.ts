/**
 * @fileoverview Tests for clipboard_write tool.
 * @module tests/tools/clipboard-write.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clipboardWrite } from '@/mcp-server/tools/definitions/clipboard-write.tool.js';
import { SIZE_LIMITS } from '@/services/clipboard/clipboard-service.js';
import { clipboardOutcome } from '@/services/clipboard/types.js';

vi.mock('@/services/clipboard/clipboard-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/clipboard/clipboard-service.js')>();
  return {
    ...actual,
    getClipboardService: vi.fn(),
    initClipboardService: vi.fn(),
  };
});

import { getClipboardService } from '@/services/clipboard/clipboard-service.js';

const mockGetService = vi.mocked(getClipboardService);

describe('clipboardWrite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('qualifies the HTML plain-text fallback as a macOS and Windows capability', () => {
    expect(clipboardWrite.description).toContain('macOS and Windows');
    expect(clipboardWrite.input.shape.format.description).toContain('macOS and Windows');
  });

  it('says the macOS and Windows plain-text fallback keeps line breaks and cell tabs, not list markers', () => {
    for (const text of [
      clipboardWrite.description,
      clipboardWrite.input.shape.format.description,
    ]) {
      expect(text).toContain(
        'plain-text fallback that keeps line breaks and separates table cells with tabs, but drops list markers and numbering',
      );
    }
  });

  it('states that a Linux HTML write reaches plain-text paste targets as raw markup', () => {
    for (const text of [
      clipboardWrite.description,
      clipboardWrite.input.shape.format.description,
    ]) {
      expect(text).toContain('On Linux');
      expect(text).toMatch(/plain-text types/);
      expect(text).toMatch(/X11/);
      expect(text).not.toMatch(/publish only text\/html/);
    }
  });

  it('documents the macOS non-ASCII HTML <meta charset="utf-8"> prefix on format (#62)', () => {
    expect(clipboardWrite.input.shape.format.description).toContain('<meta charset="utf-8">');
    expect(clipboardWrite.input.shape.format.description).toMatch(/read-back/);
  });

  describe('write text', () => {
    it('writes plain text and returns byteSize', async () => {
      const writeMock = vi.fn().mockResolvedValueOnce({ format: 'text' as const, byteSize: 11 });
      mockGetService.mockReturnValueOnce({ write: writeMock } as ReturnType<
        typeof getClipboardService
      >);

      const ctx = createMockContext({ errors: clipboardWrite.errors });
      const input = clipboardWrite.input.parse({ content: 'hello world', format: 'text' });
      const result = await clipboardWrite.handler(input, ctx);
      expect(result.format).toBe('text');
      expect(result.byteSize).toBe(11);
    });

    it('uses "text" as default format', async () => {
      const writeMock = vi.fn().mockResolvedValueOnce({ format: 'text' as const, byteSize: 5 });
      mockGetService.mockReturnValueOnce({ write: writeMock } as ReturnType<
        typeof getClipboardService
      >);

      const ctx = createMockContext({ errors: clipboardWrite.errors });
      // Omit format — should default to "text"
      const input = clipboardWrite.input.parse({ content: 'hello' });
      const result = await clipboardWrite.handler(input, ctx);
      expect(result.format).toBe('text');
    });

    it('writes unicode and emoji correctly', async () => {
      const text = 'Hello 世界 🌍';
      const bytes = Buffer.byteLength(text, 'utf8');
      const writeMock = vi.fn().mockResolvedValueOnce({ format: 'text' as const, byteSize: bytes });
      mockGetService.mockReturnValueOnce({ write: writeMock } as ReturnType<
        typeof getClipboardService
      >);

      const ctx = createMockContext({ errors: clipboardWrite.errors });
      const input = clipboardWrite.input.parse({ content: text, format: 'text' });
      const result = await clipboardWrite.handler(input, ctx);
      expect(result.byteSize).toBe(bytes);
      expect(writeMock).toHaveBeenCalledWith(text, 'text', ctx);
    });
  });

  describe('write html', () => {
    it('writes HTML and returns correct format and byteSize', async () => {
      const html = '<html><body><b>Test</b></body></html>';
      const bytes = Buffer.byteLength(html, 'utf8');
      const writeMock = vi.fn().mockResolvedValueOnce({ format: 'html' as const, byteSize: bytes });
      mockGetService.mockReturnValueOnce({ write: writeMock } as ReturnType<
        typeof getClipboardService
      >);

      const ctx = createMockContext({ errors: clipboardWrite.errors });
      const input = clipboardWrite.input.parse({ content: html, format: 'html' });
      const result = await clipboardWrite.handler(input, ctx);
      expect(result.format).toBe('html');
      expect(result.byteSize).toBe(bytes);
    });

    it('writes HTML with special chars including script tags', async () => {
      const html = '<html><body><script>alert(1)</script></body></html>';
      const bytes = Buffer.byteLength(html, 'utf8');
      const writeMock = vi.fn().mockResolvedValueOnce({ format: 'html' as const, byteSize: bytes });
      mockGetService.mockReturnValueOnce({ write: writeMock } as ReturnType<
        typeof getClipboardService
      >);

      const ctx = createMockContext({ errors: clipboardWrite.errors });
      const input = clipboardWrite.input.parse({ content: html, format: 'html' });
      const result = await clipboardWrite.handler(input, ctx);
      expect(result.byteSize).toBe(bytes);
      // Service is called with raw content — service handles safe passing to subprocess
      expect(writeMock).toHaveBeenCalledWith(html, 'html', ctx);
    });
  });

  describe('error: content_too_large', () => {
    it('throws content_too_large when service signals size exceeded', async () => {
      const oversized = Object.assign(new Error('content_too_large'), {
        _contentTooLarge: true,
        bytes: SIZE_LIMITS.WRITE + 1,
        limit: SIZE_LIMITS.WRITE,
      });
      const writeMock = vi.fn().mockRejectedValueOnce(oversized);
      mockGetService.mockReturnValueOnce({ write: writeMock } as ReturnType<
        typeof getClipboardService
      >);

      const ctx = createMockContext({ errors: clipboardWrite.errors });
      const input = clipboardWrite.input.parse({ content: 'x', format: 'text' });
      await expect(clipboardWrite.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'content_too_large', bytes: SIZE_LIMITS.WRITE + 1 },
      });
    });
  });

  describe('edge cases', () => {
    it('rejects an empty write and points at the clear mode instead', () => {
      expect(() => clipboardWrite.input.parse({ content: '', format: 'text' })).toThrow(
        /clear: true/,
      );
    });

    it('handles content with injection-like chars (service owns safety)', async () => {
      const payload = '"; $(whoami); "';
      const writeMock = vi.fn().mockResolvedValueOnce({
        format: 'text' as const,
        byteSize: Buffer.byteLength(payload, 'utf8'),
      });
      mockGetService.mockReturnValueOnce({ write: writeMock } as ReturnType<
        typeof getClipboardService
      >);

      const ctx = createMockContext({ errors: clipboardWrite.errors });
      const input = clipboardWrite.input.parse({ content: payload, format: 'text' });
      const result = await clipboardWrite.handler(input, ctx);
      expect(result.format).toBe('text');
      // The service receives the raw payload — it's responsible for safe subprocess passing
      expect(writeMock).toHaveBeenCalledWith(payload, 'text', ctx);
    });
  });

  describe('format()', () => {
    it('renders format and byteSize', () => {
      const output = { format: 'text' as const, byteSize: 42 };
      const blocks = clipboardWrite.format!(output);
      const text = blocks.find((b) => b.type === 'text')?.text ?? '';
      expect(text).toContain('text');
      expect(text).toContain('42');
    });

    it('renders html format with byteSize', () => {
      const output = { format: 'html' as const, byteSize: 512 };
      const blocks = clipboardWrite.format!(output);
      const text = blocks.find((b) => b.type === 'text')?.text ?? '';
      expect(text).toContain('html');
      expect(text).toContain('512');
    });
  });
});

describe('clipboardWrite — response-surface characterization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the service result unchanged', async () => {
    const writeMock = vi.fn().mockResolvedValueOnce({ format: 'html' as const, byteSize: 12 });
    mockGetService.mockReturnValueOnce({ write: writeMock } as ReturnType<
      typeof getClipboardService
    >);

    const ctx = createMockContext({ errors: clipboardWrite.errors });
    const input = clipboardWrite.input.parse({ content: '<p>Hello</p>', format: 'html' });
    await expect(clipboardWrite.handler(input, ctx)).resolves.toEqual({
      format: 'html',
      byteSize: 12,
    });
  });

  it('rethrows an unrecognized backend failure unchanged', async () => {
    const writeMock = vi.fn().mockRejectedValueOnce(new Error('pbcopy exited 1'));
    mockGetService.mockReturnValueOnce({ write: writeMock } as ReturnType<
      typeof getClipboardService
    >);

    const ctx = createMockContext({ errors: clipboardWrite.errors });
    const input = clipboardWrite.input.parse({ content: 'x', format: 'text' });
    await expect(clipboardWrite.handler(input, ctx)).rejects.toThrow('pbcopy exited 1');
  });

  it('format() emits exactly one text block carrying the format and size labels', () => {
    const blocks = clipboardWrite.format!({ format: 'text', byteSize: 1234 });
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe('text');
    const text = blocks[0]?.type === 'text' ? blocks[0].text : '';
    expect(text).toContain('**Format written:** text');
    expect(text).toContain('1,234');
  });
});

describe('clipboardWrite — previous clipboard contents (#28)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns previousContent supplied by the service', async () => {
    const writeMock = vi.fn().mockResolvedValueOnce({
      format: 'text' as const,
      byteSize: 3,
      previousContent: 'the old note',
    });
    mockGetService.mockReturnValueOnce({ write: writeMock } as ReturnType<
      typeof getClipboardService
    >);

    const ctx = createMockContext({ errors: clipboardWrite.errors });
    const input = clipboardWrite.input.parse({ content: 'new', format: 'text' });
    const result = await clipboardWrite.handler(input, ctx);

    expect(result.previousContent).toBe('the old note');
  });

  it('omits previousContent when the service reports none', async () => {
    const writeMock = vi.fn().mockResolvedValueOnce({ format: 'text' as const, byteSize: 3 });
    mockGetService.mockReturnValueOnce({ write: writeMock } as ReturnType<
      typeof getClipboardService
    >);

    const ctx = createMockContext({ errors: clipboardWrite.errors });
    const input = clipboardWrite.input.parse({ content: 'new', format: 'text' });
    const result = await clipboardWrite.handler(input, ctx);

    expect(result).not.toHaveProperty('previousContent');
  });

  it('keeps the previousContent description text aligned with omission cases', () => {
    expect(clipboardWrite.output.shape.previousContent.description).toBe(
      'Plain-text content that was on the clipboard before this write or clear, if any and within size limits. Write it back with clipboard_write to undo an unintended overwrite. Absent if the clipboard was empty, held no text representation, the prior content was marked confidential by its source, exceeded the read size limit, or reading it timed out.',
    );
  });

  it('declares previousContent as an optional string on the output schema', () => {
    const parsed = clipboardWrite.output.parse({ format: 'text', byteSize: 1 });
    expect(parsed).not.toHaveProperty('previousContent');
    expect(
      clipboardWrite.output.parse({ format: 'text', byteSize: 1, previousContent: 'x' }),
    ).toMatchObject({
      previousContent: 'x',
    });
  });

  describe('format()', () => {
    function render(previousContent?: string): string {
      const blocks = clipboardWrite.format!({
        format: 'text',
        byteSize: 3,
        ...(previousContent !== undefined && { previousContent }),
      });
      return blocks.find((b) => b.type === 'text')?.text ?? '';
    }

    it('renders the previous contents when present', () => {
      const text = render('the old note');
      expect(text).toContain('the old note');
      expect(text.toLowerCase()).toContain('previous');
    });

    it('omits the previous-contents line cleanly when absent', () => {
      const text = render();
      expect(text.toLowerCase()).not.toContain('previous');
      expect(text.trimEnd()).toBe(text);
    });

    it('fences prior contents so markdown metacharacters cannot control rendering', () => {
      const prior = 'a ``` fence | *emphasis* <b>tag</b>';
      const text = render(prior);
      const match = /(`{3,})[^\n]*\n([\s\S]*)\n\1/.exec(text);
      expect(match?.[2]).toBe(prior);
      expect(match![1]!.length).toBeGreaterThan(3);
    });
  });
});

describe('clipboardWrite — explicit clear (#24)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function serviceWithClear(result: Record<string, unknown>) {
    const clearMock = vi.fn().mockResolvedValueOnce(result);
    const writeMock = vi.fn();
    mockGetService.mockReturnValueOnce({
      clear: clearMock,
      write: writeMock,
    } as unknown as ReturnType<typeof getClipboardService>);
    return { clearMock, writeMock };
  }

  describe('input schema', () => {
    it('accepts clear: true with no content', () => {
      expect(clipboardWrite.input.parse({ clear: true })).toMatchObject({ clear: true });
    });

    it('leaves an ordinary write unchanged', () => {
      expect(clipboardWrite.input.parse({ content: 'hello' })).toEqual({
        content: 'hello',
        format: 'text',
        clear: false,
      });
    });

    it.each([
      ['neither content nor clear', {}],
      ['an empty content string', { content: '' }],
      ['an empty content string with clear: false', { content: '', clear: false }],
      ['content with clear omitted but blank', { content: '', format: 'html' }],
    ])('rejects %s with guidance naming clear: true', (_label, args) => {
      expect(() => clipboardWrite.input.parse(args)).toThrow(/clear: true/);
    });

    it.each([
      ['content alongside clear: true', { content: 'ignored', clear: true }],
      ['html content alongside clear: true', { content: '<b>x</b>', format: 'html', clear: true }],
    ])('rejects %s rather than silently discarding the content', (_label, args) => {
      expect(() => clipboardWrite.input.parse(args)).toThrow(/not both|only one/i);
    });

    it('describes the clear mode on the tool and the field', () => {
      expect(clipboardWrite.description).toContain('clear');
      expect(clipboardWrite.input.shape.clear.description).toContain('clear');
      expect(clipboardWrite.input.shape.content.description).toContain('clear');
    });
  });

  describe('handler', () => {
    it('clears the clipboard and reports a zero-byte cleared result', async () => {
      const { clearMock, writeMock } = serviceWithClear({ byteSize: 0, cleared: true });

      const ctx = createMockContext({ errors: clipboardWrite.errors });
      const result = await clipboardWrite.handler(clipboardWrite.input.parse({ clear: true }), ctx);

      expect(result).toEqual({ byteSize: 0, cleared: true });
      expect(clearMock).toHaveBeenCalledWith(ctx);
      expect(writeMock).not.toHaveBeenCalled();
    });

    it('returns previousContent captured before the clear', async () => {
      serviceWithClear({ byteSize: 0, cleared: true, previousContent: 'the old note' });

      const ctx = createMockContext({ errors: clipboardWrite.errors });
      const result = await clipboardWrite.handler(clipboardWrite.input.parse({ clear: true }), ctx);

      expect(result.previousContent).toBe('the old note');
    });

    it('refuses an empty write reaching the handler unvalidated', async () => {
      mockGetService.mockReturnValueOnce({ write: vi.fn() } as unknown as ReturnType<
        typeof getClipboardService
      >);

      const ctx = createMockContext({ errors: clipboardWrite.errors });
      await expect(
        clipboardWrite.handler({ clear: false, format: 'text' } as never, ctx),
      ).rejects.toThrow(/clear: true/);
    });

    it('propagates a backend clear failure', async () => {
      const clearMock = vi.fn().mockRejectedValueOnce(new Error('xsel exited 1'));
      mockGetService.mockReturnValueOnce({ clear: clearMock } as unknown as ReturnType<
        typeof getClipboardService
      >);

      const ctx = createMockContext({ errors: clipboardWrite.errors });
      await expect(
        clipboardWrite.handler(clipboardWrite.input.parse({ clear: true }), ctx),
      ).rejects.toThrow('xsel exited 1');
    });

    it('maps an unavailable clipboard during clear to clipboard_unavailable (#36)', async () => {
      const clearMock = vi.fn().mockRejectedValueOnce(
        clipboardOutcome('Linux X11', 'xsel not found', {
          category: 'clipboard_unavailable',
          recoveryHint: 'Install xsel (apt install xsel), then retry.',
        }),
      );
      mockGetService.mockReturnValueOnce({ clear: clearMock } as unknown as ReturnType<
        typeof getClipboardService
      >);

      const ctx = createMockContext({ errors: clipboardWrite.errors });
      await expect(
        clipboardWrite.handler(clipboardWrite.input.parse({ clear: true }), ctx),
      ).rejects.toMatchObject({
        data: {
          reason: 'clipboard_unavailable',
          recovery: { hint: 'Install xsel (apt install xsel), then retry.' },
        },
      });
    });
  });

  describe('output schema', () => {
    it('accepts a cleared result with no format', () => {
      expect(clipboardWrite.output.parse({ byteSize: 0, cleared: true })).toEqual({
        byteSize: 0,
        cleared: true,
      });
    });

    it('still accepts an ordinary write result', () => {
      expect(clipboardWrite.output.parse({ format: 'text', byteSize: 5 })).toEqual({
        format: 'text',
        byteSize: 5,
      });
    });
  });

  describe('format()', () => {
    function render(output: Parameters<NonNullable<typeof clipboardWrite.format>>[0]): string {
      return clipboardWrite.format!(output).find((b) => b.type === 'text')?.text ?? '';
    }

    it('renders the cleared case without claiming a format was written', () => {
      const text = render({ byteSize: 0, cleared: true });
      expect(text).toContain('true');
      expect(text.toLowerCase()).toContain('cleared');
      expect(text).not.toMatch(/\*\*Format written:\*\* (text|html)/);
    });

    it('renders the prior contents alongside a clear', () => {
      const text = render({ byteSize: 0, cleared: true, previousContent: 'the old note' });
      expect(text).toContain('the old note');
      expect(text.toLowerCase()).toContain('previous');
    });

    it('leaves an ordinary write rendering unchanged', () => {
      const text = render({ format: 'text', byteSize: 1234 });
      expect(text).toContain('**Format written:** text');
      expect(text).toContain('1,234');
      expect(text.toLowerCase()).not.toContain('cleared');
    });
  });
});

describe('clipboardWrite — clipboard_timeout and pre-write timeout notice (#63)', () => {
  const PRE_WRITE_NOTICE =
    'The previous contents could not be read before the deadline and were replaced.';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('declares clipboard_timeout as retryable Timeout directing to copy again or clipboard_write', () => {
    const entry = clipboardWrite.errors?.find((e) => e.reason === 'clipboard_timeout');
    expect(entry?.code).toBe(JsonRpcErrorCode.Timeout);
    expect(entry?.retryable).toBe(true);
    expect(entry?.recovery).toMatch(/copy/i);
    expect(entry?.recovery).toMatch(/clipboard_write/);
  });

  it('emits enrichment.notice on both surfaces when priorTimedOut is true on write or clear, without leaking priorTimedOut', async () => {
    for (const [input, serviceResult] of [
      [
        { content: 'hello', format: 'text' },
        { format: 'text' as const, byteSize: 5, priorTimedOut: true as const },
      ],
      [{ clear: true }, { byteSize: 0, cleared: true as const, priorTimedOut: true as const }],
    ] as const) {
      mockGetService.mockReturnValueOnce({
        write: vi.fn().mockResolvedValueOnce(serviceResult),
        clear: vi.fn().mockResolvedValueOnce(serviceResult),
      } as unknown as ReturnType<typeof getClipboardService>);

      const result = await runToolContract(clipboardWrite, input);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ notice: PRE_WRITE_NOTICE });
      expect(result.structuredContent).not.toHaveProperty('priorTimedOut');
      const text = result.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      expect(text).toContain(PRE_WRITE_NOTICE);
    }
  });

  it('maps clipboard_timeout carrying captured previousContent in data and omits it when absent', async () => {
    mockGetService.mockReturnValueOnce({
      write: vi
        .fn()
        .mockRejectedValueOnce(
          clipboardOutcome(
            'macOS',
            'Writing to the clipboard timed out; the clipboard may be empty or partly written.',
            { category: 'clipboard_timeout', previousContent: 'prior note' },
          ),
        ),
    } as unknown as ReturnType<typeof getClipboardService>);

    const withPrev = await runToolContract(clipboardWrite, { content: 'new' });
    expect(withPrev.isError).toBe(true);
    expect(withPrev.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Timeout,
        data: {
          reason: 'clipboard_timeout',
          retryable: true,
          platform: 'macOS',
          previousContent: 'prior note',
        },
      },
    });

    mockGetService.mockReturnValueOnce({
      clear: vi
        .fn()
        .mockRejectedValueOnce(
          clipboardOutcome(
            'Linux X11',
            'Clearing the clipboard timed out; the clipboard may be empty or partly written.',
            { category: 'clipboard_timeout' },
          ),
        ),
    } as unknown as ReturnType<typeof getClipboardService>);

    const withoutPrev = await runToolContract(clipboardWrite, { clear: true });
    expect(withoutPrev.isError).toBe(true);
    const errData = (withoutPrev.structuredContent as { error: { data?: Record<string, unknown> } })
      .error.data;
    expect(errData).toMatchObject({ reason: 'clipboard_timeout', retryable: true });
    expect(errData).not.toHaveProperty('previousContent');
  });
});

describe('clipboardWrite — previousFormats (#65) and confidential notice composition (#64)', () => {
  const CONFIDENTIAL_NOTICE =
    'The replaced text was marked confidential by its source and is not returned.';
  const TIMEOUT_NOTICE =
    'The previous contents could not be read before the deadline and were replaced.';
  const NON_STANDARD_NOTICE =
    'The replaced content was in non-standard clipboard types not captured in previousContent and can only be recovered by copying again.';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function textOf(result: Awaited<ReturnType<typeof runToolContract>>): string {
    return result.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
  }

  it.each([
    ['empty clipboard', { format: 'text' as const, byteSize: 3, previousFormats: [] }, undefined],
    [
      'plain text captured',
      { format: 'text' as const, byteSize: 3, previousContent: 'old', previousFormats: ['text'] },
      undefined,
    ],
    [
      'confidential text only (excludes text from lost-formats list)',
      {
        format: 'text' as const,
        byteSize: 3,
        previousFormats: ['text'],
        priorConfidential: true as const,
      },
      CONFIDENTIAL_NOTICE,
    ],
    [
      'confidential text + html (composes both without duplicating text)',
      {
        format: 'text' as const,
        byteSize: 3,
        previousFormats: ['text', 'html'],
        priorConfidential: true as const,
      },
      `${CONFIDENTIAL_NOTICE} The replaced content included html, which previousContent did not capture and can only be recovered by copying again.`,
    ],
    [
      'pre-write timeout with text + image (composes both without duplicating text)',
      {
        format: 'text' as const,
        byteSize: 3,
        previousFormats: ['text', 'image'],
        priorTimedOut: true as const,
      },
      `${TIMEOUT_NOTICE} The replaced content included image, which previousContent did not capture and can only be recovered by copying again.`,
    ],
    [
      'pre-write timeout with text only (excludes text from lost-formats list)',
      {
        format: 'text' as const,
        byteSize: 3,
        previousFormats: ['text'],
        priorTimedOut: true as const,
      },
      TIMEOUT_NOTICE,
    ],
    [
      'text captured + html + image uncaptured',
      {
        format: 'text' as const,
        byteSize: 3,
        previousContent: 'old',
        previousFormats: ['text', 'html', 'image'],
      },
      'The replaced content included html, image, which previousContent did not capture and can only be recovered by copying again.',
    ],
    [
      'zero-byte plain text replaced (no false lost-text notice)',
      {
        format: 'text' as const,
        byteSize: 3,
        previousFormats: ['text'],
        priorTextEmpty: true as const,
      },
      undefined,
    ],
    [
      'zero-byte plain text + html replaced (reports html only)',
      {
        format: 'text' as const,
        byteSize: 3,
        previousFormats: ['text', 'html'],
        priorTextEmpty: true as const,
      },
      'The replaced content included html, which previousContent did not capture and can only be recovered by copying again.',
    ],
    [
      'oversized plain text (uncaptured for non-confidential, non-timeout reason)',
      {
        format: 'text' as const,
        byteSize: 3,
        previousFormats: ['text'],
      },
      'The replaced content included text, which previousContent did not capture and can only be recovered by copying again.',
    ],
    [
      'non-standard clipboard types only (reconciled wording)',
      {
        format: 'text' as const,
        byteSize: 3,
        previousFormats: [],
        priorHadUnrecognizedTypes: true as const,
      },
      NON_STANDARD_NOTICE,
    ],
    [
      'non-standard types with pre-write timeout (timeout notice only)',
      {
        format: 'text' as const,
        byteSize: 3,
        previousFormats: [],
        priorHadUnrecognizedTypes: true as const,
        priorTimedOut: true as const,
      },
      TIMEOUT_NOTICE,
    ],
  ])('notice matrix: %s', async (_label, serviceResult, expectedNotice) => {
    mockGetService.mockReturnValueOnce({
      write: vi.fn().mockResolvedValueOnce(serviceResult),
      clear: vi.fn(),
    } as unknown as ReturnType<typeof getClipboardService>);

    const result = await runToolContract(clipboardWrite, { content: 'new' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty('priorConfidential');
    expect(result.structuredContent).not.toHaveProperty('priorHadUnrecognizedTypes');
    expect(result.structuredContent).not.toHaveProperty('priorTextEmpty');
    expect(result.structuredContent).not.toHaveProperty('priorTimedOut');
    if (expectedNotice === undefined) {
      expect(result.structuredContent).not.toHaveProperty('notice');
    } else {
      expect(result.structuredContent).toMatchObject({ notice: expectedNotice });
      expect(textOf(result)).toContain(expectedNotice);
      expect(expectedNotice).not.toMatch(/types this server doesn't read/i);
    }
  });

  it('clear also composes confidential and previousFormats notices and strips internal flags', async () => {
    mockGetService.mockReturnValueOnce({
      clear: vi.fn().mockResolvedValueOnce({
        byteSize: 0,
        cleared: true as const,
        previousFormats: ['text', 'files'],
        priorConfidential: true as const,
      }),
      write: vi.fn(),
    } as unknown as ReturnType<typeof getClipboardService>);

    const result = await runToolContract(clipboardWrite, { clear: true });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      byteSize: 0,
      cleared: true,
      previousFormats: ['text', 'files'],
      notice: `${CONFIDENTIAL_NOTICE} The replaced content included files, which previousContent did not capture and can only be recovered by copying again.`,
    });
    expect(textOf(result)).toContain('**Previous formats:** text, files');
  });

  it('format() renders previousFormats when present and omits it when absent', () => {
    const withFormats = clipboardWrite.format!({
      format: 'text',
      byteSize: 3,
      previousFormats: ['text', 'image'],
    })[0];
    expect(withFormats?.type === 'text' ? withFormats.text : '').toContain(
      '**Previous formats:** text, image',
    );

    const emptyFormats = clipboardWrite.format!({
      format: 'text',
      byteSize: 3,
      previousFormats: [],
    })[0];
    expect(emptyFormats?.type === 'text' ? emptyFormats.text : '').toContain(
      '**Previous formats:** (none)',
    );

    const withoutFormats = clipboardWrite.format!({ format: 'text', byteSize: 3 })[0];
    expect(withoutFormats?.type === 'text' ? withoutFormats.text : '').not.toContain(
      'Previous formats',
    );
  });
});

describe('clipboardWrite — blank optional format (#68)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resolves { content: "x", format: "" } to "text", accepts clear with blank format, and keeps format: null working', async () => {
    expect(clipboardWrite.input.parse({ content: 'x', format: '' })).toEqual({
      content: 'x',
      format: 'text',
      clear: false,
    });
    expect(clipboardWrite.input.parse({ clear: true, format: '' })).toMatchObject({
      clear: true,
      format: 'text',
    });
    expect(clipboardWrite.input.parse({ clear: true, content: '', format: '' })).toMatchObject({
      clear: true,
      format: 'text',
    });

    for (const rawInput of [
      { content: 'x', format: '' },
      { content: 'x', format: null },
    ] as const) {
      const writeMock = vi.fn().mockResolvedValueOnce({ format: 'text' as const, byteSize: 1 });
      mockGetService.mockReturnValueOnce({
        write: writeMock,
        clear: vi.fn(),
      } as unknown as ReturnType<typeof getClipboardService>);

      const res = await runToolContract(clipboardWrite, rawInput as Record<string, unknown>);
      expect(res.isError, JSON.stringify(rawInput)).toBeFalsy();
      expect(writeMock).toHaveBeenCalledWith('x', 'text', expect.anything());
    }

    for (const rawInput of [
      { clear: true, format: '' },
      { clear: true, content: '', format: '' },
    ] as const) {
      const clearMock = vi.fn().mockResolvedValueOnce({ byteSize: 0, cleared: true as const });
      mockGetService.mockReturnValueOnce({
        write: vi.fn(),
        clear: clearMock,
      } as unknown as ReturnType<typeof getClipboardService>);

      const res = await runToolContract(clipboardWrite, rawInput);
      expect(res.isError, JSON.stringify(rawInput)).toBeFalsy();
      expect(clearMock).toHaveBeenCalledTimes(1);
    }
  });

  it('still rejects { content: "", format: "" } with the clear: true message and rejects invalid formats', () => {
    expect(() => clipboardWrite.input.parse({ content: '', format: '' })).toThrow(/clear: true/);
    for (const invalid of ['   ', 'TEXT', 'markdown', 123]) {
      expect(() => clipboardWrite.input.parse({ content: 'x', format: invalid })).toThrow();
    }
  });

  it('preserves input.shape.format.description (without mentioning "") and advertised JSON Schema', () => {
    const desc = clipboardWrite.input.shape.format.description;
    expect(desc).toBeDefined();
    expect(desc).not.toContain('""');

    const advertised = z.toJSONSchema(clipboardWrite.input);
    const baseline = z.toJSONSchema(
      z.object({
        format: z
          .enum(['text', 'html'])
          .default('text')
          .describe(desc ?? ''),
      }),
    );
    expect((advertised.properties as Record<string, unknown>).format).toStrictEqual(
      (baseline.properties as Record<string, unknown>).format,
    );
  });
});
