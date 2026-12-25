/**
 * @fileoverview Domain types and shared utilities for the clipboard service.
 * @module services/clipboard/types
 */

import type { ChildProcess } from 'node:child_process';
import { serializationError } from '@cyanheads/mcp-ts-core/errors';

/**
 * A semantic clipboard format identifier. `files` is the absolute local paths
 * of copied files, one per line — the paths only; the server never opens them.
 */
export type ClipboardFormat = 'text' | 'html' | 'rtf' | 'image' | 'files';

/**
 * How a read with no `item` drew on a clipboard holding more than one item
 * (macOS only — Linux and Windows hold one): `first` — the first item carrying
 * the format; `joined` — every item's representation joined by the platform
 * (AppKit joins text and RTF items); `all` — every item's value (`files`);
 * `pasteboard` — pasteboard-level data for a raw type read.
 */
export type ItemScope = 'first' | 'joined' | 'all' | 'pasteboard';

/** How a raw-type read's `content` is encoded: UTF-8 text or base64 bytes. */
export type RawEncoding = 'utf-8' | 'base64';

/** Sentinel thrown when clipboard content exceeds a size or image-scaling cap. */
export interface ContentTooLargeError {
  _contentTooLarge: true;
  bytes: number;
  format?: string;
  limit: number;
  /** Maximum pixel count allowed when scaling an image. */
  pixelLimit?: number;
  /** Source image pixel count when scaling failed the pixel cap. */
  pixels?: number;
  /** Distinguishes scaling-path caps from standard read/write limits. */
  scaleCap?: 'source_bytes' | 'source_pixels' | 'scaled_bytes' | 'unscaled_bytes';
}

/** Type guard for ContentTooLargeError sentinels thrown by the service. */
export function isContentTooLarge(err: unknown): err is ContentTooLargeError {
  return (
    typeof err === 'object' &&
    err !== null &&
    '_contentTooLarge' in err &&
    (err as { _contentTooLarge: unknown })._contentTooLarge === true
  );
}

/** Build a `ContentTooLargeError` sentinel. */
export function contentTooLarge(
  details: Omit<ContentTooLargeError, '_contentTooLarge'>,
): Error & ContentTooLargeError {
  return Object.assign(new Error('content_too_large'), {
    _contentTooLarge: true as const,
    ...details,
  });
}

/** Item metadata every backend read reports beside its bytes. */
export interface ReadItems {
  /** Number of items on the clipboard (`pasteboardItems.count` on macOS; 1 or 0 elsewhere). */
  itemCount: number;
  /** Present only for a read with no `item` on a clipboard holding more than one item. */
  itemScope?: ItemScope;
}

/**
 * Metadata about a single pasteboard type, in one of three shapes:
 * `{ type, bytes }` — measured, where `0` means present and empty;
 * `{ type }` — listed but not sized by this backend (an unrecognized Linux
 * target, a Windows object that is not a string, byte array, stream, or file
 * drop list);
 * `{ type, measurementFailed: true }` — listed, but its data was nil, null, or
 * failed to read, or (Windows) a file drop list held no listable path. Only a
 * measured or unsized entry makes its format available.
 */
export interface RawTypeEntry {
  /** Measured byte size of this representation. Never a stand-in for an unknown size. */
  bytes?: number;
  /** True when the platform listed this type but its data was nil, null, or unreadable. */
  measurementFailed?: true;
  /** Platform-native type identifier (UTI, MIME type, or Windows format name). */
  type: string;
}

/**
 * Sentinel thrown by a backend whose native clipboard helper returned output
 * this server cannot read. Distinct from an empty clipboard, which is a
 * successful inspection with no types.
 */
export interface InspectUnreadableError {
  _inspectUnreadable: true;
  /** Platform whose helper produced the output. */
  platform: string;
}

/** Longest slice of unreadable helper output carried in the error message. */
const UNREADABLE_PREVIEW_LIMIT = 120;

