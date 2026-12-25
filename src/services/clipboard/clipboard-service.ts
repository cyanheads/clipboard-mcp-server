/**
 * @fileoverview ClipboardService — platform-detecting facade over backend adapters.
 * @module services/clipboard/clipboard-service
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { trimToUtf8Boundaries } from './byte-window.js';
import { LINUX_CONFIDENTIAL_TYPE, linuxTypeToFormat } from './linux-selection.js';
import { LinuxWaylandBackend } from './linux-wayland-backend.js';
import { LinuxX11Backend } from './linux-x11-backend.js';
import { MACOS_CONCEALED_TYPE, MacosBackend, macosListTypeToFormat } from './macos-backend.js';
import { MAX_SCALE_SOURCE_BYTES, scalePngToMaxDimension } from './png-scale.js';
import type {
  ByteRange,
  ClearResult,
  ClipboardBackend,
  ClipboardFormat,
  ClipboardOutcomeError,
  ContentTooLargeError,
  InspectResult,
  PriorCaptureMetadata,
  RangedRawReadResult,
  RangedReadResult,
  RawReadResult,
  ReadResult,
  WriteResult,
} from './types.js';
import {
  abortReason,
  clipboardOutcome,
  contentTooLarge,
  FORMAT_PRIORITY,
  isClipboardOutcome,
  isContentTooLarge,
} from './types.js';
import {
  WIN_EXCLUDE_MONITOR_FORMAT,
  WindowsBackend,
  winFormatToSemantic,
} from './windows-backend.js';

export { type ContentTooLargeError, isContentTooLarge };

const execFileAsync = promisify(execFile);

/** Default total deadline for a single clipboard tool call, in milliseconds. */
export const CALL_TIMEOUT_MS = 20_000;

/**
 * Default budget reserved for pre-write capture (prior text) inside a write or
 * clear call, in milliseconds. Drawn from the same 20 s call deadline.
 */
export const PRE_WRITE_TIMEOUT_MS = 5_000;

/** Optional timing overrides for `ClipboardService` (defaults: 20 s call, 5 s pre-write). */
export interface ClipboardServiceOptions {
  /** Total deadline per tool call in milliseconds. Defaults to `CALL_TIMEOUT_MS`. */
  callTimeoutMs?: number;
  /** Pre-write capture budget in milliseconds. Defaults to `PRE_WRITE_TIMEOUT_MS`. */
  preWriteTimeoutMs?: number;
}

/** Combine one or more optional `AbortSignal`s into a single signal. */
function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const active = signals.filter((signal) => signal !== undefined);
  const [only] = active;
  if (active.length === 1 && only !== undefined) return only;
  return AbortSignal.any(active);
}

/**
 * X11 ICCCM control and metadata targets that describe selection protocol
 * capabilities rather than user content, excluded when checking whether a
 * selection held non-standard content.
 */
export const X11_CONTROL_TARGETS: ReadonlySet<string> = new Set([
  'TARGETS',
  'TIMESTAMP',
  'MULTIPLE',
  'SAVE_TARGETS',
  'DELETE',
  'INSERT_PROPERTY',
  'INSERT_SELECTION',
]);

const WIN_EXCLUDE_MONITOR_FORMAT_LOWER = WIN_EXCLUDE_MONITOR_FORMAT.toLowerCase();

/** Classify a metadata-only raw type listing into semantic formats and confidential/content flags. */
function classifyListedTypes(
  rawTypes: readonly string[],
  platform: string | undefined,
): {
  hadUnrecognizedTypes: boolean;
  listedConfidential: boolean;
  previousFormats: ClipboardFormat[];
} {
  const toFormat = (type: string): ClipboardFormat | null => {
    if (platform === 'macOS') return macosListTypeToFormat(type);
    if (platform === 'Windows') return winFormatToSemantic(type);
    if (platform === 'Linux X11' || platform === 'Linux Wayland') return linuxTypeToFormat(type);
    return macosListTypeToFormat(type) ?? winFormatToSemantic(type) ?? linuxTypeToFormat(type);
  };
  const ignoreControlTargets =
    platform === 'Linux X11' || platform === 'Linux Wayland' || platform === undefined;

  const seen = new Set<ClipboardFormat>();
  let hasContentType = false;
  for (const type of rawTypes) {
    const fmt = toFormat(type);
    if (fmt !== null) {
      seen.add(fmt);
      hasContentType = true;
    } else if (!ignoreControlTargets || !X11_CONTROL_TARGETS.has(type)) {
      hasContentType = true;
    }
  }
  const previousFormats = FORMAT_PRIORITY.filter((format) => seen.has(format));
  const hadUnrecognizedTypes = previousFormats.length === 0 && hasContentType;

  let listedConfidential = false;
  if (platform === 'macOS' || platform === undefined) {
    listedConfidential ||= rawTypes.includes(MACOS_CONCEALED_TYPE);
  }
  if (platform === 'Windows' || platform === undefined) {
    listedConfidential ||= rawTypes.some(
      (t) => t.toLowerCase() === WIN_EXCLUDE_MONITOR_FORMAT_LOWER,
    );
  }

  return { previousFormats, hadUnrecognizedTypes, listedConfidential };
}

