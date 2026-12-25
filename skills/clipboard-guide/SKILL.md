---
name: clipboard-guide
description: Gates for the clipboard_* tools (clipboard_read, clipboard_write, clipboard_inspect) — choosing a format, reading raw types or one item, downscaling or paging large images and values, handling confidential or timed-out clipboards, and writing without losing what the user copied. Use when reading what the user copied, writing text or HTML, or when a clipboard_read result is not what was expected.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.2"
---

## Scope

The clipboard_* tools reach the clipboard of the machine the server process runs on. That is the user's own clipboard only when the server runs locally, inside their desktop session; a server reached over HTTP on another host reads that host's clipboard.

What the user last copied can be a password or a token. Read the clipboard when the task is about it, and quote back only what the task needs.

Copied files read as their paths only: the `files` format lists the absolute paths, which belong to the machine the server runs on. The server never opens a file, so its contents are out of reach.

When clipboard_write is missing from the tool list, the deployment is read-only (`CLIPBOARD_READ_ONLY`). Tell the user writing is disabled; there is no other write path.

## Identifiers

| Identifier | Comes from | Carries |
|:--|:--|:--|
| Format name (`text`, `html`, `rtf`, `image`, `files`) | clipboard_inspect's `availableFormats`, or the `format` a clipboard_read response reports | Which semantic representation to read |
| `type` | clipboard_inspect's `rawTypes[].type` (e.g. `org.chromium.source-url`, `public.vcard`) | Exact raw platform representation to read via `clipboard_read({ type })` as `format: "raw"` |
| `maxDimension` | Caller-chosen pixel cap (e.g. `1568`) for an `"image"` read | Maximum longest edge in pixels for PNG downscaling |
| `itemCount`, `item` | `itemCount` on every clipboard_inspect and clipboard_read response; `item` is a 0-based index below it | One item of a multi-item clipboard, read alone |
| `nextOffset` | The previous clipboard_read response; absent once `complete` is true | Where the next slice starts |
| `representationId` | Every clipboard_read response | The value, format, item, `type` (raw reads), and `maxDimension` (image reads) a slice was cut from; the same token on any slice of an unchanged value |

## Gates