/** Build the sentinel for helper output that could not be read. */
export function inspectUnreadable(platform: string, raw: string): Error & InspectUnreadableError {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  const preview =
    collapsed.length > UNREADABLE_PREVIEW_LIMIT
      ? `${collapsed.slice(0, UNREADABLE_PREVIEW_LIMIT)}…`
      : collapsed;
  return Object.assign(
    new Error(
      `${platform} clipboard inspection returned unreadable output: ${preview || '(no output)'}`,
    ),
    { _inspectUnreadable: true as const, platform },
  );
}

/** Type guard for the unreadable-inspection sentinel. */
export function isInspectUnreadable(err: unknown): err is Error & InspectUnreadableError {
  return (
    typeof err === 'object' &&
    err !== null &&
    '_inspectUnreadable' in err &&
    (err as { _inspectUnreadable: unknown })._inspectUnreadable === true
  );
}

/**
 * What a native clipboard helper's outcome means, as classified by the
 * backend that ran it. Tools branch on this, never on helper message text.
 *
 * - `empty` — nothing is on the clipboard (no selection owner, nothing copied).
 * - `format_unavailable` — the clipboard holds content, but not the requested representation.
 * - `representation_changed` — the clipboard changed while one read was in progress.
 * - `clipboard_unavailable` — the helper is missing, or it cannot reach the desktop session.
 * - `clipboard_timeout` — the clipboard owner or helper did not respond before the call deadline.
 */
export type ClipboardOutcomeCategory =
  | 'empty'
  | 'format_unavailable'
  | 'representation_changed'
  | 'clipboard_unavailable'
  | 'clipboard_timeout';

/** Category-specific fields: an unavailable clipboard always says how to recover. */
export type ClipboardOutcomeDetails =
  | { category: Exclude<ClipboardOutcomeCategory, 'clipboard_unavailable' | 'clipboard_timeout'> }
  | {
      category: 'clipboard_unavailable';
      /** Next step for the caller — the install command or the session variable to fix. */
      recoveryHint: string;
    }
  | {
      category: 'clipboard_timeout';
      /**
       * Plain text captured before a write or clear that timed out in flight,
       * when safe to surface for recovery. Absent on read/inspect timeouts or
       * when no recoverable prior text was captured.
       */
      previousContent?: string;
    };

/**
 * Sentinel thrown by a backend for a classified helper outcome. Helper
 * failures a backend does not recognize stay ordinary errors.
 */
export type ClipboardOutcomeError = Error & {
  _clipboardOutcome: true;
  /** Platform whose helper produced the outcome. */
  platform: string;
} & ClipboardOutcomeDetails;

/** Build a classified-outcome sentinel. */
export function clipboardOutcome(
  platform: string,
  message: string,
  details: ClipboardOutcomeDetails,
  cause?: unknown,
): ClipboardOutcomeError {
  const error = cause === undefined ? new Error(message) : new Error(message, { cause });
  return Object.assign(error, { _clipboardOutcome: true as const, platform }, details);
}

/** Type guard for the classified-outcome sentinel. */
export function isClipboardOutcome(err: unknown): err is ClipboardOutcomeError {
  return (
    typeof err === 'object' &&
    err !== null &&
    '_clipboardOutcome' in err &&
    (err as { _clipboardOutcome: unknown })._clipboardOutcome === true
  );
}

/**
 * Parse the JSON type listing a native inspection helper printed into
 * `RawTypeEntry` values. Anything that is not a list of entries in one of the
 * three `RawTypeEntry` shapes throws the unreadable sentinel — collapsing it to
 * an empty list would be indistinguishable from a genuinely empty clipboard.
 * Callers handle their platform's own way of spelling "nothing here" before
 * calling.
 */