/** Size limits in bytes. */
export const SIZE_LIMITS = {
  /** Max text/HTML/RTF/files content for reads. 512KB. */
  READ_TEXT: 512 * 1024,
  /** Max image content for reads. 5MB (raw bytes before base64 expansion). */
  READ_IMAGE: 5 * 1024 * 1024,
  /** Max content for writes. 1MB. */
  WRITE: 1 * 1024 * 1024,
} as const;

/** Check whether a CLI tool is available in PATH on POSIX platforms. */
async function toolAvailable(name: string): Promise<boolean> {
  try {
    await execFileAsync('which', [name]);
    return true;
  } catch {
    return false;
  }
}

/** Check whether a CLI tool is available in PATH on Windows. */
async function windowsToolAvailable(name: string): Promise<boolean> {
  try {
    await execFileAsync('where.exe', [name]);
    return true;
  } catch {
    return false;
  }
}

/** Detect the appropriate backend based on platform and environment. */
async function detectBackend(): Promise<ClipboardBackend> {
  const platform = process.platform;

  if (platform === 'darwin') {
    // osascript is built in on macOS — no detection needed.
    return new MacosBackend();
  }

  if (platform === 'linux') {
    const waylandDisplay = process.env.WAYLAND_DISPLAY;
    const xDisplay = process.env.DISPLAY;

    if (waylandDisplay) {
      // Wayland session: require both halves of wl-clipboard. Probing only the
      // read tool lets a session missing wl-copy start and fail on first write
      // with a bare ENOENT instead of this install guidance.
      const required = ['wl-paste', 'wl-copy'] as const;
      const availability = await Promise.all(required.map((tool) => toolAvailable(tool)));
      const missing = required.filter((_tool, index) => !availability[index]);
      if (missing.length > 0) {
        throw serviceUnavailable(
          `Wayland session detected but ${missing.join(' and ')} not found. Install with: apt install wl-clipboard`,
          {
            platform: 'linux',
            session: 'wayland',
            tool: 'wl-clipboard',
            missing,
            recovery: {
              hint: 'Install wl-clipboard: apt install wl-clipboard (Debian/Ubuntu) or pacman -S wl-clipboard (Arch).',
            },
          },
        );
      }
      return new LinuxWaylandBackend();
    }

    if (xDisplay) {
      // X11 session: require xclip
      const available = await toolAvailable('xclip');
      if (!available) {
        throw serviceUnavailable(
          'X11 session detected but xclip not found. Install with: apt install xclip',
          {
            platform: 'linux',
            session: 'x11',
            tool: 'xclip',
            recovery: {
              hint: 'Install xclip: apt install xclip (Debian/Ubuntu) or pacman -S xclip (Arch).',
            },
          },
        );
      }
      return new LinuxX11Backend();
    }

    throw serviceUnavailable(
      'Neither WAYLAND_DISPLAY nor DISPLAY is set — cannot determine clipboard session on Linux. Run within a desktop session.',
      {
        platform: 'linux',
        recovery: {
          hint: 'Start the server within a graphical desktop session where DISPLAY or WAYLAND_DISPLAY is set.',
        },
      },
    );
  }

  if (platform === 'win32') {
    // powershell.exe is built-in on Windows 10+
    const available =
      (await windowsToolAvailable('powershell.exe')) || (await windowsToolAvailable('powershell'));
    if (!available) {
      throw serviceUnavailable(
        'powershell.exe not found. Requires PowerShell 5.1+ (built-in on Windows 10+).',
        {
          platform: 'win32',
          recovery: {
            hint: 'Ensure PowerShell 5.1+ is available. It is built-in on Windows 10 and later.',
          },
        },
      );
    }
    return new WindowsBackend();
  }

  throw serviceUnavailable(
    `Unsupported platform: ${platform}. clipboard-mcp-server supports macOS, Linux (X11/Wayland), and Windows.`,
    {
      platform,
      recovery: { hint: 'This server supports macOS, Linux (X11/Wayland), and Windows only.' },
    },
  );
}

