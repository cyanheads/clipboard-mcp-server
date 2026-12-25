/**
 * @fileoverview clipboard_write tool — write content to the clipboard.
 * @module mcp-server/tools/definitions/clipboard-write.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';
import { markdown } from '@cyanheads/mcp-ts-core/utils';
import { getClipboardService, isContentTooLarge } from '@/services/clipboard/clipboard-service.js';
import { type ClipboardFormat, isClipboardOutcome } from '@/services/clipboard/types.js';

/** Treat an empty string from a form-based client as unset so the field default applies. */
const blankAsUnset = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema);

/** Whether the caller supplied content worth writing. */
function hasContent<T extends { content?: string | undefined }>(
  input: T,
): input is T & { content: string } {
  return input.content !== undefined && input.content !== '';
}

/**
 * Compose the agent-facing notice for a write or clear into a single string
 * across confidential omission, pre-write timeout, and uncaptured formats or
 * non-standard clipboard types. Undefined when no notice applies.
 */
function writeNotice(info: {
  previousContent?: string | undefined;
  previousFormats?: readonly ClipboardFormat[] | undefined;
  priorConfidential?: true | undefined;
  priorHadUnrecognizedTypes?: true | undefined;
  priorTextEmpty?: true | undefined;
  priorTimedOut?: true | undefined;
}): string | undefined {
  const notes: string[] = [];
  if (info.priorConfidential) {
    notes.push('The replaced text was marked confidential by its source and is not returned.');
  }
  if (info.priorTimedOut) {
    notes.push('The previous contents could not be read before the deadline and were replaced.');
  }
  if (info.previousFormats !== undefined) {
    if (info.previousFormats.length > 0) {
      const uncaptured = info.previousFormats.filter((fmt) => {
        if (fmt !== 'text') return true;
        return (
          info.previousContent === undefined &&
          !info.priorConfidential &&
          !info.priorTextEmpty &&
          !info.priorTimedOut
        );
      });
      if (uncaptured.length > 0) {
        notes.push(
          `The replaced content included ${uncaptured.join(', ')}, which previousContent did not capture and can only be recovered by copying again.`,
        );
      }
    } else if (info.priorHadUnrecognizedTypes && !info.priorTimedOut) {
      notes.push(
        'The replaced content was in non-standard clipboard types not captured in previousContent and can only be recovered by copying again.',
      );
    }
  }
  return notes.length > 0 ? notes.join(' ') : undefined;
}

