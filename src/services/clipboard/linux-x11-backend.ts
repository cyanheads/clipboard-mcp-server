/**
 * @fileoverview Linux X11 clipboard backend using xclip.
 * @module services/clipboard/linux-x11-backend
 */

import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { collectByteWindow } from './byte-window.js';
import {
  inspectSelection,
  type LinuxSelection,
  readConfidentialHintSecret,
  readRawSelection,
  readSelection,
} from './linux-selection.js';
import type {
  ByteRange,
  ClipboardBackend,
  ClipboardFormat,
  InspectResult,
  RawReadResult,
  ReadResult,
} from './types.js';
import { abortReason, attachAbortKill, clipboardOutcome, isClipboardOutcome } from './types.js';

const PLATFORM = 'Linux X11';

/** X targets each semantic format is read from, in preference order. */
const FORMAT_TARGETS: Record<ClipboardFormat, readonly string[]> = {
  text: ['UTF8_STRING', 'text/plain', 'text/plain;charset=utf-8', 'TEXT', 'STRING'],
  html: ['text/html'],
  rtf: ['text/rtf', 'application/rtf'],
  image: ['image/png'],
  files: ['text/uri-list'],
};

const XCLIP_INSTALL_HINT =
  'Install xclip (apt install xclip on Debian/Ubuntu, pacman -S xclip on Arch, dnf install xclip on Fedora), then retry.';

const XSEL_INSTALL_HINT =
  'Clearing the X11 clipboard needs xsel alongside xclip: install it (apt install xsel on Debian/Ubuntu, pacman -S xsel on Arch, dnf install xsel on Fedora), then retry.';

const DISPLAY_HINT =
  'Run the server inside the X11 desktop session so DISPLAY names a running X server it may connect to (check XAUTHORITY too), then retry.';

/** The `-t` target of an xclip invocation. */
function targetOf(args: readonly string[]): string | undefined {
  const index = args.indexOf('-t');
  return index >= 0 ? args[index + 1] : undefined;
}

/**
 * Linear-time check for xclip's `"target <T> not available"` diagnostic,
 * supporting target names that contain spaces.
 */
function hasTargetNotAvailable(stderr: string): boolean {
  for (const line of stderr.split(/\r?\n/)) {
    const start = line.indexOf('target ');
    if (start >= 0) {
      const end = line.lastIndexOf(' not available');
      if (end > start + 'target '.length) return true;
    }
  }
  return false;
}

/**
 * Classify a non-zero xclip exit from its diagnostic. xclip 0.13 (the release
 * most distributions ship) prints "Error: target <T> not available" both when
 * nothing owns the selection and when the owner cannot convert to `T`; git
 * builds print "There is no owner for the CLIPBOARD selection" and
 * "'<owner>' (0x…) cannot convert CLIPBOARD selection to target '<T>'". An
 * owner must answer TARGETS, so a failed TARGETS request means no owner. A
 * diagnostic matching neither generation stays an ordinary error.
 */
function xclipFailure(code: number | string | null, stderr: string, target?: string): Error {
  const message = `xclip exited ${code}: ${stderr}`;
  if (/Can't open display/.test(stderr)) {
    return clipboardOutcome(PLATFORM, message, {
      category: 'clipboard_unavailable',
      recoveryHint: DISPLAY_HINT,
    });
  }
  if (/There is no owner for the \S+ selection/i.test(stderr)) {
    return clipboardOutcome(PLATFORM, message, { category: 'empty' });
  }
  if (hasTargetNotAvailable(stderr) || /cannot convert \S+ selection to target/.test(stderr)) {
    return clipboardOutcome(PLATFORM, message, {
      category: target === 'TARGETS' ? 'empty' : 'format_unavailable',
    });
  }
  return new Error(message);
}

/** Classify a spawn failure: a missing helper binary makes the clipboard unavailable. */
function spawnFailure(helper: 'xclip' | 'xsel', error: Error): Error {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return error;
  return helper === 'xclip'
    ? clipboardOutcome(
        PLATFORM,
        'xclip not found — install with: apt install xclip',
        { category: 'clipboard_unavailable', recoveryHint: XCLIP_INSTALL_HINT },
        error,
      )
    : clipboardOutcome(
        PLATFORM,
        'xsel not found — clearing the X11 clipboard needs it: apt install xsel',
        { category: 'clipboard_unavailable', recoveryHint: XSEL_INSTALL_HINT },
        error,
      );
}

/**
 * Run `xclip -o` with `args`, streaming its stdout through `consume` instead
 * of buffering it — `consume` decides how much (if any) of the stream to retain.
 */
function runXclipStream<T>(
  args: string[],
  consume: (stdout: Readable) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const child = spawn('xclip', args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let settled = false;
    const settle = (error?: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      detachAbort();
      if (error !== undefined) reject(error);
      else resolve(value as T);
    };
    const detachAbort = attachAbortKill(child, signal, (error) => settle(error));

    const resultPromise = consume(child.stdout as Readable);
    resultPromise.catch(() => undefined);
    const err: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('close', (code) => {
      resultPromise.then(
        (result) => {
          if (code === 0) settle(undefined, result);
          else
            settle(xclipFailure(code, Buffer.concat(err).toString('utf8').trim(), targetOf(args)));
        },
        (consumeError) => settle(consumeError),
      );
    });
    child.on('error', (error) => settle(spawnFailure('xclip', error)));
  });
}

/**
 * Run `xclip -i` with `content` on stdin, resolving once xclip owns the
 * selection (#40). xclip takes ownership, then forks a background process
 * that keeps serving the selection until another client claims it — and that
 * process inherits the stdio pipes, so `close` would not fire until then. The
 * foreground process's exit 0 is the completion signal instead, as for wl-copy.
 * A failed run never forks, so its outcome waits for `close`, by which point
 * the whole diagnostic has been read.
 */