/**
 * Thin facade over the platform backend. Enforces size limits, per-call
 * deadlines, caller cancellation, and correlated logging via ctx.
 */
export class ClipboardService {
  private readonly backend: ClipboardBackend;
  private readonly callDeadlines = new WeakMap<Context, AbortSignal>();
  private readonly callTimeoutMs: number;
  private readonly preWriteTimeoutMs: number;

  constructor(backend: ClipboardBackend, options: ClipboardServiceOptions = {}) {
    this.backend = backend;
    this.callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
    this.preWriteTimeoutMs = options.preWriteTimeoutMs ?? PRE_WRITE_TIMEOUT_MS;
  }

  /**
   * Run a multi-step tool flow (such as `clipboard_read` `auto` mode) under one
   * shared call deadline so `inspect()` and every `read()` attempt draw from
   * the same 20 s budget.
   */
  async withCallDeadline<T>(ctx: Context, fn: () => Promise<T>): Promise<T> {
    if (this.callDeadlines.has(ctx)) return await fn();
    const deadline = AbortSignal.timeout(this.callTimeoutMs);
    this.callDeadlines.set(ctx, deadline);
    try {
      return await fn();
    } finally {
      this.callDeadlines.delete(ctx);
    }
  }

  /** Inspect clipboard types and byte sizes. */
  async inspect(ctx: Context): Promise<InspectResult> {
    ctx.log.debug('clipboard inspect');
    return await this.runUnderDeadline(
      ctx,
      'Clipboard inspection timed out while waiting for the clipboard owner.',
      (signal) => this.backend.inspect(signal),
    );
  }

  /**
   * Read clipboard content in the requested format.
   *
   * Without `range`, requests one byte more than the format's size limit —
   * bounding memory to `limit + 1` — and throws `content_too_large` when the
   * representation's true size (`totalByteSize`, always measured in full by
   * the backend) exceeds the limit, without ever holding the full oversized
   * payload. With `range`, the caller's `limit` is clamped to the format's
   * size limit and `content_too_large` is never thrown — the caller owns
   * paging through the representation via `nextOffset`. Every result carries
   * `representationId`, which stays equal across reads of an unchanged value.
   * File paths are text: they share its size limit and UTF-8 boundary trimming.
   *
   * `item` (0-based) reads that one clipboard item alone (see
   * `ClipboardBackend.read`); the result reports the clipboard's `itemCount`,
   * and an `itemScope` when a read with no `item` drew on several items.
   */
  async read(
    format: ClipboardFormat,
    ctx: Context,
    range?: ByteRange,
    item?: number,
    maxDimension?: number,
  ): Promise<RangedReadResult> {
    ctx.log.debug('clipboard read', { format, range, item, maxDimension });
    return await this.runUnderDeadline(
      ctx,
      `Reading ${format} from the clipboard timed out while waiting for the clipboard owner.`,
      (signal) => this.readWithSignal(format, range, item, signal, maxDimension),
    );
  }

  /**
   * Read the raw bytes of one exact platform type identifier, enforcing the
   * 512 KiB text limit, conditional UTF-8 boundary trimming (`utf-8` only;
   * `base64` slices remain untrimmed raw byte chunks), and a collision-free,
   * Markdown-safe `representationId`.
   */
  async readRaw(
    type: string,
    ctx: Context,
    range?: ByteRange,
    item?: number,
  ): Promise<RangedRawReadResult> {
    ctx.log.debug('clipboard readRaw', { type, range, item });
    return await this.runUnderDeadline(
      ctx,
      `Reading raw type "${type}" from the clipboard timed out while waiting for the clipboard owner.`,
      (signal) => this.readRawWithSignal(type, range, item, signal),
    );
  }