export function parseNativeTypeEntries(raw: string, platform: string): RawTypeEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw inspectUnreadable(platform, raw);
  }
  if (parsed === null) return [];

  const items = Array.isArray(parsed) ? parsed : [parsed];
  return items.map((item) => {
    if (typeof item !== 'object' || item === null) throw inspectUnreadable(platform, raw);
    const { bytes, measurementFailed, type } = item as {
      bytes?: unknown;
      measurementFailed?: unknown;
      type?: unknown;
    };
    if (typeof type !== 'string') throw inspectUnreadable(platform, raw);
    if (measurementFailed !== undefined) {
      if (measurementFailed !== true || bytes !== undefined) throw inspectUnreadable(platform, raw);
      return { type, measurementFailed };
    }
    if (bytes === undefined) return { type };
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
      throw inspectUnreadable(platform, raw);
    }
    return { type, bytes };
  });
}

/** The window a ranged read helper returned for a present representation. */
export interface RangedReadWindow {
  /** True when the source application marked the clipboard content confidential. */
  confidential?: true;
  /** Base64 of the requested `[offset, offset + limit)` byte window. */
  contentBase64: string;
  /** Raw-type encoding (`'utf-8' | 'base64'`), present on raw-type reads only. */
  encoding?: RawEncoding;
  /** Image height in pixels (image reads only). */
  height?: number;
  /** Number of items on the clipboard, when the helper reports it (macOS). */
  itemCount?: number;
  /** Paths a `files` read left out (see `ReadResult.omittedPaths`). */
  omittedPaths?: number;
  /** Identity of the value the window was cut from (see `ReadResult.revision`). */
  revision: string;
  /** Byte size of the full representation. */
  total: number;
  /** Image width in pixels (image reads only). */
  width?: number;
}

/** A count a helper reports: a non-negative integer. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** The outcome for a clipboard that changed while one read was in progress. */
export function representationChanged(platform: string, formatName: string): ClipboardOutcomeError {
  return clipboardOutcome(
    platform,
    `The clipboard changed while its ${formatName} was being read.`,
    { category: 'representation_changed' },
  );
}

/**
 * Parse the `{ present, total, contentBase64, revision, width?, height?,
 * itemCount?, omittedPaths? }` envelope a macOS or Windows ranged read helper prints. `present: false` is
 * the helper reporting the representation absent (`format_unavailable`);
 * `changed: true` is the helper seeing the clipboard change mid-read
 * (`representation_changed`). Anything else that is not a well-formed envelope
 * is a SerializationError: the helper's output was unreadable, which is neither
 * the caller's input being wrong nor the format being absent. The response can
 * carry clipboard bytes, so it never rides the error.
 */