- **Name the format the user means.** "auto" ranks files first and an image next: it returns the copied files' paths whenever any are present, and an image whenever one is, even beside HTML and text. Office-style apps can publish a rendered picture of a selection, and a file manager publishes a file's icon beside its path. When the user wants the table, the prose, or the markup, read "html" or "text" explicitly; keep "auto" for "what did I copy?".
- **Files are paths, never contents.** A "files" read is the absolute paths, one per line, on the server's machine; they open from a shell or another tool on that machine and nowhere else. A path holding a line break (on Linux, also non-UTF-8 bytes) is left out, and the notice counts it. A file URL that names no local path, such as a web URL, is not a file, and inspection lists no "files" for it.
- **Count the items before trusting a multi-item read.** On macOS `itemCount` above 1 means several items (images multi-selected in Photos, files copied in Finder). Without `item`, "text" joins every item's text, "rtf" is one document built from every item holding text, HTML, or RTF, "html" comes from the first item that has it, "image" from the first item holding a PNG (else the first holding another image type), "files" lists every item, and a raw `type` read returns pasteboard-level data (AppKit joins text and RTF types and takes the first item carrying other types); the notice says which, and an item read is the way to know exactly which item a value came from. Pass `item` to read one alone, and on every continuation of a chunked read, since changing it fails as `representation_changed`. An `item` at or past `itemCount` fails `format_unavailable`. Linux and Windows hold one item.
- **"Nothing readable" is not "nothing copied" — read raw types with `type`.** `primaryFormat: "empty"` with a non-empty `rawTypes` list means something is on the clipboard outside the semantic formats (e.g. `org.chromium.source-url`, `public.vcard`, an app-private type, or on Linux `image/jpeg` when only `image/png` maps to `"image"`). Pass an exact identifier from `rawTypes[].type` to `clipboard_read({ type })` (omit `format` or leave `"auto"`) to read it directly as `format: "raw"` with `encoding: "utf-8"` (valid UTF-8 with no NUL bytes across the full value) or `"base64"`, subject to the 512 KB limit and `offset`/`limit` paging. Five Linux ICCCM control targets (`DELETE`, `INSERT_PROPERTY`, `INSERT_SELECTION`, `MULTIPLE`, `SAVE_TARGETS`) are refused before any helper runs, and on Windows only string, byte-array, and stream formats are readable raw (use semantic `"files"` or `"image"` for `FileDrop` or `Bitmap`). When you do not need the payload, describe `rawTypes` instead of telling the user the clipboard is empty.
- **Text, HTML, and RTF arrive as the source's bytes decoded as UTF-8.** HTML a source published as UTF-16 comes out garbled; switch formats when content reads as noise. On macOS an "rtf" read returns `public.rtf` as written; with none, it converts a flat RTFD copy (`com.apple.flat-rtfd`) to RTF, which is the one RTF read that is not the source's bytes, and an RTFD it cannot decode is `format_unavailable`. Prefer "html" or "text" unless the user needs RTF itself.
- **Writing destroys everything but plain text — check `previousFormats` and `enrichment.notice`.** clipboard_write, clear included, replaces every representation, copied files among them. `previousContent` restores non-confidential plain text up to 512 KB and nothing else; `previousFormats` reports which semantic formats were replaced, and `enrichment.notice` warns whenever uncaptured formats (rich/binary/files), non-standard clipboard types, confidential text, or timed-out prior text were lost. Content marked confidential by its source (password-manager markers on macOS, Windows, and Linux) is omitted from `previousContent` on write/clear and flagged in `enrichment.notice` on clipboard_read. Write only when the user asked for the clipboard to change; when clipboard_inspect shows an image, files, or rich content they have not said to discard, confirm first.
- **Exact characters need "text".** On macOS and Windows an "html" write also publishes a tag-stripped plain-text fallback that decodes HTML Standard named character references, keeps line breaks, and tab-separates table cells, but drops list markers and numbering. On macOS, non-ASCII HTML without a leading UTF-8 BOM or opening UTF-8 `<meta>` tag is prefixed with `<meta charset="utf-8">`, so an "html" read-back can carry that prefix. On Linux a plain-text paste can receive the raw markup. Write "text" whenever the paste target may be plain text and exact characters matter (commands, code, numbered lists).
- **Continue from `nextOffset`, never a computed offset.** Text, HTML, RTF, files, and UTF-8 raw slices end on whole UTF-8 characters, so a slice can run up to 3 bytes short of the limit and `nextOffset` is not offset + limit. An offset that lands mid-character drops that character's bytes without an error. Image and base64 raw slices are untrimmed byte chunks.
- **Downscale large images with `maxDimension` before slicing.** The 5 MB read limit applies to the PNG clipboard_read produces (macOS always re-encodes, and Windows does whenever it comes from a bitmap, so its size can differ from inspected sizes). When an image hits `content_too_large` — or when you need a smaller response because a whole image costs about 2.7× its PNG size (attached as an image block plus base64 in structured output) — retry with `maxDimension` (longest edge in pixels, e.g. `1568`). Scaling runs in Node/Bun up to 64 MiB and 64 MP, preserves aspect ratio and color profile, never enlarges, and delivers a viewable `image/png` block under the 5 MB limit (noting the original and scaled dimensions in `enrichment.notice`). If the scaled PNG still exceeds 5 MB, retry with a smaller `maxDimension`.
- **A sliced image cannot be viewed.** Only a whole image arrives as an `image/png` block. Try `maxDimension` first; keep `offset`/`limit` PNG byte slices only when you need lossless original bytes (and a code tool can base64-decode and join them into a file) or when the source exceeds the 64 MiB / 64 MP scaling caps. Without a code tool or when scaling caps are exceeded, ask the user to save the image as a file instead.
- **Hung clipboard owners time out at 20 seconds.** Every clipboard_* call enforces a 20 s per-call deadline (`clipboard_timeout`, retryable). clipboard_write reserves a 5 s pre-write budget for capturing prior state so writes and clears can still replace a hung owner's clipboard even if reading it stalls.

## Workflows

### Reading

An explicit format or raw `type` reads directly; "auto" runs a full inspection before every read. Call clipboard_inspect on its own only when the choice depends on sizes, `rawTypes`, or whether anything is there at all — not as a ritual before an "auto" read that inspects anyway.

### Paging a large value

1. Read with offset 0.
2. On every continuation pass `nextOffset`, the previous `representationId`, the same `item` (if any), and the format the first response reported (or the same `type` with no explicit `format` for a `"raw"` read, and the same `maxDimension` for a scaled image). Not "auto": it re-inspects each call and can resolve to another format, which fails as `representation_changed`.
3. Stop when `complete` is true. Text and UTF-8 raw: join the `content` strings in order. Image and base64 raw: base64-decode each slice on its own and concatenate the bytes in offset order.
4. `representation_changed` means the clipboard now holds a different value (on macOS, a source re-publishing identical content also counts): discard what you have and restart at offset 0 with no `representationId`. `format_unavailable` mid-way means the clipboard was emptied or no longer offers that format or type; ask the user to copy again.