  /**
   * Write content to the clipboard.
   * Enforces write size limit before any subprocess, captures prior plain text
   * within the 5 s pre-write budget so an unintended overwrite stays
   * recoverable, and runs the write itself under the 20 s call deadline only
   * (never aborted mid-write by `ctx.signal`).
   */
  async write(content: string, format: 'text' | 'html', ctx: Context): Promise<WriteResult> {
    const bytes = Buffer.byteLength(content, 'utf8');
    ctx.log.debug('clipboard write', { format, bytes });
    if (bytes > SIZE_LIMITS.WRITE) {
      throw contentTooLarge({ bytes, limit: SIZE_LIMITS.WRITE });
    }
    if (ctx.signal?.aborted) throw abortReason(ctx.signal);

    const callDeadline = this.getOrCreateDeadline(ctx);
    const prior = await this.capturePrior(ctx, callDeadline);
    if (ctx.signal?.aborted) throw abortReason(ctx.signal);

    try {
      const result = await this.backend.write(content, format, callDeadline);
      return { ...result, ...prior };
    } catch (err) {
      if (ctx.signal?.aborted) throw abortReason(ctx.signal);
      if (callDeadline.aborted) {
        throw this.timeoutOutcome(
          'Writing to the clipboard timed out; the clipboard may be empty or partly written.',
          prior.previousContent,
          err,
        );
      }
      throw err;
    }
  }

  /**
   * Remove every representation from the clipboard, capturing the prior plain
   * text within the 5 s pre-write budget first so an unintended clear stays
   * recoverable.
   */
  async clear(ctx: Context): Promise<ClearResult> {
    ctx.log.debug('clipboard clear');
    if (ctx.signal?.aborted) throw abortReason(ctx.signal);

    const callDeadline = this.getOrCreateDeadline(ctx);
    const prior = await this.capturePrior(ctx, callDeadline);
    if (ctx.signal?.aborted) throw abortReason(ctx.signal);

    try {
      await this.backend.clear(callDeadline);
      return { byteSize: 0, cleared: true, ...prior };
    } catch (err) {
      if (ctx.signal?.aborted) throw abortReason(ctx.signal);
      if (callDeadline.aborted) {
        throw this.timeoutOutcome(
          'Clearing the clipboard timed out; the clipboard may be empty or partly written.',
          prior.previousContent,
          err,
        );
      }
      throw err;
    }
  }

  /**
   * Run a read-side operation under `ctx.signal` combined with the per-call
   * deadline, classifying deadline expiry as `clipboard_timeout` while letting
   * caller cancellation win and propagate untouched.
   */
  private async runUnderDeadline<T>(
    ctx: Context,
    timeoutMessage: string,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (ctx.signal?.aborted) throw abortReason(ctx.signal);
    const callDeadline = this.getOrCreateDeadline(ctx);
    if (callDeadline.aborted) throw this.timeoutOutcome(timeoutMessage);
    const signal = combineSignals(ctx.signal, callDeadline);
    try {
      return await fn(signal);
    } catch (err) {
      if (ctx.signal?.aborted) throw abortReason(ctx.signal);
      if (callDeadline.aborted) throw this.timeoutOutcome(timeoutMessage, undefined, err);
      throw err;
    }
  }

  /** Shared per-call deadline when inside `withCallDeadline`, else a fresh one. */
  private getOrCreateDeadline(ctx: Context): AbortSignal {
    return this.callDeadlines.get(ctx) ?? AbortSignal.timeout(this.callTimeoutMs);
  }

  /** Build a `clipboard_timeout` outcome carrying this backend's platform name. */
  private timeoutOutcome(
    message: string,
    previousContent?: string,
    cause?: unknown,
  ): ClipboardOutcomeError {
    return clipboardOutcome(
      this.backend.platform ?? process.platform,
      message,
      {
        category: 'clipboard_timeout',
        ...(previousContent !== undefined && { previousContent }),
      },
      cause,
    );
  }