export function parseRangedReadEnvelope(
  raw: string,
  platform: string,
  formatName: string,
): RangedReadWindow {
  const unreadable = () =>
    serializationError(
      `${platform} clipboard helper returned an unreadable response while reading ${formatName}.`,
      { platform, format: formatName, responseBytes: raw.length },
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw unreadable();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw unreadable();
  const envelope = parsed as {
    changed?: unknown;
    confidential?: unknown;
    contentBase64?: unknown;
    encoding?: unknown;
    height?: unknown;
    itemCount?: unknown;
    omittedPaths?: unknown;
    present?: unknown;
    revision?: unknown;
    total?: unknown;
    width?: unknown;
  };
  if (envelope.changed === true) throw representationChanged(platform, formatName);
  if (typeof envelope.present !== 'boolean') throw unreadable();
  if (!envelope.present) {
    throw clipboardOutcome(platform, `${formatName} format not found on clipboard`, {
      category: 'format_unavailable',
    });
  }
  const {
    total,
    contentBase64,
    encoding,
    revision,
    width,
    height,
    itemCount,
    omittedPaths,
    confidential,
  } = envelope;
  if (
    typeof total !== 'number' ||
    typeof contentBase64 !== 'string' ||
    typeof revision !== 'string' ||
    revision === '' ||
    (encoding !== undefined && encoding !== 'utf-8' && encoding !== 'base64') ||
    (width !== undefined && typeof width !== 'number') ||
    (height !== undefined && typeof height !== 'number') ||
    (itemCount !== undefined && !isCount(itemCount)) ||
    (omittedPaths !== undefined && !isCount(omittedPaths)) ||
    (confidential !== undefined && typeof confidential !== 'boolean')
  ) {
    throw unreadable();
  }
  return {
    total,
    contentBase64,
    revision,
    ...(encoding !== undefined && { encoding }),
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
    ...(itemCount !== undefined && { itemCount }),
    ...(omittedPaths !== undefined && { omittedPaths }),
    ...(confidential === true && { confidential: true as const }),
  };
}

/** The `ReadResult` for a window a ranged read helper returned (see `parseRangedReadEnvelope`). */
export function toReadResult(
  format: ClipboardFormat,
  window: RangedReadWindow,
  items: ReadItems,
): ReadResult {
  const { total, contentBase64, revision, width, height, omittedPaths, confidential } = window;
  return {
    format,
    content: Buffer.from(contentBase64, 'base64'),
    totalByteSize: total,
    revision,
    itemCount: items.itemCount,
    ...(items.itemScope !== undefined && { itemScope: items.itemScope }),
    ...(omittedPaths !== undefined && omittedPaths > 0 && { omittedPaths }),
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
    ...(confidential && { confidential: true as const }),
  };
}

/** The `RawReadResult` for a window a ranged raw-type helper returned. */
export function toRawReadResult(
  type: string,
  window: RangedReadWindow & { encoding: RawEncoding },
  items: ReadItems,
): RawReadResult {
  const { total, contentBase64, encoding, revision, confidential } = window;
  return {
    type,
    encoding,
    content: Buffer.from(contentBase64, 'base64'),
    totalByteSize: total,
    revision,
    itemCount: items.itemCount,
    ...(items.itemScope !== undefined && { itemScope: items.itemScope }),
    ...(confidential && { confidential: true as const }),
  };
}

/** Result of a clipboard inspection operation. */
export interface InspectResult {
  /** All semantic formats present on the clipboard. */
  availableFormats: ClipboardFormat[];
  /** Number of items on the clipboard (`pasteboardItems.count` on macOS; 1 or 0 elsewhere). */
  itemCount: number;
  /** The richest semantic format present (files > image > html > rtf > text), or 'empty'. */
  primaryFormat: ClipboardFormat | 'empty';
  /** Every type the platform lists, with its measured size where there is one. */
  rawTypes: RawTypeEntry[];
}

/**
 * Format priority from lowest to highest richness (files win, so a file-manager
 * copy resolves to its paths rather than its icon; text is baseline).
 * Sort descending by index to get richest-first order.
 */
export const FORMAT_PRIORITY: ClipboardFormat[] = ['text', 'rtf', 'html', 'image', 'files'];

/**
 * Derive `availableFormats` (in `FORMAT_PRIORITY` order) and `primaryFormat`
 * (the richest of them, or `'empty'`) from inspected entries. A format counts
 * only when at least one of its representations was read — a
 * `measurementFailed` entry alone cannot be returned by `read()`.
 */
export function buildInspectResult(
  rawTypes: RawTypeEntry[],
  toFormat: (type: string) => ClipboardFormat | null,
  itemCount: number,
): InspectResult {
  const readable = new Set(
    rawTypes.filter((entry) => !entry.measurementFailed).map((entry) => toFormat(entry.type)),
  );
  const availableFormats = FORMAT_PRIORITY.filter((format) => readable.has(format));
  return {
    rawTypes,
    availableFormats,
    itemCount,
    primaryFormat: availableFormats.at(-1) ?? 'empty',
  };
}

/**
 * A byte range for a bounded clipboard read: `[offset, offset + limit)`.
 * Backends stream at most `limit` bytes into memory regardless of how large
 * the underlying representation is.
 */
export interface ByteRange {
  /** Maximum number of bytes to retain in the window. */
  limit: number;
  /** Byte offset into the representation to start the window at. */
  offset: number;
}

/** Result of reading clipboard content. */
export interface ReadResult {
  /** True when the source application marked the clipboard content confidential. */
  confidential?: true;
  /** The byte window `[range.offset, range.offset + range.limit)` of the representation. */
  content: Buffer;
  /** The format that was actually read. */
  format: ClipboardFormat;
  /** Image height in pixels (present only for image format). */
  height?: number;
  /** Number of items on the clipboard (see `ReadItems`). */
  itemCount: number;
  /** How a read with no `item` drew on a multi-item clipboard (see `ItemScope`). */
  itemScope?: ItemScope;
  /**
   * `files` reads only, present when > 0: paths left out of `content` because
   * the one-path-per-line UTF-8 form cannot carry them — a path holding a line
   * break, or (Linux) one whose bytes are not valid UTF-8.
   */
  omittedPaths?: number;
  /**
   * Identity of the value `content` was cut from, derived in the same pass that
   * produced it: the SHA-256 of the full representation (Linux, Windows), or
   * `NSPasteboard.changeCount`, sampled unchanged before and after the data
   * access (macOS). Equal across reads of an unchanged value; a changed value
   * yields a different one.
   */
  revision: string;
  /** Total byte size of the full representation, regardless of how much of it `content` holds. */
  totalByteSize: number;
  /** Image width in pixels (present only for image format). */
  width?: number;
}

/**
 * Result of `ClipboardService.read()` — a UTF-8-trimmed byte window plus
 * continuation metadata for resuming a chunked read.
 */
export interface RangedReadResult {
  /** Bytes returned by this call (`content.byteLength`). */
  byteSize: number;
  /** True once this call's window reaches the end of the representation. */
  complete: boolean;
  /** True when the source application marked the clipboard content confidential. */
  confidential?: true;
  /** The trimmed byte window. */
  content: Buffer;
  /** The format that was actually read. */
  format: ClipboardFormat;
  /** Image height in pixels (present only for image format). */
  height?: number;
  /** Number of items on the clipboard (see `ReadItems`). */
  itemCount: number;
  /** How a read with no `item` drew on a multi-item clipboard (see `ItemScope`). */
  itemScope?: ItemScope;
  /** Offset to pass to the next call. Absent once `complete` is true. */
  nextOffset?: number;
  /** `files` reads only: paths left out (see `ReadResult.omittedPaths`). */
  omittedPaths?: number;
  /**
   * Opaque token for the value, format, and item this window was cut from:
   * `<format>:<revision>`, `<format>#<item>:<revision>`, or
   * `image@<maxDimension>:<revision>` / `image#<item>@<maxDimension>:<revision>`.
   */
  representationId: string;
  /** Internal (stripped before tool output): original dimensions when an image was downscaled. */
  scaledFrom?: { height: number; width: number };
  /** Total byte size of the full representation. */
  totalByteSize: number;
  /** Image width in pixels (present only for image format). */
  width?: number;
}

/** Result of reading a raw platform type from a backend, bounded to `range`. */
export interface RawReadResult {
  /** True when the source application marked the clipboard content confidential. */
  confidential?: true;
  /** The byte window `[range.offset, range.offset + range.limit)` of the representation. */
  content: Buffer;
  /** Encoding derived from the full representation: `'utf-8'` iff valid UTF-8 with no NUL, else `'base64'`. */
  encoding: RawEncoding;
  /** Number of items on the clipboard (see `ReadItems`). */
  itemCount: number;
  /** How a read with no `item` drew on a multi-item clipboard (see `ItemScope`). */
  itemScope?: ItemScope;
  /** Identity of the full representation `content` was cut from. */
  revision: string;
  /** Total byte size of the full representation. */
  totalByteSize: number;
  /** Exact platform type identifier read. */
  type: string;
}

/** Result of `ClipboardService.readRaw()` — a byte window plus continuation metadata. */
export interface RangedRawReadResult {
  /** Bytes returned by this call (`content.byteLength`). */
  byteSize: number;
  /** True once this call's window reaches the end of the representation. */
  complete: boolean;
  /** True when the source application marked the clipboard content confidential. */
  confidential?: true;
  /** The byte window (UTF-8-boundary trimmed when `encoding === 'utf-8'`, untrimmed when `'base64'`). */
  content: Buffer;
  /** Encoding of the full representation (`'utf-8'` or `'base64'`). */
  encoding: RawEncoding;
  /** Always `'raw'`. */
  format: 'raw';
  /** Number of items on the clipboard (see `ReadItems`). */
  itemCount: number;
  /** How a read with no `item` drew on a multi-item clipboard (see `ItemScope`). */
  itemScope?: ItemScope;
  /** Offset to pass to the next call. Absent once `complete` is true. */
  nextOffset?: number;
  /** Opaque token: `raw:<base64url(type)>:<revision>` or `raw#<item>:<base64url(type)>:<revision>`. */
  representationId: string;
  /** Total byte size of the full representation. */
  totalByteSize: number;
  /** Exact platform type identifier read. */
  type: string;
}

/**
 * Grace window between `SIGTERM` and `SIGKILL` when aborting a hung clipboard
 * helper subprocess, in milliseconds.
 */
export const KILL_GRACE_MS = 200;

/**
 * Normalize an aborted signal's `reason` into an `Error` instance so callers
 * and Promises always reject with an `Error` while preserving `AbortError` /
 * `TimeoutError` names and existing `Error` reasons.
 */
export function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const message =
    signal.reason !== undefined ? String(signal.reason) : 'The operation was aborted.';
  return Object.assign(new Error(message), { name: 'AbortError' });
}