function runXclipInput(args: string[], content: Buffer, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const child = spawn('xclip', args, { shell: false, stdio: ['pipe', 'ignore', 'pipe'] });
    const err: Buffer[] = [];
    let stdinError: Error | undefined;
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      detachAbort();
      if (error) reject(error);
      else resolve();
    };
    const detachAbort = attachAbortKill(child, signal, (error) => settle(error));

    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => settle(spawnFailure('xclip', error)));
    // xclip closing stdin early means it exited early; its exit status says why.
    child.stdin?.on('error', (error: Error) => {
      stdinError = error;
    });
    child.on('exit', (code) => {
      if (code !== 0) return;
      settle(stdinError && new Error(`xclip stdin write failed: ${stdinError.message}`));
      // Release this end of the pipe the forked owner still holds.
      child.stderr?.destroy();
    });
    child.on('close', (code, exitSignal) => {
      if (code === 0) return;
      settle(
        xclipFailure(
          code ?? exitSignal,
          Buffer.concat(err).toString('utf8').trim(),
          targetOf(args),
        ),
      );
    });

    child.stdin?.end(content);
  });
}

/** A range covering a whole stream — for the TARGETS listing, which is always small. */
const WHOLE_STREAM: ByteRange = { offset: 0, limit: Number.MAX_SAFE_INTEGER };

/** The targets the selection owner offers — empty when nothing owns it. */
async function listTargets(signal?: AbortSignal): Promise<string[]> {
  let listing: Buffer;
  try {
    ({ window: listing } = await runXclipStream(
      ['-o', '-selection', 'clipboard', '-t', 'TARGETS'],
      (stdout) => collectByteWindow(stdout, WHOLE_STREAM),
      signal,
    ));
  } catch (error) {
    if (isClipboardOutcome(error) && error.category === 'empty') return [];
    throw error;
  }
  return listing
    .toString('utf8')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Run xsel with the given args.
 *
 * xclip owns the read and write paths, but it has no way to give a selection
 * back: `xclip -i` takes ownership unconditionally, so an empty write leaves a
 * zero-byte representation that still reads as text. `xsel --clear` sets the
 * selection owner to `None`, which is what actually empties the clipboard.
 */
function runXsel(args: string[], signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const child = spawn('xsel', args, { shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      detachAbort();
      if (error) reject(error);
      else resolve();
    };
    const detachAbort = attachAbortKill(child, signal, (error) => settle(error));

    const err: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('close', (code) => {
      if (code === 0) {
        settle();
        return;
      }
      const stderr = Buffer.concat(err).toString('utf8').trim();
      const message = `xsel exited ${code}: ${stderr}`;
      settle(
        /Can't open display/.test(stderr)
          ? clipboardOutcome(PLATFORM, message, {
              category: 'clipboard_unavailable',
              recoveryHint: DISPLAY_HINT,
            })
          : new Error(message),
      );
    });
    child.on('error', (error) => settle(spawnFailure('xsel', error)));
  });
}

/** The X11 CLIPBOARD selection, as xclip lists and converts it. */
const X11_SELECTION: LinuxSelection = {
  platform: PLATFORM,
  formatTypes: FORMAT_TARGETS,
  listTypes: listTargets,
  streamType: (target, consume, signal) =>
    runXclipStream(['-o', '-selection', 'clipboard', '-t', target], consume, signal),
};

/** Linux X11 clipboard backend using xclip. */
export class LinuxX11Backend implements ClipboardBackend {
  readonly platform = PLATFORM;

  /** List offered X11 TARGETS without converting any payload target. */
  listTypes(signal?: AbortSignal): Promise<string[]> {
    return listTargets(signal);
  }

  /** Bounded read of `x-kde-passwordManagerHint` matching exact UTF-8 `"secret"`. */
  readConfidentialHint(signal?: AbortSignal): Promise<boolean> {
    return readConfidentialHintSecret(X11_SELECTION, signal);
  }

  /**
   * Only recognized targets are converted to measure them: converting an
   * ICCCM side-effect target (`DELETE`) or a parameterized one (`MULTIPLE`) is
   * unsafe, so every other target is listed without a size.
   */
  inspect(signal?: AbortSignal): Promise<InspectResult> {
    return inspectSelection(X11_SELECTION, signal);
  }

  /**
   * Presence is decided from TARGETS, never from a conversion succeeding: an
   * `xclip`-owned selection — the state this backend's own writes leave —
   * answers any requested target with its one buffer.
   */
  read(
    format: ClipboardFormat,
    range: ByteRange,
    item?: number,
    signal?: AbortSignal,
  ): Promise<ReadResult> {
    return readSelection(X11_SELECTION, format, range, item, signal);
  }

  readRaw(
    type: string,
    range: ByteRange,
    item?: number,
    signal?: AbortSignal,
  ): Promise<RawReadResult> {
    return readRawSelection(X11_SELECTION, type, range, item, signal);
  }

  async write(
    content: string,
    format: 'text' | 'html',
    signal?: AbortSignal,
  ): Promise<{ format: 'text' | 'html'; byteSize: number }> {
    const buf = Buffer.from(content, 'utf8');
    const target = format === 'text' ? 'UTF8_STRING' : 'text/html';
    await runXclipInput(['-i', '-selection', 'clipboard', '-t', target], buf, signal);
    return { format, byteSize: buf.byteLength };
  }

  async clear(signal?: AbortSignal): Promise<void> {
    await runXsel(['--clipboard', '--clear'], signal);
  }
}