  /** Execute one ranged or unranged read against the backend under `signal`. */
  private async readWithSignal(
    format: ClipboardFormat,
    range: ByteRange | undefined,
    item: number | undefined,
    signal: AbortSignal,
    maxDimension?: number,
  ): Promise<RangedReadResult> {
    if (format === 'image' && maxDimension !== undefined) {
      return await this.readScaledImageWithSignal(range, item, maxDimension, signal);
    }

    const limit = format === 'image' ? SIZE_LIMITS.READ_IMAGE : SIZE_LIMITS.READ_TEXT;
    const effectiveRange: ByteRange = range
      ? { offset: range.offset, limit: Math.min(range.limit, limit) }
      : { offset: 0, limit: limit + 1 };

    const result: ReadResult = await this.backend.read(format, effectiveRange, item, signal);

    if (!range && result.totalByteSize > limit) {
      throw contentTooLarge({ bytes: result.totalByteSize, limit, format });
    }

    const isFinalSlice = effectiveRange.offset + result.content.byteLength >= result.totalByteSize;
    const trimmed =
      format === 'image'
        ? { content: result.content, consumed: result.content.byteLength }
        : trimToUtf8Boundaries(result.content, isFinalSlice);

    const nextOffset = effectiveRange.offset + trimmed.consumed;
    const complete = nextOffset >= result.totalByteSize;

    return {
      format: result.format,
      content: trimmed.content,
      ...(result.width !== undefined && { width: result.width }),
      ...(result.height !== undefined && { height: result.height }),
      byteSize: trimmed.content.byteLength,
      totalByteSize: result.totalByteSize,
      complete,
      ...(complete ? {} : { nextOffset }),
      // The format and the item are part of the token: the same bytes read as
      // another format, from another item, or from the whole clipboard are
      // another value, so a continuation that changes either one conflicts.
      representationId:
        item === undefined
          ? `${result.format}:${result.revision}`
          : `${result.format}#${item}:${result.revision}`,
      itemCount: result.itemCount,
      ...(result.itemScope !== undefined && { itemScope: result.itemScope }),
      ...(result.omittedPaths !== undefined && { omittedPaths: result.omittedPaths }),
      ...(result.confidential && { confidential: true as const }),
    };
  }

  /**
   * Fetch up to `MAX_SCALE_SOURCE_BYTES` of the clipboard PNG, downscale to
   * `maxDimension` when needed, then enforce the 5 MiB cap and optional
   * `range` slicing on the resulting PNG.
   */
  private async readScaledImageWithSignal(
    range: ByteRange | undefined,
    item: number | undefined,
    maxDimension: number,
    signal: AbortSignal,
  ): Promise<RangedReadResult> {
    const result: ReadResult = await this.backend.read(
      'image',
      { offset: 0, limit: MAX_SCALE_SOURCE_BYTES + 1 },
      item,
      signal,
    );

    if (result.totalByteSize > MAX_SCALE_SOURCE_BYTES) {
      throw contentTooLarge({
        bytes: result.totalByteSize,
        limit: MAX_SCALE_SOURCE_BYTES,
        format: 'image',
        scaleCap: 'source_bytes',
      });
    }

    const scaled = scalePngToMaxDimension(
      result.content,
      maxDimension,
      this.backend.platform ?? process.platform,
    );
    const scaledTotal = scaled.bytes.byteLength;

    if (!range && scaledTotal > SIZE_LIMITS.READ_IMAGE) {
      throw contentTooLarge({
        bytes: scaledTotal,
        limit: SIZE_LIMITS.READ_IMAGE,
        format: 'image',
        scaleCap: scaled.scaledFrom !== undefined ? 'scaled_bytes' : 'unscaled_bytes',
      });
    }

    const start = range ? Math.min(range.offset, scaledTotal) : 0;
    const end = range
      ? Math.min(start + Math.min(range.limit, SIZE_LIMITS.READ_IMAGE), scaledTotal)
      : scaledTotal;
    const content = scaled.bytes.subarray(start, end);
    const nextOffset = start + content.byteLength;
    const complete = nextOffset >= scaledTotal;

    return {
      format: 'image',
      content,
      ...(scaled.width !== undefined && { width: scaled.width }),
      ...(scaled.height !== undefined && { height: scaled.height }),
      ...(scaled.scaledFrom !== undefined && { scaledFrom: scaled.scaledFrom }),
      byteSize: content.byteLength,
      totalByteSize: scaledTotal,
      complete,
      ...(complete ? {} : { nextOffset }),
      representationId:
        item === undefined
          ? `image@${maxDimension}:${result.revision}`
          : `image#${item}@${maxDimension}:${result.revision}`,
      itemCount: result.itemCount,
      ...(result.itemScope !== undefined && { itemScope: result.itemScope }),
      ...(result.confidential && { confidential: true as const }),
    };
  }