/**
 * True for an abort or timeout error produced by an `AbortSignal` (`AbortError`
 * or `TimeoutError`) or a `clipboard_timeout` outcome sentinel.
 */
export function isAbortOrTimeout(err: unknown): boolean {
  if (isClipboardOutcome(err) && err.category === 'clipboard_timeout') return true;
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

/**
 * Wire `signal` to terminate a spawned clipboard helper if aborted before it
 * settles: sends `SIGTERM` to `child.pid` only (never a process group), arms an
 * unref'd `SIGKILL` fallback cleared on `exit`/`close`, destroys open stdio
 * pipes, and invokes `onAbort` with the normalized abort error. Returns a
 * cleanup function that every settlement path must call so settled daemons
 * (`xclip`, `wl-copy`) are never killed later.
 */
export function attachAbortKill(
  child: ChildProcess,
  signal: AbortSignal | undefined,
  onAbort: (error: Error) => void,
): () => void {
  if (!signal) return () => undefined;

  const handleAbort = () => {
    // Only signal the child if it has not already exited; child.kill targets
    // child.pid alone (never -child.pid).
    if (child.exitCode == null && child.signalCode == null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Process already exited.
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      }, KILL_GRACE_MS);
      killTimer.unref?.();
      const clearKillTimer = () => clearTimeout(killTimer);
      child.once('exit', clearKillTimer);
      child.once('close', clearKillTimer);
    }
    child.stdin?.destroy?.();
    child.stdout?.destroy?.();
    child.stderr?.destroy?.();
    onAbort(abortReason(signal));
  };

  if (signal.aborted) {
    handleAbort();
    return () => undefined;
  }

  signal.addEventListener('abort', handleAbort, { once: true });
  return () => {
    signal.removeEventListener('abort', handleAbort);
  };
}

