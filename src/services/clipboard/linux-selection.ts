/**
 * @fileoverview Inspection and reads shared by the Linux backends. An X11
 * selection and a Wayland offer are each one item offering a list of types,
 * every one streamed by a command-line helper; the backends differ only in the
 * helper, its arguments, and their type preferences.
 * @module services/clipboard/linux-selection
 */

import type { Readable } from 'node:stream';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  collectByteWindow,
  collectHashedByteWindow,
  collectHashedRawByteWindow,
  countBytes,
} from './byte-window.js';
import { readPngDimensions } from './png-dimensions.js';
import type {
  ByteRange,
  ClipboardFormat,
  InspectResult,
  RawReadResult,
  RawTypeEntry,
  ReadResult,
} from './types.js';
import {
  abortReason,
  buildInspectResult,
  clipboardOutcome,
  FORMAT_PRIORITY,
  isAbortOrTimeout,
  isClipboardOutcome,
} from './types.js';
import { collectUriListPaths, countUriListPaths } from './uri-list.js';

/** How one Linux backend reaches its clipboard. */
export interface LinuxSelection {
  /** Types each semantic format is read from, in preference order. */
  formatTypes: Readonly<Record<ClipboardFormat, readonly string[]>>;
  /** The types on offer — empty when nothing is copied. */
  listTypes(signal?: AbortSignal): Promise<string[]>;
  /** Platform named on outcomes. */
  platform: string;
  /** Stream one offered type's exact bytes through `consume`. */
  streamType<T>(
    type: string,
    consume: (stdout: Readable) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}

/** Linux clipboard marker MIME/target set by password managers for secrets. */
export const LINUX_CONFIDENTIAL_TYPE = 'x-kde-passwordManagerHint';

/**
 * ICCCM selection protocol control targets refused on raw reads before any
 * helper subprocess runs.
 */
export const LINUX_REFUSED_RAW_TYPES: ReadonlySet<string> = new Set([
  'DELETE',
  'INSERT_PROPERTY',
  'INSERT_SELECTION',
  'MULTIPLE',
  'SAVE_TARGETS',
]);

/** Bounded window for reading `x-kde-passwordManagerHint` (expected value is 6-byte `"secret"`). */
const CONFIDENTIAL_HINT_MAX_BYTES = 64;

const CONFIDENTIAL_SECRET_BYTES = Buffer.from('secret', 'utf8');

/**
 * Read `x-kde-passwordManagerHint` bounded to `CONFIDENTIAL_HINT_MAX_BYTES`
 * and return true iff its exact bytes are UTF-8 `"secret"`.
 */
export async function readConfidentialHintSecret(
  selection: LinuxSelection,
  signal?: AbortSignal,
): Promise<boolean> {
  const { window, totalByteSize } = await selection.streamType(
    LINUX_CONFIDENTIAL_TYPE,
    (stdout) => collectByteWindow(stdout, { offset: 0, limit: CONFIDENTIAL_HINT_MAX_BYTES }),
    signal,
  );
  return (
    totalByteSize === CONFIDENTIAL_SECRET_BYTES.byteLength &&
    window.equals(CONFIDENTIAL_SECRET_BYTES)
  );
}

/** Map a Linux X11 target or Wayland MIME type to a semantic format. */
export function linuxTypeToFormat(type: string): ClipboardFormat | null {
  if (
    type === 'UTF8_STRING' ||
    type === 'text/plain' ||
    type === 'text/plain;charset=utf-8' ||
    type === 'TEXT' ||
    type === 'STRING'
  ) {
    return 'text';
  }
  if (type === 'text/html') return 'html';
  if (type === 'text/rtf' || type === 'application/rtf') return 'rtf';
  if (type === 'image/png') return 'image';
  if (type === 'text/uri-list') return 'files';
  return null;
}

/** Rethrow cancellation, timeout, or unavailable-clipboard errors instead of degrading past them. */
function rethrowFatalSelectionError(error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted || isAbortOrTimeout(error)) throw error;
  if (isClipboardOutcome(error) && error.category === 'clipboard_unavailable') throw error;
}

/**
 * List offered types for a read, failing `empty` when nothing is copied or
 * `format_unavailable` when `item` points past Linux's single clipboard item.
 */
async function listOfferedForRead(
  selection: LinuxSelection,
  item?: number,
  signal?: AbortSignal,
): Promise<string[]> {
  const offered = await selection.listTypes(signal);
  if (offered.length === 0) {
    throw clipboardOutcome(selection.platform, 'The clipboard is empty.', { category: 'empty' });
  }
  if (item !== undefined && item > 0) {
    throw clipboardOutcome(
      selection.platform,
      `The clipboard holds one item (item 0); item ${item} is not on it.`,
      { category: 'format_unavailable' },
    );
  }
  return offered;
}

/**
 * When `x-kde-passwordManagerHint` is listed, read it and return `true` if its
 * exact bytes are `"secret"` or (fail-closed) if reading the hint fails for a
 * non-fatal reason.
 */
async function checkConfidentialIfListed(
  selection: LinuxSelection,
  offered: readonly string[],
  signal?: AbortSignal,
): Promise<true | undefined> {
  if (!offered.includes(LINUX_CONFIDENTIAL_TYPE)) return undefined;
  try {
    return (await readConfidentialHintSecret(selection, signal)) ? true : undefined;
  } catch (hintError) {
    rethrowFatalSelectionError(hintError, signal);
    // Fail closed when the hint was listed but could not be read.
    return true;
  }
}

/** The semantic format a type is read as, or null for a type no format reads. */
function formatOf(selection: LinuxSelection, type: string): ClipboardFormat | null {
  return FORMAT_PRIORITY.find((format) => selection.formatTypes[format].includes(type)) ?? null;
}