  /** Execute one ranged or unranged raw-type read against the backend under `signal`. */
  private async readRawWithSignal(
    type: string,
    range: ByteRange | undefined,
    item: number | undefined,
    signal: AbortSignal,
  ): Promise<RangedRawReadResult> {
    const limit = SIZE_LIMITS.READ_TEXT;
    const effectiveRange: ByteRange = range
      ? { offset: range.offset, limit: Math.min(range.limit, limit) }
      : { offset: 0, limit: limit + 1 };

    const result: RawReadResult = await this.backend.readRaw(type, effectiveRange, item, signal);

    if (!range && result.totalByteSize > limit) {
      throw contentTooLarge({ bytes: result.totalByteSize, limit, format: 'raw' });
    }

    const isFinalSlice = effectiveRange.offset + result.content.byteLength >= result.totalByteSize;
    const trimmed =
      result.encoding === 'utf-8'
        ? trimToUtf8Boundaries(result.content, isFinalSlice)
        : { content: result.content, consumed: result.content.byteLength };

    const nextOffset = effectiveRange.offset + trimmed.consumed;
    const complete = nextOffset >= result.totalByteSize;
    const encodedType = Buffer.from(type, 'utf8').toString('base64url');

    return {
      format: 'raw',
      type: result.type,
      encoding: result.encoding,
      content: trimmed.content,
      byteSize: trimmed.content.byteLength,
      totalByteSize: result.totalByteSize,
      complete,
      ...(complete ? {} : { nextOffset }),
      representationId:
        item === undefined
          ? `raw:${encodedType}:${result.revision}`
          : `raw#${item}:${encodedType}:${result.revision}`,
      itemCount: result.itemCount,
      ...(result.itemScope !== undefined && { itemScope: result.itemScope }),
      ...(result.confidential && { confidential: true as const }),
    };
  }