/**
 * Best-effort pre-write clipboard capture attached to `WriteResult` and
 * `ClearResult` so an unintended overwrite or clear stays recoverable.
 */
export interface PriorCaptureMetadata {
  /**
   * Plain text that was on the clipboard immediately before this write or
   * clear, for recovery from an unintended overwrite. Absent when the
   * clipboard was empty, held no text representation, its text was marked
   * confidential by its source, exceeded the read size limit, or reading it
   * hit the pre-write timeout.
   */
  previousContent?: string;
  /**
   * Semantic formats present on the clipboard immediately before this write or
   * clear, in `FORMAT_PRIORITY` order. Empty when no recognized format was
   * present; absent when listing prior types failed or timed out.
   */
  previousFormats?: ClipboardFormat[];
  /**
   * Internal flag (stripped before tool output): true when prior text was
   * marked confidential by its source and omitted from `previousContent`.
   */
  priorConfidential?: true;
  /**
   * Internal flag (stripped before tool output): true when `previousFormats`
   * is empty but non-metadata raw clipboard types were listed before the
   * mutation.
   */
  priorHadUnrecognizedTypes?: true;
  /**
   * Internal flag (stripped before tool output): true when prior plain text
   * was present as zero bytes, so `writeNotice` does not warn that text was lost.
   */
  priorTextEmpty?: true;
  /**
   * Internal flag (stripped before tool output): true when capturing prior
   * clipboard contents hit the pre-write budget and the mutation proceeded
   * without `previousContent`.
   */
  priorTimedOut?: true;
}