/**
 * Only types a format reads are streamed to measure them — streamed and
 * counted, never retained (#26); every other type is listed without a size.
 * A uri-list is measured by its raw size and offers `files` only when it names
 * a local file path.
 */
export async function inspectSelection(
  selection: LinuxSelection,
  signal?: AbortSignal,
): Promise<InspectResult> {
  if (signal?.aborted) throw abortReason(signal);
  const offered = await selection.listTypes(signal);
  const rawTypes: RawTypeEntry[] = [];
  /** Offered uri-lists that name no local file path: present, with no `files` to read. */
  const pathless = new Set<string>();
  for (const type of offered) {
    if (signal?.aborted) throw abortReason(signal);
    const format = formatOf(selection, type);
    if (!format) {
      rawTypes.push({ type });
      continue;
    }
    try {
      if (format === 'files') {
        const { bytes, hasPath } = await selection.streamType(type, countUriListPaths, signal);
        if (!hasPath) pathless.add(type);
        rawTypes.push({ type, bytes });
      } else {
        rawTypes.push({ type, bytes: await selection.streamType(type, countBytes, signal) });
      }
    } catch (error) {
      rethrowFatalSelectionError(error, signal);
      rawTypes.push({ type, measurementFailed: true });
    }
  }
  return buildInspectResult(
    rawTypes,
    (type) => (pathless.has(type) ? null : formatOf(selection, type)),
    offered.length > 0 ? 1 : 0,
  );
}

/** Read `range` of one offered type as `format`. */
async function readType(
  selection: LinuxSelection,
  format: ClipboardFormat,
  type: string,
  range: ByteRange,
  signal?: AbortSignal,
): Promise<ReadResult> {
  if (format === 'files') {
    const { window, totalByteSize, sha256, pathCount, omittedPaths } = await selection.streamType(
      type,
      (stdout) => collectUriListPaths(stdout, range),
      signal,
    );
    if (pathCount === 0) {
      throw clipboardOutcome(
        selection.platform,
        `The clipboard's ${type} names no local file path it can list${omittedPaths > 0 ? ` (${omittedPaths} left out: a line break, or bytes that are not UTF-8)` : ''}.`,
        { category: 'format_unavailable' },
      );
    }
    return {
      format,
      content: window,
      totalByteSize,
      revision: sha256,
      itemCount: 1,
      ...(omittedPaths > 0 && { omittedPaths }),
    };
  }
  // Every read streams the whole representation, so hashing it on the way
  // through identifies the value the window was cut from.
  const { window, totalByteSize, sha256 } = await selection.streamType(
    type,
    (stdout) => collectHashedByteWindow(stdout, range),
    signal,
  );
  // The helpers hand over opaque bytes with no dimension API — read them out of
  // the PNG header so Linux reads carry what macOS and Windows report. The
  // header only lives in the window when the window starts at byte 0.
  const dimensions = format === 'image' && range.offset === 0 ? readPngDimensions(window) : {};
  return { format, content: window, totalByteSize, revision: sha256, itemCount: 1, ...dimensions };
}

/**
 * Presence is decided from the type listing, never from a read succeeding; a
 * listed representation is read as-is, so a zero-byte one is an empty success.
 * The clipboard is one item: `item` 0 reads it, and any later `item` is
 * `format_unavailable`.
 */
export async function readSelection(
  selection: LinuxSelection,
  format: ClipboardFormat,
  range: ByteRange,
  item?: number,
  signal?: AbortSignal,
): Promise<ReadResult> {
  if (signal?.aborted) throw abortReason(signal);
  const offered = await listOfferedForRead(selection, item, signal);
  const candidates = selection.formatTypes[format].filter((type) => offered.includes(type));
  if (candidates.length === 0) {
    throw clipboardOutcome(
      selection.platform,
      `No ${format} representation on the clipboard (offered: ${offered.join(', ')}).`,
      { category: 'format_unavailable' },
    );
  }

  let lastError: unknown;
  for (const type of candidates) {
    if (signal?.aborted) throw abortReason(signal);
    try {
      const result = await readType(selection, format, type, range, signal);
      const confidential = await checkConfidentialIfListed(selection, offered, signal);
      return confidential ? { ...result, confidential } : result;
    } catch (error) {
      rethrowFatalSelectionError(error, signal);
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * Read raw bytes of one exact offered type on Linux X11 or Wayland, bounded to
 * `range`. Refuses selection protocol control targets before any helper runs,
 * verifies exact presence in the type listing, streams O(1)-memory full-payload
 * UTF-8/no-NUL validation alongside SHA-256, and checks the KDE confidential
 * hint when listed.
 */
export async function readRawSelection(
  selection: LinuxSelection,
  type: string,
  range: ByteRange,
  item?: number,
  signal?: AbortSignal,
): Promise<RawReadResult> {
  if (signal?.aborted) throw abortReason(signal);
  if (LINUX_REFUSED_RAW_TYPES.has(type)) {
    throw validationError(
      `Clipboard target "${type}" is a selection protocol control target and cannot be read as clipboard data.`,
      { type },
    );
  }
  const offered = await listOfferedForRead(selection, item, signal);
  if (!offered.includes(type)) {
    throw clipboardOutcome(
      selection.platform,
      `Type "${type}" is not on the clipboard (offered: ${offered.join(', ')}).`,
      { category: 'format_unavailable' },
    );
  }

  const { window, totalByteSize, sha256, encoding } = await selection.streamType(
    type,
    (stdout) => collectHashedRawByteWindow(stdout, range),
    signal,
  );
  const confidential = await checkConfidentialIfListed(selection, offered, signal);

  return {
    type,
    encoding,
    content: window,
    totalByteSize,
    revision: sha256,
    itemCount: 1,
    ...(confidential && { confidential }),
  };
}