export const clipboardWrite = tool('clipboard_write', {
  title: 'Write Clipboard',
  description: `Write content to the clipboard, replacing the current contents, or clear the clipboard outright. "text" writes plain text. "html" writes HTML; on macOS and Windows it also publishes an auto-generated, tag-stripped plain-text fallback that keeps line breaks and separates table cells with tabs, but drops list markers and numbering. On Linux the HTML itself is the only payload, with no stripped fallback: Wayland offers it as text/html and under the plain-text types, and X11 advertises only text/html but answers a request for a plain-text type such as UTF8_STRING with the same markup, so a plain-text paste can receive raw HTML. Pass clear: true with no content to remove every representation, leaving clipboard_inspect reporting an empty clipboard; supply exactly one of content or clear: true.`,
  annotations: { destructiveHint: true, openWorldHint: false },
  input: z
    .object({
      content: z
        .string()
        .optional()
        .describe(
          'Content to write to the clipboard. Required unless clear: true, which takes no content.',
        ),
      format: blankAsUnset(z.enum(['text', 'html']).default('text')).describe(
        `Format of the content. "text" writes plain text. "html" writes HTML; on macOS and Windows it also publishes an auto-generated, tag-stripped plain-text fallback that keeps line breaks and separates table cells with tabs, but drops list markers and numbering. On macOS, non-ASCII HTML without a leading UTF-8 BOM or opening UTF-8 <meta> tag is prefixed with <meta charset="utf-8">, so an html read-back can carry that prefix. On Linux there is no stripped fallback: Wayland also offers the markup under the plain-text types, and X11 hands the same markup to a plain-text request. Ignored when clear is true.`,
      ),
      clear: z
        .boolean()
        .default(false)
        .describe(
          'Set true to clear the clipboard instead of writing: every representation is removed and clipboard_inspect then reports an empty clipboard. Cannot be combined with content.',
        ),
    })
    .refine((input) => hasContent(input) || input.clear, {
      message:
        'Provide content to write, or pass clear: true to empty the clipboard. An empty content string writes nothing and is rejected.',
      path: ['content'],
    })
    .refine((input) => !(hasContent(input) && input.clear), {
      message: 'Pass either content or clear: true, not both — clear writes no content.',
      path: ['clear'],
    }),
  output: z.object({
    format: z
      .enum(['text', 'html'])
      .optional()
      .describe('Format written. Absent when this call cleared the clipboard.'),
    byteSize: z
      .number()
      .int()
      .describe('Byte size of the written content. Zero when the clipboard was cleared.'),
    cleared: z
      .boolean()
      .optional()
      .describe('True when this call cleared the clipboard instead of writing content.'),
    previousContent: z
      .string()
      .optional()
      .describe(
        'Plain-text content that was on the clipboard before this write or clear, if any and within size limits. Write it back with clipboard_write to undo an unintended overwrite. Absent if the clipboard was empty, held no text representation, the prior content was marked confidential by its source, exceeded the read size limit, or reading it timed out.',
      ),
    previousFormats: z
      .array(z.enum(['text', 'html', 'rtf', 'image', 'files']))
      .optional()
      .describe(
        'Semantic formats present on the clipboard immediately before this write or clear, in priority order (text, rtf, html, image, files). Empty when no recognized format was present; absent if the prior formats could not be listed before writing.',
      ),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Present when prior text was marked confidential and omitted, when prior contents could not be read before the pre-write deadline, or when the write or clear replaced formats or non-standard clipboard types not captured in previousContent.',
      ),
  },
  errors: [
    {
      reason: 'content_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Write content exceeds the 1MB size limit.',
      recovery:
        'Content is too large to write to the clipboard. Truncate or summarize before writing.',
    },
    {
      reason: 'clipboard_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The platform clipboard helper is missing from PATH, or it cannot reach the desktop session (no display or compositor).',
      recovery:
        'Install the clipboard helper (Linux X11: apt install xclip, plus xsel for clear; Wayland: apt install wl-clipboard; Windows: PowerShell 5.1+), or run the server inside the desktop session so DISPLAY or WAYLAND_DISPLAY names a live display, then retry.',
    },
    {
      reason: 'clipboard_timeout',
      code: JsonRpcErrorCode.Timeout,
      retryable: true,
      when: 'Writing to or clearing the clipboard did not complete before the 20-second deadline.',
      recovery:
        'The clipboard did not respond in time and may be empty or partly written. Copy the content again from the source application, or replace the clipboard with clipboard_write, then retry.',
    },
  ],

  async handler(input, ctx) {
    const svc = getClipboardService();

    try {
      if (input.clear) {
        ctx.log.info('clipboard_write', { clear: true });
        const {
          priorConfidential,
          priorHadUnrecognizedTypes,
          priorTextEmpty,
          priorTimedOut,
          ...output
        } = await svc.clear(ctx);
        const notice = writeNotice({
          previousContent: output.previousContent,
          previousFormats: output.previousFormats,
          priorConfidential,
          priorHadUnrecognizedTypes,
          priorTextEmpty,
          priorTimedOut,
        });
        if (notice !== undefined) ctx.enrich.notice(notice);
        return output;
      }
      // The input schema rejects this pair; a caller invoking the handler
      // directly still must not reach the backend with nothing to write.
      if (!hasContent(input)) {
        throw validationError(
          'clipboard_write needs content to write, or clear: true to empty the clipboard.',
        );
      }
      ctx.log.info('clipboard_write', {
        format: input.format,
        bytes: Buffer.byteLength(input.content, 'utf8'),
      });
      const {
        priorConfidential,
        priorHadUnrecognizedTypes,
        priorTextEmpty,
        priorTimedOut,
        ...output
      } = await svc.write(input.content, input.format, ctx);
      const notice = writeNotice({
        previousContent: output.previousContent,
        previousFormats: output.previousFormats,
        priorConfidential,
        priorHadUnrecognizedTypes,
        priorTextEmpty,
        priorTimedOut,
      });
      if (notice !== undefined) ctx.enrich.notice(notice);
      return output;
    } catch (err) {
      if (isContentTooLarge(err)) {
        throw ctx.fail(
          'content_too_large',
          `Content is ${err.bytes} bytes, limit is ${err.limit} bytes.`,
          {
            bytes: err.bytes,
            limit: err.limit,
            ...ctx.recoveryFor('content_too_large'),
          },
        );
      }
      if (isClipboardOutcome(err)) {
        if (err.category === 'clipboard_unavailable') {
          throw ctx.fail('clipboard_unavailable', err.message, {
            platform: err.platform,
            recovery: { hint: err.recoveryHint },
          });
        }
        if (err.category === 'clipboard_timeout') {
          throw ctx.fail('clipboard_timeout', err.message, {
            platform: err.platform,
            ...(err.previousContent !== undefined && { previousContent: err.previousContent }),
            ...ctx.recoveryFor('clipboard_timeout'),
          });
        }
      }
      throw err;
    }
  },

  format: (result) => {
    const lines: string[] = [];
    if (result.cleared === true) {
      lines.push('**Cleared:** true — every clipboard representation was removed.');
    }
    lines.push(`**Format written:** ${result.format ?? 'none'}`);
    lines.push(`**Byte size:** ${result.byteSize.toLocaleString()} bytes`);
    if (result.previousFormats !== undefined) {
      lines.push(
        `**Previous formats:** ${result.previousFormats.length > 0 ? result.previousFormats.join(', ') : '(none)'}`,
      );
    }
    if (result.previousContent !== undefined) {
      lines.push('');
      lines.push('**Previous content:**');
      // Fence the payload: prior clipboard bytes this tool did not author must
      // not be able to control how content[] renders.
      lines.push(markdown().codeBlock(result.previousContent).build());
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