/** Result of writing clipboard content. */
export interface WriteResult extends PriorCaptureMetadata {
  /** Byte size of the written content. */
  byteSize: number;
  /** The format that was written. */
  format: 'text' | 'html';
}

/** Result of clearing the clipboard. */
export interface ClearResult extends PriorCaptureMetadata {
  /** Always 0 — clearing publishes no content. */
  byteSize: number;
  /** Always true — this call cleared the clipboard instead of writing. */
  cleared: true;
}

/**
 * Platform-agnostic clipboard backend interface. All platform-specific
 * clipboard adapters implement this contract.
 */
export interface ClipboardBackend {
  /**
   * Remove every representation from the clipboard.
   * Each backend uses its platform's ownership-releasing primitive — writing
   * empty content instead would leave a zero-byte representation behind.
   */
  clear(signal?: AbortSignal): Promise<void>;
  /**
   * Inspect the clipboard: return type metadata without reading full content.
   * Platform: uses pb.types (macOS), TARGETS (X11), --list-types (Wayland), .GetFormats() (Windows).
   */
  inspect(signal?: AbortSignal): Promise<InspectResult>;

  /**
   * List the raw platform type identifiers currently on the clipboard without
   * reading any representation payload.
   * Platform: `pb.types` (macOS), `GetFormats($false)` (Windows), `TARGETS`
   * (X11), `--list-types` (Wayland).
   */
  listTypes(signal?: AbortSignal): Promise<string[]>;
  /** Human-readable platform name reported on outcomes (e.g. `macOS`, `Linux X11`). */
  readonly platform?: string;

  /**
   * Read clipboard content in the specified format, bounded to `range`.
   * A format that is not present throws a `format_unavailable` (or, on an empty
   * clipboard, `empty`) outcome; a present zero-byte representation of any
   * format is returned as empty content. An image read takes the first image
   * representation that yields PNG bytes and returns the empty success only
   * when every listed one is zero-length.
   *
   * `item` (0-based) reads that one clipboard item alone; omitted, the read
   * draws on the clipboard as a whole and reports `itemScope` when it holds
   * more than one item. An `item` at or past `itemCount` throws
   * `format_unavailable`.
   */
  read(
    format: ClipboardFormat,
    range: ByteRange,
    item?: number,
    signal?: AbortSignal,
  ): Promise<ReadResult>;

  /**
   * Linux-only optional check: bounded read of `x-kde-passwordManagerHint`,
   * returning true iff its exact bytes are UTF-8 `"secret"`.
   */
  readConfidentialHint?(signal?: AbortSignal): Promise<boolean>;

  /**
   * Read the raw bytes of one exact platform type identifier, bounded to
   * `range`. Reports `encoding: 'utf-8'` when the full representation is valid
   * UTF-8 with no NUL bytes (including zero-byte data), else `'base64'`.
   */
  readRaw(
    type: string,
    range: ByteRange,
    item?: number,
    signal?: AbortSignal,
  ): Promise<RawReadResult>;

  /**
   * Write content to the clipboard.
   * HTML fallback behavior is backend-dependent: macOS and Windows also publish
   * stripped plain text. The Linux helpers carry one payload, so an HTML write
   * has no stripped fallback — Wayland offers the markup under the plain-text
   * types too, and an `xclip`-owned X11 selection answers any target with it.
   */
  write(content: string, format: 'text' | 'html', signal?: AbortSignal): Promise<WriteResult>;
}