  /**
   * Best-effort pre-write capture of the clipboard's current formats and
   * non-confidential plain text under one shared 5 s sub-deadline.
   *
   * Lists raw types first (`listTypes`) to derive `previousFormats` without
   * reading payloads, skips `priorText` when no text is listed or the listing
   * already proves confidentiality (macOS `ConcealedType`, Windows
   * `ExcludeClipboardContentFromMonitorProcessing`), and enforces Linux's
   * double-listing confidential check when `readConfidentialHint` is present.
   * Caller cancellation (`ctx.signal`) and call-deadline expiry
   * (`callDeadline`) always rethrow to stop the mutation; expiry of only the
   * 5 s pre-write budget lets the mutation proceed without `previousContent`
   * and flags `priorTimedOut: true`.
   */
  private async capturePrior(
    ctx: Context,
    callDeadline: AbortSignal,
  ): Promise<PriorCaptureMetadata> {
    if (ctx.signal?.aborted) throw abortReason(ctx.signal);
    const preWriteDeadline = AbortSignal.timeout(this.preWriteTimeoutMs);
    const signal = combineSignals(ctx.signal, callDeadline, preWriteDeadline);
    const priorTimeoutMessage =
      'Reading prior clipboard contents timed out while waiting for the clipboard owner.';

    const assertNotCancelledOrExpired = (cause?: unknown): void => {
      if (ctx.signal?.aborted) throw abortReason(ctx.signal);
      if (callDeadline.aborted) throw this.timeoutOutcome(priorTimeoutMessage, undefined, cause);
    };

    const handleAbort = (err: unknown): 'pre_write_timeout' | 'other' => {
      assertNotCancelledOrExpired(err);
      if (preWriteDeadline.aborted) return 'pre_write_timeout';
      if (
        (isClipboardOutcome(err) && err.category === 'clipboard_timeout') ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        throw err;
      }
      return 'other';
    };

    let base: PriorCaptureMetadata = {};
    const confidentialResult = (): PriorCaptureMetadata => ({
      ...(base.previousFormats !== undefined && { previousFormats: base.previousFormats }),
      priorConfidential: true,
    });
    let hintListed1 = false;

    try {
      const rawTypes = await this.backend.listTypes(signal);
      assertNotCancelledOrExpired();

      const { previousFormats, hadUnrecognizedTypes, listedConfidential } = classifyListedTypes(
        rawTypes,
        this.backend.platform,
      );
      base = {
        previousFormats,
        ...(hadUnrecognizedTypes && { priorHadUnrecognizedTypes: true as const }),
      };
      hintListed1 = rawTypes.includes(LINUX_CONFIDENTIAL_TYPE);

      if (!previousFormats.includes('text')) return base;
      if (listedConfidential) return confidentialResult();
      if (preWriteDeadline.aborted) {
        ctx.log.debug('clipboard mutation: pre-write capture timed out after listing types');
        return { ...base, priorTimedOut: true };
      }

      if (hintListed1 && this.backend.readConfidentialHint) {
        try {
          if (await this.backend.readConfidentialHint(signal)) return confidentialResult();
        } catch (err) {
          if (handleAbort(err) === 'pre_write_timeout') {
            ctx.log.debug('clipboard mutation: pre-write confidential hint timed out');
            return { previousFormats, priorTimedOut: true };
          }
          // Fail closed when the hint was listed and reading it failed.
          return confidentialResult();
        }
      }
    } catch (err) {
      if (handleAbort(err) === 'pre_write_timeout') {
        ctx.log.debug('clipboard mutation: pre-write type listing timed out');
        return { priorTimedOut: true };
      }
      ctx.log.debug('clipboard mutation: pre-write type listing unavailable', {
        reason: err instanceof Error ? err.message : String(err),
      });
    }

    assertNotCancelledOrExpired();
    if (preWriteDeadline.aborted) {
      ctx.log.debug('clipboard mutation: pre-write capture timed out');
      return { ...base, priorTimedOut: true };
    }

    try {
      const prior = await this.readWithSignal('text', undefined, undefined, signal);
      if (prior.confidential) return confidentialResult();
      if (prior.content.byteLength === 0) return { ...base, priorTextEmpty: true };

      if (this.backend.readConfidentialHint) {
        assertNotCancelledOrExpired();
        if (preWriteDeadline.aborted) {
          ctx.log.debug('clipboard mutation: pre-write post-read listing timed out');
          return { ...base, priorTimedOut: true };
        }
        let rawTypes2: string[];
        try {
          rawTypes2 = await this.backend.listTypes(signal);
        } catch (err) {
          if (handleAbort(err) === 'pre_write_timeout') {
            ctx.log.debug('clipboard mutation: pre-write post-read listing timed out');
            return { ...base, priorTimedOut: true };
          }
          // Post-read listing failed: omit previousContent without making a confidential claim.
          ctx.log.debug('clipboard mutation: post-read listing failed; omitting previousContent');
          return base;
        }
        if (rawTypes2.includes(LINUX_CONFIDENTIAL_TYPE)) {
          if (!hintListed1) return confidentialResult();
          try {
            if (await this.backend.readConfidentialHint(signal)) return confidentialResult();
          } catch (err) {
            if (handleAbort(err) === 'pre_write_timeout') {
              ctx.log.debug('clipboard mutation: pre-write post-read hint recheck timed out');
              return { ...base, priorTimedOut: true };
            }
            return confidentialResult();
          }
        }
      }

      return { ...base, previousContent: prior.content.toString('utf8') };
    } catch (err) {
      if (handleAbort(err) === 'pre_write_timeout') {
        ctx.log.debug('clipboard mutation: pre-write capture timed out');
        return { ...base, priorTimedOut: true };
      }
      ctx.log.debug('clipboard mutation: no recoverable prior contents', {
        reason: err instanceof Error ? err.message : String(err),
      });
    }
    return base;
  }
}

// --- Init/accessor pattern ---

let _service: ClipboardService | undefined;

export async function initClipboardService(
  _config: AppConfig,
  _storage: StorageService,
): Promise<void> {
  const backend = await detectBackend();
  _service = new ClipboardService(backend);
}

export function getClipboardService(): ClipboardService {
  if (!_service) {
    throw new Error('ClipboardService not initialized — call initClipboardService() in setup()');
  }
  return _service;
}
