# clipboard-mcp-server — Design

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `clipboard_read` | Read the current clipboard contents in a requested format or by exact raw platform type (`type`). For `auto`, returns the richest explicitly-set format available (files > image > html > rtf > text). `files` is the absolute paths of copied files, one per line; the server never opens them. Images are returned as base64-encoded PNG with dimensions; `maxDimension` downscales large PNGs before the 5 MB limit. A macOS clipboard can hold several items (`itemCount`); `item` reads one alone. Oversized content is read in `offset`/`limit` slices tied together by `representationId`. | `format: "text" \| "html" \| "rtf" \| "image" \| "files" \| "auto"`, `type`, `maxDimension`, `item`, `offset`, `limit`, `representationId` | `readOnlyHint: true`, `openWorldHint: false` |
| `clipboard_write` | Write content to the clipboard, or clear it with `clear: true`. `text` sets plain text. `html` publishes HTML on every platform; macOS and Windows also publish a tag-stripped plain-text fallback (decoding HTML Standard named character references, keeping line breaks, and tab-separating table cells), and macOS prefixes non-ASCII HTML with `<meta charset="utf-8">` when undeclared. Returns `previousFormats` and recoverable non-confidential `previousContent`, with `enrichment.notice` flagging omitted confidential text, pre-write timeouts, or uncaptured formats. | `content: string`, `format: "text" \| "html"`, `clear: boolean` | `destructiveHint: true` (replaces current contents) |
| `clipboard_inspect` | List the types the clipboard offers with their measured byte sizes, a semantic summary of the formats `clipboard_read` can return, and the clipboard's `itemCount`. Any entry's `rawTypes[].type` can be passed to `clipboard_read({ type })` for a raw read. No content returned. | _(none)_ | `readOnlyHint: true`, `openWorldHint: false` |

### Resources

None. All clipboard access is ephemeral; stable URIs don't apply here.

### Prompts

None. Pure data/action server.

---

## Overview

`clipboard-mcp-server` gives agents structured access to the system clipboard across macOS, Linux, and Windows. Agents can read the current contents (plain text, HTML, RTF, image, or the paths of copied files), write new content, and inspect available formats without fetching full content. No history, no monitoring — just the current clipboard state.

The primary use case: agents that need to receive content a user has copied (a URL, a code snippet, an error message, HTML from a browser selection) without requiring the user to paste it into the conversation. Write support lets agents stage output for the user to paste elsewhere.

**Platform backends:**
- **macOS**: JXA/NSPasteboard (via `osascript`) for inspection, every read, and every write
- **Linux**: `xclip` (X11) or `wl-clipboard` (Wayland) — detected at startup
- **Windows**: .NET `System.Windows.Forms.Clipboard` via PowerShell for text and rich types; the CF_HTML (`HTML Format`) framing is built and parsed in TypeScript

The tool surface is platform-agnostic — same tools, same schemas, same behavior. Platform differences are encapsulated in the service layer. Feature availability varies by platform (see Platform Capabilities below).

---

## Requirements

- Read current clipboard: plain text, HTML, RTF, image (base64 PNG, with optional `maxDimension` downscaling), copied-file paths, or any exact raw platform type (`type`)
- Write current clipboard: plain text or HTML (with tag-stripped plain-text fallback on macOS and Windows), or clear outright; report `previousFormats`, non-confidential `previousContent`, and loss notices
- Inspect clipboard types and byte sizes without fetching full content
- Honor platform confidential clipboard markers (omitting `previousContent` on write/clear and flagging confidential content on read)
- Bound every clipboard call with a 20 s deadline (and a 5 s pre-write capture budget) so hung clipboard owners fail cleanly as `clipboard_timeout` instead of stalling
- Cross-platform: macOS, Linux (X11 + Wayland), Windows
- Platform detection at startup — select appropriate backend, error if clipboard tools not available
- No clipboard history, no polling/watching, no file access: copied files read as their paths only
- Local deployment only — stdio by default; the framework's Streamable HTTP transport (`MCP_TRANSPORT_TYPE=http`) binds `127.0.0.1` by default, since the clipboard served is the host's own
- No auth required (local user's own clipboard)

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `ClipboardService` | Platform-specific clipboard backends (see below) | All three tools |

The service uses a **backend adapter pattern** — a common interface (`ClipboardBackend`) with platform-specific implementations:

| Backend | Platform | Text | HTML | RTF | Image | Files | Raw / `listTypes` | Inspect |
|:--------|:---------|:-----|:-----|:----|:------|:------|:------------------|:--------|
| `MacosBackend` | darwin | JXA `dataForType` read; JXA `setStringForType` write | JXA `dataForType`; non-ASCII writes prefix `<meta charset="utf-8">` when undeclared | JXA `public.rtf`; else `com.apple.flat-rtfd` converted to RTF through `NSAttributedString` | JXA NSPasteboard (TIFF→PNG) | JXA: each item's `public.file-url`, local `file:` URLs only | JXA `pb.types` / `run(argv)` `dataForType` | JXA `pb.types` |
| `LinuxX11Backend` | linux (X11) | `xclip -selection clipboard` | `xclip -t text/html` | `xclip -t text/rtf` | `xclip -t image/png` | `xclip -t text/uri-list`, `file:` URIs | `xclip -o -t TARGETS` / `-t <type>` (5 ICCCM targets refused) | `xclip -o -t TARGETS` |
| `LinuxWaylandBackend` | linux (Wayland) | `wl-paste --no-newline` / `wl-copy` | `wl-paste --no-newline -t text/html` | `wl-paste --no-newline -t text/rtf` | `wl-paste --no-newline -t image/png` | `wl-paste --no-newline -t text/uri-list`, `file:` URIs | `wl-paste --list-types` / `--no-newline -t <type>` (5 ICCCM targets refused) | `wl-paste --list-types` |
| `WindowsBackend` | win32 | PowerShell .NET Forms.Clipboard (`UnicodeText`) | PowerShell moves raw `HTML Format` bytes; `cf-html.ts` builds and parses the CF_HTML envelope | PowerShell .NET | PowerShell: registered `PNG` bytes that decode, else `GetImage()` bitmap→PNG | PowerShell `GetDataObject().GetData(FileDrop)` | PowerShell `GetFormats($false)` / stdin JSON `{ type }` | PowerShell `GetDataObject().GetFormats()` |

Every backend implements `listTypes()` (metadata-only type listing without reading payloads) and `readRaw()` (exact platform type read); the Linux backends also implement `readConfidentialHint()` for bounded reads of `x-kde-passwordManagerHint`. Both Linux backends decide whether a format or raw type is present from the type listing (`TARGETS` / `--list-types`) before reading it, never from a conversion succeeding: an `xclip`-owned selection — the state this server's own X11 writes leave — answers any requested target with its one buffer. `wl-paste` appends `\n` to every type it treats as text unless given `--no-newline`, so every payload read and size measurement passes it.

**`clipboard_inspect` and `clipboard_read` agree.** Every backend reports each listed type in one of three shapes, and `buildInspectResult()` in `types.ts` derives the formats from them:

| Entry | Meaning | Makes its format available |
|:---|:---|:---|
| `{ type, bytes }` | Measured. `bytes: 0` is present and empty, and reads as empty content — an image included | Yes |
| `{ type }` | Listed but not sized: a Linux target with no semantic format (`TARGETS`, `TIMESTAMP`, custom MIME types — never converted, since `DELETE` and `MULTIPLE` have side effects), or a Windows object that is not a string, byte array, stream, or FileDrop list (a `Bitmap`) | Yes, when it maps to a format |
| `{ type, measurementFailed: true }` | Listed, but its data was nil (macOS: a declared type never set), null or threw (Windows `GetData`), was not a string under a Windows text or RTF format (those reads take only strings), held a Windows FileDrop list with no listable path, or failed to read (Linux) | No — `clipboard_read` cannot return it |

A `files` type is the one measured entry that does not always make its format available: macOS `public.file-url` and Linux `text/uri-list` do so only when they name a local path a `files` read can list, and `bytes` is that representation's raw size, not the length of the joined paths (a Windows FileDrop entry is sized as the joined paths).

An image read takes the first image representation that yields PNG bytes, skipping zero-length and undecodable ones, and returns the empty image success only when every listed one is zero-length. On Windows a registered `PNG` format that `System.Drawing` decodes is returned as-is, with the decoded dimensions, before `GetImage()` is tried, since `GetImage()` answers only from `Bitmap` data (which Windows synthesizes from `DeviceIndependentBitmap` / `Format17`, never from `PNG`).

**Classified helper outcomes.** Each backend maps its helper's result onto one of five categories, thrown as a typed sentinel (`clipboardOutcome()` / `isClipboardOutcome()` in `types.ts`); the tools branch on the category and never read message text. Unrecognized helper failures stay ordinary errors.

| Category | Tool reason | Linux X11 (`xclip` 0.13 / git builds) | Linux Wayland (`wl-clipboard` ≤ 2.1 / ≥ 2.2) | macOS / Windows |
|:---|:---|:---|:---|:---|
| `empty` | `format_unavailable` | `Error: target TARGETS not available` / `There is no owner for the CLIPBOARD selection` | `No selection` / `Nothing is copied` | — |
| `format_unavailable` | `format_unavailable` | type absent from `TARGETS`; a race after listing: `Error: target <T> not available` / `cannot convert CLIPBOARD selection to target '<T>'` | type absent from `--list-types`; after listing: `No suitable type of content copied` / `Clipboard content is not available as requested type …` | helper reports the representation absent |
| `representation_changed` | `representation_changed` | — | — | macOS: the two `changeCount` samples differ; Windows: the two `HTML Format` calls hash differently |
| `clipboard_unavailable` | `clipboard_unavailable` | `xclip`/`xsel` `ENOENT`; `Can't open display` | `wl-paste`/`wl-copy` `ENOENT`; `Failed to connect to a Wayland server` | Windows `powershell.exe` `ENOENT` |
| `clipboard_timeout` | `clipboard_timeout` | 20 s call deadline exceeded while waiting on selection owner or helper | 20 s call deadline exceeded while waiting on selection owner or helper | 20 s call deadline exceeded; write/clear timeouts carry any safe captured `previousContent` |

A `clipboard_unavailable` sentinel carries a backend-specific recovery hint — the install command, or the session variable (`DISPLAY`, `WAYLAND_DISPLAY`) to fix — which the tools put on the wire as `data.recovery.hint`. A `clipboard_timeout` sentinel is declared `retryable: true` on all three tools.

A macOS or Windows read helper whose output is neither a well-formed `{ present, total, contentBase64, revision }` envelope nor the `{ changed: true }` a macOS script prints for a mid-read change fails as a SerializationError (-32070) from `parseRangedReadEnvelope()` — never a `ValidationError`, which would blame the caller's input, and never `format_unavailable`. Optional fields validated on the envelope are `encoding` (`'utf-8' | 'base64'`, required on raw reads), `confidential` (`boolean`), `width`/`height` (`number`), and non-negative integer `itemCount` / `omittedPaths` (a macOS envelope must carry `itemCount`). The error carries no helper output, since that output can hold clipboard bytes.

**Backend selection at startup:**
1. Check `process.platform`
2. For Linux: check `$WAYLAND_DISPLAY` (Wayland) vs `$DISPLAY` (X11)
3. Verify the required CLI tool with the platform-native PATH probe (`which` on Linux, `where.exe` on Windows)
4. If tool not found → startup error with install guidance

The service is thin: no retries (clipboard ops are local and near-instant), no HTTP resilience. Its job is to encapsulate platform detection, subprocess spawning, per-call deadlines (`20 s` total, `5 s` pre-write capture budget) and `ctx.signal` cancellation, confidential-marker handling, PNG downscaling (`png-scale.ts`), and format conversion.

---

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| `CLIPBOARD_READ_ONLY` | No | Serve the clipboard read-only: `clipboard_write` is absent from `tools/list` and uncallable, but listed as disabled in the server manifest, landing page, and startup log. Accepts `true/false/1/0/yes/no/on/off`; an unrecognized value stops startup with the configuration-error banner, no stack trace. Default `false`. |

No API keys are needed. The platform is detected at startup via `process.platform`.

---

## Implementation Order

1. `ClipboardService` — platform guard; reads, writes, and inspection via JXA subprocess
2. `clipboard_inspect` — safest, read-only, good smoke test for service layer
3. `clipboard_read` — adds format routing and image path; depends on service
4. `clipboard_write` — adds write path; most risk (destructive)

Each step is independently testable.

---

## Design Decisions

### Three tools, not one

`inspect` + `read` + `write` rather than a unified `clipboard` tool with a `mode` enum. The operations have fundamentally different risk profiles (`readOnlyHint` vs `destructiveHint`), different output shapes (metadata vs content vs void), and different call frequency. Splitting them lets MCP clients apply the right permissions and approval flows automatically.

### `auto` format priority: files > image > html > rtf > text

An agent that wants "what did I copy?" should get the richest explicitly-set type. Images and HTML carry information that plain text silently loses. The priority is based on information density, not frequency — text is the most common, but `auto` returning text when the user just copied a rich table from a browser would be a silent downgrade. Files rank first so a file-manager copy resolves to its paths rather than the icon image it publishes beside them.

`auto` reads the listed formats in that order and moves on only when a read reports its format absent (`format_unavailable`) — the case of an image listed with bytes no decoder accepts, or a macOS flat RTFD that does not convert. Any other failure (`representation_changed`, `clipboard_unavailable`, `clipboard_timeout`, `content_too_large`) ends the call, and a `representationId` continuation is compared against the format actually read.

**Critical distinction**: use `pb.types` rather than `availableTypeFromArray` for format detection. `availableTypeFromArray` claims types the pasteboard cannot actually supply (a text clipboard returns `true` for a PNG availability check), and `pb.stringForType($.NSPasteboardTypeHTML)` returns null for plain-text clipboards despite it claiming HTML is available. `pb.types` lists the types the owner declared plus the translations AppKit can supply — `public.tiff` beside a `public.png`, `public.utf8-plain-text` beside `public.utf16-plain-text` or `public.rtf` — and a declared type can have nil data (`pbcopy` of RTF-header input leaves `public.utf8-plain-text` declared and unset). Inspection therefore reads `dataForType` for every listed type and reports nil as `measurementFailed`, which does not make the format available.

### Image output: always PNG

macOS copies images as TIFF internally. The tool always returns PNG (converting TIFF via `NSBitmapImageRep.imageRepWithData` + `representationUsingTypeProperties(NSBitmapImageFileTypePNG, {})`). Verified working. PNG is the only practical base64-over-JSON image format — TIFF is a container format most downstream consumers don't handle.

### Files: paths only

`files` is the absolute local paths of copied files, one per line (LF, no trailing newline), as UTF-8. They are paths on the machine the server runs on, and the server never opens, stats, or reads a file: the format is a reference, not the contents.

| Platform | Source | Skipped |
|:---------|:-------|:--------|
| macOS | Each item's `public.file-url`, parsed as an `NSURL` and taken as its `path` (a file reference URL resolves to the file's path) | A value that is not a `file:` URL or names a host other than `localhost`. `NSFilenamesPboardType` is not read: it is deprecated, and AppKit translates it into one `public.file-url` item per path |
| Linux | `text/uri-list` (RFC 2483), via `uri-list.ts`: `file:` URIs with an empty or `localhost` host, percent-decoded byte by byte | Comments (`#`), every other scheme and host, and a path whose bytes are not UTF-8 |
| Windows | The FileDrop list (`GetDataObject().GetData(DataFormats.FileDrop, false)`), in list order | — |

A path holding a line break (and on Linux a path whose bytes are not UTF-8) cannot be listed one per line as UTF-8 text, so it is left out and counted; the read's `notice` reports the count. When no path can be listed, the clipboard has no `files` format: inspection does not list it, `auto` moves on to the next format, and a `files` read fails `format_unavailable`. On macOS each item is read for its own `file:` URL rather than through `readObjectsForClasses:`, which trusts any `public.file-url` string and returns a web URL's path (`/y` for `https://example.com/y`) as a file. The text shares the 512KB text limit and `offset`/`limit` paging.

### Items: `itemCount` and `item`

A macOS pasteboard can hold several items (images multi-selected in Photos, files copied in Finder), each with its own types; Linux and Windows clipboards hold one. Both tools report `itemCount` (0 when the clipboard is empty), and `clipboard_read` takes an optional 0-based `item` that reads one item alone, with every format, `auto` included. `availableFormats` covers every item, so a format can be listed that one item lacks.

Without `item`, a read of several items draws on them by format, and the notice says which:

| Format | Without `item` |
|:-------|:---------------|
| `html` | The first item that has it |
| `image` | The first item holding `public.png`, else the first holding `public.tiff` (AppKit converts JPEG, HEIC, GIF, and the like to it across the pasteboard), else PICT — so not always the first item holding an image |
| `text` | Every item's text, joined by AppKit |
| `rtf` | One RTF document AppKit builds from every item it can render as RTF — text and HTML items included |
| `files` | Every item's paths, in item order |

A read of one item has no pasteboard-wide TIFF conversion, so an image read of one item also tries that item's own types `NSImage` reads (JPEG, HEIC, GIF), after PNG, TIFF, and PICT; a type `NSBitmapImageRep` cannot decode (PDF) stays unreadable.

An `item` at or past `itemCount` fails `format_unavailable`, before any read under `auto`. The item is part of the `representationId` token, so a continuation that changes it fails `representation_changed`.

### HTML write: platform-dependent representations

On macOS and Windows, HTML writes publish both HTML and an auto-generated, tag-stripped plain-text fallback. This matches browser clipboard behavior and gives plain-text-only paste targets a usable representation. `src/services/clipboard/html-to-text.ts` renders it in one linear pass, following the HTML Standard's `innerText` rules with each element's `display` taken from the user-agent stylesheet by tag name (no CSS is evaluated):

- Block elements and `<br>` produce line breaks (`<p>` two), merged where adjacent and dropped at either end.
- A table row goes on its own line, with a tab before every cell (`td` or `th`) but the row's first; `dt`, `dd`, and `hr` break lines like any other block, so they never run together.
- `<pre>` keeps its whitespace; elsewhere whitespace collapses to one space, dropped beside a line break or tab.
- `xmp` and `plaintext` content is kept verbatim in its own block (`xmp` to its end tag, `plaintext` to the end of input); `script`, `style`, `title`, `textarea`, `noscript`, `iframe`, `noembed`, and `noframes` content is dropped. List markers and numbering are not generated.
- Comments are dropped, including the abrupt `<!-->` and `<!--->` closes and the `--!>` end. So are the bogus comments the tokenizer makes of `<?…>`, `<!x…>` (`<!DOCTYPE …>` among them), `</ x>`, `</>`, `<![CDATA[…]]>`, and Word's `<![if …]>`, each ending at its first `>`. A `<` followed by an ASCII letter is always a tag, and input that ends inside a tag drops it. Character references are decoded once per text run in O(n) time: all 2,231 WHATWG HTML Standard named character references (case-sensitive, longest-match, multi-codepoint expansions such as `&NotEqualTilde;` and `&ThickSpace;`, and data-state legacy no-semicolon rules via `entities`'s `HtmlEntityDecoder` in `DecodingMode.Legacy`) plus semicolon-terminated decimal (`&#169;`) and hexadecimal (`&#xA9;`, `&#XA9;`) numeric references (emitting surrogate pairs for astral code points, and passing NUL, lone surrogates, values above `U+10FFFF`, and non-semicolon numeric references through as written). Output uses LF.

On macOS, AppKit (`NSAttributedString`, `NSTextView`) decodes undeclared `public.html` bytes as Windows-1252. `prepareMacosHtml()` in `macos-backend.ts` therefore prefixes non-ASCII HTML with `<meta charset="utf-8">` unless the input is ASCII-only, starts with a UTF-8 BOM (`U+FEFF`, which AppKit honors over `<meta>`), or already opens (after optional ASCII whitespace) with a closed `<meta ...>` tag declaring `charset="utf-8"` or `http-equiv="content-type"` with `content="...; charset=utf-8"` (parsed in a single linear pass). `clipboard_write`'s returned `byteSize` remains the caller's input byte length; a subsequent `html` read-back reflects the stored prefix.

On Linux the command-line helpers carry exactly one payload per owner, so there is no stripped fallback and a plain-text paste can receive the raw markup:

- **Wayland:** `wl-copy -t text/html` offers the same bytes under `text/html` plus `text/plain`, `text/plain;charset=utf-8`, `TEXT`, `STRING`, and `UTF8_STRING` (upstream `wl-copy` adds those aliases to every textual type). `clipboard_inspect` then lists both `html` and `text`, and a `text` read returns the markup.
- **X11:** `xclip -t text/html` advertises only `TARGETS` and `text/html`, so `clipboard_inspect` lists `html` alone and a `text` read fails `format_unavailable` — but `xclip` answers a request for any other target (`UTF8_STRING`, `STRING`, …) with the same markup, labelled `text/html`. A plain-text requester that accepts that reply gets the markup (`xclip -o -t UTF8_STRING` does); one that checks the reply type gets nothing (`xsel -o` returns an empty string).

Publishing a stripped fallback on Linux would need a helper that can own several representations at once.

### macOS: JXA reads raw bytes, one stdin-fed JXA script writes

JXA via `osascript -l JavaScript` handles inspection, every read, clear, and every write. Text, HTML, and RTF are ranged `dataForType` reads: HTML from `public.html`, text from the first non-nil of `public.utf8-plain-text` and `public.plain-text` (AppKit translates UTF-16 plain text into the former, not the latter), RTF from `public.rtf`. Nil data is `format_unavailable`, so a text read needs no inspection first. Each read script takes the selected item as an `osascript` argument, never as script text.

RTF has one exception to raw bytes. With no non-empty `public.rtf`, a non-empty `com.apple.flat-rtfd` — a binary package, not RTF markup — is converted to RTF through `NSAttributedString`, keeping the text and its styling and dropping the attachments RTF cannot carry. That is the one RTF read not returned byte for byte, and its `totalByteSize` is the converted RTF's, not the inspected flat RTFD's. An RTFD that does not decode leaves the read `format_unavailable`, or an empty success when a zero-length `public.rtf` is listed.

Reads never decode through NSString. `stringForType` — and `pbpaste`, which decodes the same way — consumes a leading byte-order mark, so the bytes returned would disagree with the size `clipboard_inspect` measured; `pbpaste` also falls back to EPS or RTF when no plain text is present. Raw bytes keep the BOM, and a non-UTF-8 payload comes back as-is, as it does on Linux.

Writes do not use `pbcopy`: it re-types input that begins with an RTF (`{\rtf`) or EPS (`%!PS-Adobe-2.0 EPSF-2.0`) header as that type, so a literal text write could leave no text representation, and it has no flag to turn that off. The JXA writer publishes text with `setStringForType` as `public.utf8-plain-text` whatever its leading bytes.

### Writes: fixed script, constant argv, payload on stdin (macOS and Windows)

Every macOS and Windows write runs one static script — `JXA_WRITE` / `PS_WRITE` — with the same argv for every payload. The payload goes on stdin as a JSON envelope of base64 UTF-8 fields, `{ "text": …, "html"?: … }`, which the script parses as data (JXA `NSFileHandle.fileHandleWithStandardInput`, PowerShell `[Console]::OpenStandardInput()` + `ConvertFrom-Json`). Each script checks every pasteboard/clipboard set and exits non-zero on failure, which the backend reports as an error.

Why: embedding the payload in the command line capped writes far below the 1 MiB contract — macOS `ARG_MAX` (1 MiB, shared with the environment) failed HTML writes above ~390 KB with `E2BIG`, and Windows' 32,767-character command line would fail text above ~24 KB and HTML above ~12 KB. Stdin has no such limit, and payload bytes never reach script source, so there is nothing to escape. Rejected: a temp file (lifecycle and permissions for no gain over stdin) and PowerShell `-EncodedCommand` (still argv).

### Windows HTML: CF_HTML is TypeScript's job; PowerShell only moves bytes

Windows stores HTML as CF_HTML (`HTML Format`): a UTF-8 header of `Name:Value` lines whose `StartHTML`/`EndHTML`/`StartFragment`/`EndFragment` values are byte offsets into the data. `src/services/clipboard/cf-html.ts` builds and parses it.

- **Write.** `buildCfHtml()` wraps the HTML in `Version:0.9` plus fixed-width zero-padded offsets and a minimal `<html><body>` context. `PS_WRITE` stores the envelope as a `MemoryStream`, which WinForms copies verbatim (a string `SetData(DataFormats.Html, …)` stores raw UTF-8 with no header). The tag-stripped fallback goes out as `UnicodeText`; `DataFormats.Text` would encode it in the ANSI code page and drop characters such as `😀`.
- **Read.** The read script returns the representation's total size, the offset past its trailing NUL padding, a SHA-256 of every byte, a 64 KiB prefix, and the raw byte window TypeScript asks for — no CF_HTML parsing. `parseCfHtmlHeader()` validates the header (CRLF/LF/CR line endings, zero-padded offsets, `StartHTML:-1`/`EndHTML:-1`, optional selection offsets) and resolves `[StartFragment, EndFragment)`; `totalByteSize`, `offset`, and `limit` apply to that fragment. A window inside the prefix takes one helper call; a window beyond it takes a second, and the read fails with `representation_changed` if the two calls report different hashes — the clipboard changed in between. The hash is also the read's revision (see [Chunked reads](#chunked-reads-representationid)). Node holds at most prefix plus window. A malformed header fails with a SerializationError naming the field; header text is never returned as HTML. A payload with no `Version:` header is returned whole, minus trailing NULs.
- **Why the fragment.** It is what macOS (`public.html`) and Linux (`text/html`) expose, and it round-trips `clipboard_write` exactly. Context-only material (e.g. a `<head><style>` block a producer places before the fragment) is not returned.

### Chunked reads: `representationId`

Every successful `clipboard_read` returns `representationId`, where each backend derives the revision in the same pass that produces the slice:

- Semantic read: `<format>:<revision>` (or `<format>#<item>:<revision>` when `item` was passed)
- Scaled image read (`maxDimension` passed): `image@<maxDimension>:<revision>` (or `image#<item>@<maxDimension>:<revision>`)
- Raw platform type read (`type` passed): `raw:<base64url(type)>:<revision>` (or `raw#<item>:<base64url(type)>:<revision>`)

| Read path | Revision |
|:--|:--|
| `xclip` (X11), `wl-paste` (Wayland) | base64url SHA-256 of the full representation, hashed in Node over the stream the window is cut from (`collectHashedByteWindow` / `collectHashedRawByteWindow`) |
| PowerShell (Windows) | base64 SHA-256 computed in the helper over the bytes it already holds; `HTML Format` uses the hash its read already returns |
| JXA (macOS) | `NSPasteboard.changeCount`, sampled before the data access and again after it in the same run |

A caller passes the previous slice's token back as `representationId`; a different current token fails the call with `representation_changed` (`Conflict`) before any bytes or image block leave the handler. A change caught inside one read — the two `changeCount` samples differ, or the two Windows `HTML Format` calls hash differently — fails with the same reason. A clipboard emptied, or no longer holding the format or type, between slices still fails `format_unavailable`, since presence is checked before identity.

- **Why the format, item, `maxDimension`, and `type` are in the token.** An `auto` continuation that resolves to a different format, or a continuation that changes `item`, `maxDimension`, or `type`, must conflict even when the source bytes are identical.
- **Why hash or `changeCount`, not re-inspection or a platform sequence number.** Re-inspecting sizes misses same-size replacements and adds a race. Windows `GetClipboardSequenceNumber` returns 0 without clipboard access and lags delayed rendering, an `xclip`-owned X11 selection answers `TIMESTAMP` with its payload, and Wayland exposes no generation value. Every hashing path already streams or holds the whole representation on every slice, so hashing adds CPU proportional to the size and no helper call or I/O.
- **Known false positive.** On macOS a producer that re-publishes identical content still bumps `changeCount`, so the continuation conflicts; restarting at offset 0 recovers.

### Image downscaling: `maxDimension`

`src/services/clipboard/png-scale.ts` downscales clipboard PNGs in Node/Bun via `fast-png` when a caller passes `maxDimension` (longest edge in pixels, integer ≥ 1) on an `image` read (ignored on non-image and raw reads):

- **Pre-decode guards.** `scalePngToMaxDimension()` checks byte length and reads `IHDR` dimensions via `readPngDimensions()` before decoding. Zero-byte buffers pass through untouched with no dimensions; images already within `maxDimension` return original bytes untouched (never enlarges, no notice); buffers over 64 MiB (`MAX_SCALE_SOURCE_BYTES`) or requiring scaling above 64,000,000 pixels (`MAX_SCALE_SOURCE_PIXELS`) throw `content_too_large` with cap-specific recovery hints (`scaleCap: 'source_bytes' | 'source_pixels'`); invalid PNG headers or decode errors throw `format_unavailable`.
- **Full color-type normalization and premultiplied-alpha box averaging.** Decoded images of any PNG bit depth or color type (1/2/4/8/16-bit grayscale, 8/16-bit gray-alpha and RGB/RGBA, indexed palettes via `convertIndexedToRgb`, with `tRNS` transparency expanded into an explicit alpha channel) normalize to tightly packed 8-bit 1–4 channel buffers. `downscaleBox()` performs area/box averaging, weighting color channels on alpha-bearing images (`channels === 2 | 4`) by `area * alpha` (premultiplied alpha) so transparent edges do not bleed dark fringes into adjacent opaque pixels.
- **Color-profile preservation.** Verbatim pre-`IDAT` color chunks (`cICP`, `iCCP`, `sRGB`, `cHRM`, `gAMA` — length, type, data, and CRC) are extracted from the source PNG and spliced right after the re-encoded `IHDR` in source order.
- **Size limit, slicing, and notice.** After scaling, the standard 5 MiB image limit (or `offset`/`limit` slicing) applies to the resulting PNG; if a whole read still exceeds 5 MiB, `content_too_large` (`scaleCap: 'scaled_bytes'` when downscaled, or `scaleCap: 'unscaled_bytes'` when the source was already within `maxDimension`) directs the caller to a smaller `maxDimension` or slicing. When scaling occurred, `enrichment.notice` reports `Image scaled from W×H to W'×H'`.

### Raw platform type reads: `clipboard_read({ type })`

Passing `type` (an exact identifier from `clipboard_inspect`'s `rawTypes[].type`, with `format` omitted or `"auto"`) reads a representation that does not map to a semantic format (such as `org.chromium.source-url`, `public.vcard`, or Linux `image/jpeg`), returning `format: "raw"` with `type` and `encoding: "utf-8" | "base64"`. Combining `type` with an explicit `format` other than `"auto"` fails validation.

- **Platform safety and exact membership.** Every backend avoids interpolating `type` into shell or script source: macOS rejects NUL bytes in `type` as `format_unavailable`, passes `['--', type, ...]` to `osascript` `run(argv)`, and verifies membership in `src.types`; Windows sends `{ "type": ... }` on stdin JSON, verifies exact case-sensitive membership via `GetFormats($false) -ccontains`, and reads `string`, `byte[]`, `MemoryStream`, or `Stream` (other .NET objects report absent); Linux refuses the five ICCCM selection protocol control targets (`DELETE`, `INSERT_PROPERTY`, `INSERT_SELECTION`, `MULTIPLE`, `SAVE_TARGETS`) with `ValidationError` before spawning any helper and verifies exact membership in `listTypes()`.
- **Full-payload encoding detection.** `encoding` is `'utf-8'` iff every byte of the full representation is valid UTF-8 with no NUL bytes (zero-byte values included), else `'base64'`, decided before slicing so every slice of a value carries the same encoding. Linux computes SHA-256 and fatal streaming UTF-8/NUL validation in O(1) memory (`collectHashedRawByteWindow`); macOS and Windows validate over the full buffer in-helper before slicing.
- **Paging and limits.** Raw reads share the 512 KiB read limit (`SIZE_LIMITS.READ_TEXT`). UTF-8 raw slices trim to codepoint boundaries; base64 raw slices are untrimmed raw byte chunks. `representationId` uses `raw:<base64url(type)>:<revision>` (or `raw#<item>:<base64url(type)>:<revision>`), keeping type names collision-free and Markdown-safe.

### Confidential clipboard markers

Password managers mark sensitive clipboard items with platform-specific types. Both read and write paths honor them:

| Platform | Marker | Check |
|:---|:---|:---|
| macOS | `org.nspasteboard.ConcealedType` | Presence in `src.types` (checked in the same JXA read call, and in `listTypes()` before writes) |
| Windows | `ExcludeClipboardContentFromMonitorProcessing` or `CanIncludeInClipboardHistory` | Presence of the exclude marker, or DWORD `0` on `CanIncludeInClipboardHistory` (fail-closed on null, throw, `< 4` bytes, or unrecognized type; non-zero DWORD is not confidential). Checked in the same PowerShell read call via `PS_CHECK_CONFIDENTIAL`; the exclude marker also short-circuits in `listTypes()` |
| Linux (X11 / Wayland) | `x-kde-passwordManagerHint` | Exact bytes equal UTF-8 `"secret"` in a 64-byte bounded read (fail-closed if listed and unreadable). On write/clear, `capturePrior()` double-lists types (before and after reading prior text) to catch a password manager taking ownership mid-capture; if the post-read listing fails, `previousContent` is omitted without falsely claiming confidentiality |

On `clipboard_read`, confidential content is returned as requested with `enrichment.notice` stating `'The clipboard content was marked confidential by its source.'`. On `clipboard_write` and `clear`, confidential prior text is omitted from `previousContent` and reported in `enrichment.notice` (`'The replaced text was marked confidential by its source and is not returned.'`).

### Pre-write format inventory and loss notices

Before mutating the clipboard, `capturePrior()` calls `ClipboardBackend.listTypes()` — a metadata-only listing that reads no payloads — and classifies the listed identifiers into `previousFormats` (in `FORMAT_PRIORITY` order). It skips reading prior plain text when `'text'` is absent or the listing already proves confidentiality. On Linux (X11 and Wayland/XWayland), the seven ICCCM protocol/metadata targets (`TARGETS`, `TIMESTAMP`, `MULTIPLE`, `SAVE_TARGETS`, `DELETE`, `INSERT_PROPERTY`, `INSERT_SELECTION`) are excluded when deciding whether an empty `previousFormats` still held non-standard user content (`priorHadUnrecognizedTypes`). Zero-byte prior plain text marks `priorTextEmpty` so `clipboard_write` does not warn that user text was lost.

`clipboard_write` returns `previousFormats` on the output schema and composes a single `enrichment.notice` whenever prior text was omitted as confidential, pre-write capture timed out, or the mutation replaced semantic formats or non-standard clipboard types not captured in `previousContent`.

### Call deadlines, cancellation, and hung owners

Clipboard reads and writes talk to whatever desktop application currently owns the selection, which may be frozen or unresponsive.

- **Per-call deadline (`CALL_TIMEOUT_MS = 20_000`).** Every `inspect`, `read`, `readRaw`, `write`, and `clear` runs under a 20 s deadline. `ClipboardService.withCallDeadline()` shares one 20 s budget across multi-step tool flows (such as `clipboard_read`'s `auto` mode inspecting and trying formats in priority order). Deadline expiry surfaces as `clipboard_timeout` (`JsonRpcErrorCode.Timeout`, `retryable: true`); on write/clear timeout it includes any safe captured `previousContent` in error data.
- **Pre-write sub-budget (`PRE_WRITE_TIMEOUT_MS = 5_000`).** `capturePrior()` reserves at most 5 s of the 20 s call deadline so a hung selection owner cannot block `clipboard_write` or `clear` from replacing it. When only the 5 s sub-budget expires, the mutation proceeds without `previousContent` and reports the timeout in `enrichment.notice`.
- **Caller cancellation (`ctx.signal`).** Aborts reads, inspects, and pre-write capture immediately, rethrowing `AbortError` (never misclassified as `clipboard_timeout`). During the final write/clear mutation, `ctx.signal` is checked before spawning and not attached to the mutation subprocess itself, so a client disconnect cannot kill a write mid-flight; the mutation remains bounded by the 20 s call deadline.
- **Child termination and daemon safety (`attachAbortKill`).** On abort or deadline expiry, `attachAbortKill()` sends `SIGTERM` to `child.pid` alone (never a process group), arms an `unref()`'d `SIGKILL` timer after `KILL_GRACE_MS` (200 ms) cleared on `exit`/`close`, destroys open stdio pipes, and detaches its listener on every settlement path so settled background `xclip` and `wl-copy` selection owners are never killed later.

### Image slices are byte chunks

An image read attaches an `image/png` block to `content[]` only when the response holds the whole, non-empty representation (`byteSize === totalByteSize > 0`). A partial slice — first, middle, or final — is a PNG byte chunk that no decoder should see as a picture, so it attaches no block: `format()` renders its byte range, its base64 in a fenced block, and the instruction to base64-decode each chunk separately and concatenate the bytes in offset order. `structuredContent.content` is the same base64 either way.

## Tool Contracts

### `clipboard_read`

```ts
input: z.object({
  format: z.enum(['text', 'html', 'rtf', 'image', 'files', 'auto'])
    .default('auto')
    .describe('Format to return. "auto" returns the richest format explicitly present on the clipboard (priority: files > image > html > rtf > text), moving on to the next one when a listed format cannot be read. "files" returns the absolute paths of copied files, one per line — paths on the machine this server runs on, which the server never opens. "image" returns base64-encoded PNG data, with pixel dimensions whenever the capture carries a readable PNG header. "html" returns raw HTML source as copied from a browser. "rtf" returns raw RTF markup. "text" returns plain text. Omit or leave "auto" when passing type.'),
  type: z.string().optional()
    .describe('Exact raw platform type identifier from clipboard_inspect rawTypes[].type (e.g. "org.chromium.source-url", "public.vcard"). Returns format "raw" with encoding "utf-8" or "base64". Cannot be combined with an explicit format other than "auto".'),
  maxDimension: z.number().int().min(1).optional()
    .describe('Maximum longest edge in pixels for an "image" read. Downscales larger PNGs preserving aspect ratio and color profile (never enlarges); ignored on non-image and raw reads. Pass the same value on every continuation slice.'),
  item: z.number().int().min(0).optional()
    .describe('0-based index of one clipboard item to read alone, below itemCount. Omit to read the clipboard as a whole; pass the same item with every continuation.'),
  offset: z.number().int().min(0).optional()
    .describe('Byte offset to start the slice at; pass the previous nextOffset to continue.'),
  limit: z.number().int().min(4).optional()
    .describe('Maximum bytes in this slice, clamped to the format size limit (512KB text/HTML/RTF/files/raw, 5MB image); offset alone reads up to that limit.'),
  representationId: z.string().optional()
    .describe("The previous slice's representationId; a different current value fails with representation_changed."),
})

output: z.object({
  format: z.enum(['text', 'html', 'rtf', 'image', 'files', 'raw'])
    .describe('The format actually returned ("raw" when reading by type).'),
  type: z.string().optional()
    .describe('Exact platform type identifier read. Present only when format is "raw".'),
  encoding: z.enum(['utf-8', 'base64']).optional()
    .describe('Content encoding for a "raw" read: "utf-8" when the full representation is valid UTF-8 with no NUL bytes, else "base64". Present only when format is "raw".'),
  content: z.string()
    .describe('Clipboard contents. For "files", absolute paths on the machine this server runs on, one per line. For "image", base64-encoded PNG data; a partial image slice is a PNG byte chunk, not a standalone image. For "raw", UTF-8 text or base64 bytes per encoding.'),
  width: z.number().int().optional()
    .describe('Image width in pixels, when the dimensions could be determined.'),
  height: z.number().int().optional()
    .describe('Image height in pixels, when the dimensions could be determined.'),
  byteSize: z.number().int()
    .describe('Size of the content returned in this response, in bytes.'),
  totalByteSize: z.number().int()
    .describe('Total byte size of the full representation.'),
  complete: z.boolean()
    .describe('True when this response reaches the end of the representation.'),
  nextOffset: z.number().int().optional()
    .describe('Offset to continue from. Absent once complete is true.'),
  representationId: z.string()
    .describe('Opaque token for the value, format, item, maxDimension, or type this response was cut from; equal across full and sliced reads of an unchanged value.'),
  itemCount: z.number().int()
    .describe('Number of items on the clipboard: several are possible on macOS, while Linux and Windows clipboards hold one.'),
})

enrichment: {
  notice: z.string().optional()
    .describe('Present when the clipboard content was marked confidential by its source, when an image was downscaled via maxDimension, when a read with no item drew on a multi-item clipboard, or when a "files" read omitted unlistable paths.'),
}

errors: [
  {
    reason: 'format_unavailable',
    code: JsonRpcErrorCode.NotFound,
    when: 'Requested format or raw type is not present on the clipboard (or on the requested item), item is at or past the last clipboard item, or the clipboard is empty',
    recovery: 'Call clipboard_inspect to see available formats, rawTypes, and itemCount, then retry with a supported format, type, "auto", or an item below itemCount.',
  },
  {
    reason: 'content_too_large',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Clipboard content exceeds size limit (512KB text/HTML/RTF/files/raw, 5MB image) with no offset/limit, or an image read with maxDimension exceeds the 64 MiB or 64,000,000-pixel scaling source limit',
    data: { bytes: number, limit?: number, pixels?: number, pixelLimit?: number, format: string },
    recovery: 'For an image, retry with maxDimension (e.g. 1568) to downscale it into the 5MB limit. Otherwise retry with offset: 0 and a limit at or under the format size limit, then follow nextOffset until complete is true — or request a smaller format. Cap-specific overrides guide recovery when scaling source limits or scaled size are exceeded.',
  },
  {
    reason: 'representation_changed',
    code: JsonRpcErrorCode.Conflict,
    when: 'representationId was passed and the value being read now has a different one (another application copied, "auto" resolved to a different format, or item/maxDimension/type differs from the earlier read), or the clipboard changed during this read',
    data: { requestedFormat?: string, requestedType?: string, platform?: string },
    recovery: 'The value being read is not the one the earlier slices came from: another application copied after an earlier slice or during this call, or this continuation named a different format, item, maxDimension, or type. Discard the bytes read so far and restart at offset 0 without representationId, passing the same item, maxDimension, and type on every slice.',
  },
  {
    reason: 'clipboard_unavailable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'The platform clipboard helper is missing from PATH, or it cannot reach the desktop session (no display or compositor)',
    data: { platform: string },  // data.recovery.hint is the backend's specific install command or session variable
    recovery: 'Install the clipboard helper (Linux X11: apt install xclip; Wayland: apt install wl-clipboard; Windows: PowerShell 5.1+), or run the server inside the desktop session so DISPLAY or WAYLAND_DISPLAY names a live display, then retry.',
  },
  {
    reason: 'inspect_unreadable',
    code: JsonRpcErrorCode.SerializationError,
    when: 'Format "auto" inspects the clipboard first, and the platform clipboard helper returned a type listing this server could not read',
    data: { platform: string },  // never the helper output
    recovery: 'Retry clipboard_read with an explicit format (text, html, rtf, image, or files) or raw type, which reads without that inspection; if it fails too, copy the content afresh.',
  },
  {
    reason: 'clipboard_timeout',
    code: JsonRpcErrorCode.Timeout,
    retryable: true,
    when: 'The application owning the clipboard did not respond before the 20-second deadline',
    data: { platform: string },
    recovery: 'The application owning the clipboard did not respond in time. Copy the content again from the source application, or replace the clipboard with clipboard_write, then retry.',
  },
]

annotations: { readOnlyHint: true, openWorldHint: false }
```

### `clipboard_write`

```ts
input: z.object({
  content: z.string().optional()
    .describe('Content to write to the clipboard. Required unless clear: true, which takes no content.'),
  format: z.enum(['text', 'html'])
    .default('text')
    .describe('Format of the content. "text" writes plain text. "html" writes HTML; on macOS and Windows it also publishes an auto-generated, tag-stripped plain-text fallback that keeps line breaks and separates table cells with tabs, but drops list markers and numbering. On macOS, non-ASCII HTML without a leading UTF-8 BOM or opening UTF-8 <meta> tag is prefixed with <meta charset="utf-8">, so an html read-back can carry that prefix. On Linux there is no stripped fallback: Wayland also offers the markup under the plain-text types, and X11 hands the same markup to a plain-text request. Ignored when clear is true.'),
  clear: z.boolean()
    .default(false)
    .describe('Set true to clear the clipboard instead of writing. Cannot be combined with content.'),
})
  // exactly one of a non-empty content or clear: true

output: z.object({
  format: z.enum(['text', 'html']).optional()
    .describe('Format written. Absent when this call cleared the clipboard.'),
  byteSize: z.number().int()
    .describe('Byte size of the written content. Zero when the clipboard was cleared.'),
  cleared: z.boolean().optional()
    .describe('True when this call cleared the clipboard instead of writing content.'),
  previousContent: z.string().optional()
    .describe('Plain-text content on the clipboard before this write or clear, if any and within size limits. Absent if empty, no text, marked confidential by its source, over the read limit, or pre-write capture timed out.'),
  previousFormats: z.array(z.enum(['text', 'html', 'rtf', 'image', 'files'])).optional()
    .describe('Semantic formats present on the clipboard immediately before this write or clear, in priority order (text, rtf, html, image, files). Empty when no recognized format was present; absent if prior types could not be listed.'),
})

enrichment: {
  notice: z.string().optional()
    .describe('Present when prior text was marked confidential and omitted, when prior contents could not be read before the pre-write deadline, or when the write or clear replaced formats or non-standard clipboard types not captured in previousContent.'),
}

errors: [
  {
    reason: 'content_too_large',
    code: JsonRpcErrorCode.ValidationError,
    when: 'Write content exceeds the 1MB size limit',
    data: { bytes: number, limit: number },
    recovery: 'Content is too large to write to the clipboard. Truncate or summarize before writing.',
  },
  {
    reason: 'clipboard_unavailable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'The platform clipboard helper is missing from PATH, or it cannot reach the desktop session (no display or compositor)',
    recovery: 'Install the clipboard helper (Linux X11: apt install xclip, plus xsel for clear; Wayland: apt install wl-clipboard; Windows: PowerShell 5.1+), or run the server inside the desktop session so DISPLAY or WAYLAND_DISPLAY names a live display, then retry.',
  },
  {
    reason: 'clipboard_timeout',
    code: JsonRpcErrorCode.Timeout,
    retryable: true,
    when: 'Writing to or clearing the clipboard did not complete before the 20-second deadline',
    data: { platform: string, previousContent?: string },
    recovery: 'The clipboard did not respond in time and may be empty or partly written. Copy the content again from the source application, or replace the clipboard with clipboard_write, then retry.',
  },
]

annotations: { destructiveHint: true, openWorldHint: false }
// Note: no elicit guard — clipboard write is low-blast-radius and immediately reversible
// by the user (they can copy something else). destructiveHint covers client approval flows.
```

### `clipboard_inspect`

```ts
input: z.object({})  // no parameters

output: z.object({
  primaryFormat: z.enum(['text', 'html', 'rtf', 'image', 'files', 'empty'])
    .describe('The richest format explicitly present on the clipboard (files > image > html > rtf > text). "empty" if the clipboard has no recognized content.'),
  availableFormats: z.array(z.enum(['text', 'html', 'rtf', 'image', 'files']))
    .describe('The semantic formats clipboard_read can return — a format is listed only when at least one of its representations was read. Two exceptions: an image whose bytes no decoder accepts, and on macOS a flat RTFD package that does not convert to RTF, are listed, but reading that format fails format_unavailable ("auto" moves on to the next format). On a clipboard holding several items the list covers every item, so one item can lack a listed format.'),
  itemCount: z.number().int()
    .describe('Number of items on the clipboard. A macOS clipboard can hold several, and clipboard_read reads one alone with item; Linux and Windows clipboards hold one. 0 when the clipboard is empty.'),
  rawTypes: z.array(z.object({
    type: z.string().describe('UTI or pasteboard type identifier (e.g., "public.utf8-plain-text", "public.html").'),
    bytes: z.number().int().optional().describe('Measured size of this representation in bytes; 0 means present and empty. Absent when the platform did not size this type or when measurementFailed is true.'),
    measurementFailed: z.boolean().optional().describe(
      'True when the platform listed this type but its data was nil, null, or failed to read; its format is not available.'
    ),
  })).describe('Every type the platform lists, including translations it can supply, with byte sizes where measured. Pass a readable entry\'s type to clipboard_read({ type }) to read its raw representation directly (Linux refuses five ICCCM control targets; Windows reads string, byte-array, and stream formats only).'),
})

errors: [
  {
    reason: 'inspect_unreadable',
    code: JsonRpcErrorCode.SerializationError,
    when: 'The platform clipboard helper returned output this server could not read',
    recovery: 'Retry clipboard_inspect once; if it fails again, copy the content afresh.',
  },
  {
    reason: 'clipboard_unavailable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'The platform clipboard helper is missing from PATH, or it cannot reach the desktop session (no display or compositor)',
    recovery: 'Install the clipboard helper (Linux X11: apt install xclip; Wayland: apt install wl-clipboard; Windows: PowerShell 5.1+), or run the server inside the desktop session so DISPLAY or WAYLAND_DISPLAY names a live display, then retry.',
  },
  {
    reason: 'clipboard_timeout',
    code: JsonRpcErrorCode.Timeout,
    retryable: true,
    when: 'The application owning the clipboard did not respond before the 20-second deadline',
    data: { platform: string },
    recovery: 'The application owning the clipboard did not respond in time. Copy the content again from the source application, or replace the clipboard with clipboard_write, then retry.',
  },
]

annotations: { readOnlyHint: true, openWorldHint: false }
```

### `format()` requirements

Each tool's `format()` function must render all fields from the output schema — both surfaces must carry the same data since some MCP clients (Claude Desktop) forward `content[]` from `format()`, while others (Claude Code) read `structuredContent`.

| Tool | `format()` must include |
|:-----|:------------------------|
| `clipboard_read` | `format`, `type` and `encoding` when `format === "raw"`, `byteSize` of `totalByteSize`, `complete`, `nextOffset` when present, `representationId`, `itemCount`, `width`/`height` when present, and full `content` (fenced) — except for a whole or empty image, which renders a note instead; partial image and base64 raw slices include their byte range and chunk-reassembly note |
| `clipboard_write` | `cleared` when true, `format` (or `none`), `byteSize`, `previousFormats` when present, and fenced `previousContent` when present |
| `clipboard_inspect` | `primaryFormat`, `availableFormats` list, `itemCount`, `rawTypes` table (type as an inline code span with `\|` escaped, bytes per row; `unknown` when unsized, plus a `measurementFailed` note when the read failed). When any type name holds CR, LF, NUL, or a backslash before `\|` (which GFM parsers split differently), no table cell can carry it, so the listing renders as a fenced JSON block of the same entries |

`clipboard_read` for images: a whole image rides `content[]` as an `image/png` block, so `format()` renders the dimensions and byte size, not the raw base64 (which would be unreadable as markdown and duplicate the block). A partial image slice has no block — it is a PNG byte chunk, not a decodable image — so `format()` renders its byte range, its base64 in a fenced block identical to `structuredContent.content`, and the instruction to base64-decode each chunk separately and concatenate the bytes in offset order.

---

## Security

### Command injection prevention

The server shells out to platform-specific clipboard tools (`osascript`, `xclip`, `xsel`, `wl-paste`, `wl-copy`, `powershell`). Every subprocess is a potential injection vector.

**Hard rule: content never reaches a command line or script source.** Every write sends its payload on stdin: raw bytes to `xclip`/`wl-copy`, and a JSON envelope of base64 fields to the static macOS and Windows writer scripts, whose argv is identical for every payload. Read scripts interpolate only validated non-negative integers (byte offsets and limits).

| Vector | Risk | Mitigation |
|:-------|:-----|:-----------|
| `clipboard_write` content → subprocess | Content with shell metacharacters could escape | Use `child_process.spawn` with `shell: false`; every payload travels on stdin, never in argv. |
| JXA scripts via `osascript` (macOS) | String interpolation into JXA could allow code execution | One static writer script (`JXA_WRITE`); the payload is a stdin JSON envelope of base64 fields, parsed as data. |
| PowerShell commands (Windows) | Script injection via clipboard content | One static writer script (`PS_WRITE`); the payload is a stdin JSON envelope of base64 fields, parsed with `ConvertFrom-Json`. |
| `xclip`/`wl-paste` arguments (Linux) | Flag injection or side-effect targets | Content goes to stdin; semantic `-t` targets come from validated enums; raw `type` reads refuse the 5 ICCCM control targets (`DELETE`, `INSERT_PROPERTY`, `INSERT_SELECTION`, `MULTIPLE`, `SAVE_TARGETS`) before any spawn and require exact membership in `listTypes()`. |
| `clipboard_read` raw `type` (macOS / Windows) | Script or argv injection via arbitrary type names | macOS rejects NUL bytes in `type` as `format_unavailable` and passes `['--', type, ...]` to `osascript` `run(argv)`. Windows passes `{ "type": ... }` on stdin JSON and checks exact case-sensitive membership via `GetFormats($false) -ccontains`. |
| Clipboard READ content | Malicious clipboard content could be crafted to inject into downstream processing | Not our problem — the server faithfully returns what's on the clipboard. Never use read content in subsequent shell commands internally without sanitization, and keep HTML/metadata parsers strictly linear-time (`html-to-text.ts`, `prepareMacosHtml`, `hasTargetNotAvailable`). |

### Size limits, scaling caps, and deadlines

LLM context windows make large clipboard data impractical. 1MB of text is ~250K tokens — already most of a context window. Limits, scaling caps, and call deadlines are intentionally tight:

| Concern | Limit | Rationale |
|:--------|:------|:----------|
| Text / HTML / RTF / files / raw read | 512KB | ~128K tokens. Generous for any reasonable clipboard text or raw metadata representation. |
| Image read (base64 PNG) | 5MB raw (→ ~6.7MB base64) | Multimodal models handle images natively; base64 is a transport encoding, not token-counted. Still — 5MB PNG is a large screenshot. |
| Image scaling source (`maxDimension`) | 64 MiB and 64,000,000 pixels | Checked against byte length and `IHDR` before decoding so scaling memory and CPU stay bounded. |
| Write content | 1MB | Writing large content to clipboard is valid (it goes to the system, not the LLM). Slightly higher than read limit. |
| Per-call deadline / pre-write capture | 20 s total / 5 s pre-write | Bounds waits on hung selection owners; `attachAbortKill()` terminates only `child.pid` with a 200 ms `SIGKILL` grace and never kills settled background owners. |
| Inspect (type listing) | No limit | Just metadata — always small. |

When a size or scaling cap is exceeded, return `content_too_large` with `{ bytes, limit?, pixels?, pixelLimit?, format }` and a cap-specific recovery hint so the agent can downscale with `maxDimension`, read slices, or pick another format. Confidential markers (`org.nspasteboard.ConcealedType`, `ExcludeClipboardContentFromMonitorProcessing` / `CanIncludeInClipboardHistory` = 0, `x-kde-passwordManagerHint` = `"secret"`) prevent sensitive text from leaking through `clipboard_write`'s `previousContent` and flag confidential reads in `enrichment.notice`.

### Platform isolation

- Backend selected at startup based on `process.platform` and environment detection
- Missing clipboard tools → clear startup error with install guidance (not a silent fallback)
- The server reads and writes the clipboard of the machine it runs on. Stdio is the default; HTTP mode listens on `MCP_HTTP_HOST` (default `127.0.0.1`) for local clients.

---

## Testing Strategy

### Unit tests (per tool, per backend)

Every tool gets a test file. Backend adapters are mocked — no actual clipboard mutation in unit tests.

| Tool | Happy paths | Error paths | Edge cases |
|:-----|:-----------|:------------|:-----------|
| `clipboard_inspect` | Text on clipboard → returns types + sizes | Empty clipboard → `primaryFormat: "empty"`; helper missing or display unreachable → `clipboard_unavailable`; hung owner → `clipboard_timeout` | Multiple rich types simultaneously (HTML + text + image from browser copy) |
| `clipboard_read` | Read text, HTML, RTF, image, files, and raw `type` independently; `maxDimension` PNG downscaling; `item` reads one item of several | Format or raw type not present → `format_unavailable`; `type` combined with explicit format → `ValidationError`; clipboard tool missing or display unreachable → `clipboard_unavailable`; `auto` on empty clipboard → `format_unavailable`; `auto` over an unreadable type listing → `inspect_unreadable`; stale `representationId` or mid-read change → `representation_changed`; hung owner → `clipboard_timeout` | `auto` with only text; `auto` with image; zero-byte representation → empty success (no image block for zero-byte image); `maxDimension` passthrough, downscale notice, and 64 MiB / 64 MP / scaled-5MB caps; raw UTF-8 vs base64 encoding across slices; confidential notice; partial image and base64 raw slices; same-size replacement between slices; `auto` resolving to another format mid-read; unicode/emoji round-trip; very large content near size cap |
| `clipboard_write` | Write text, verify via read; on macOS and Windows, write HTML and verify both representations (and macOS `<meta charset="utf-8">` prefix on non-ASCII HTML); on Linux, verify `text/html` and what plain-text requests receive; `previousFormats` and loss notices | Clipboard tool missing or display unreachable → `clipboard_unavailable`; content at 1MB+1 → `content_too_large`; hung owner on write/clear → `clipboard_timeout` (with `previousContent` if captured) | Unicode, emoji, HTML with special chars (`<script>`, `&amp;`, named character references), empty string, very large content; confidential prior text omitted with notice; 5 s pre-write timeout allows write/clear to proceed with timeout notice; X11 write resolves while the forked `xclip` keeps serving |

`tests/tools/native-outcomes.test.ts` runs the three tools through `runToolContract` over the real service and backends, faking only `spawn` with modeled helpers that print the verbatim diagnostics of both `wl-clipboard` and both `xclip` generations.

### Backend adapter tests

Each backend gets its own test suite verifying the adapter contract:

| Backend | Tests |
|:--------|:------|
| `MacosBackend` | JXA `listTypes` and type listing (nil data → `measurementFailed`), JXA text/HTML/RTF/image/raw reads with `changeCount` and `org.nspasteboard.ConcealedType` detection, `files` reads of each item's `public.file-url` (item selection, left-out paths, no listable path), the flat-RTFD fallback, `prepareMacosHtml` (`<meta charset="utf-8">` prefix, BOM and existing `<meta>` exemptions), stdin-fed writer (constant argv, envelope on stdin, failed set → error), abort/timeout child kill; `macos-native.test.ts` (darwin only) runs the real scripts through `osascript` — see below |
| `LinuxX11Backend` | `xclip` text round-trip, MIME type listing via `-t TARGETS`, `listTypes`, presence decided from `TARGETS`, HTML/image/`text/uri-list`/raw read via `-t` (5 refused ICCCM targets, streaming UTF-8/no-NUL detection, `uri-list.test.ts` covers the parser), `x-kde-passwordManagerHint` secret check, SHA-256 revision over the streamed representation, every `xclip`/`xsel` diagnostic classified (0.13 and git spellings), write settling on the foreground exit and settled owner surviving abort cleanup, missing `xclip`/`xsel` detection |
| `LinuxWaylandBackend` | `wl-paste`/`wl-copy` text round-trip, `--list-types`, `listTypes`, `--no-newline` on every payload read and measurement, HTML/image/`text/uri-list`/raw read (5 refused ICCCM targets, streaming UTF-8/no-NUL detection), `x-kde-passwordManagerHint` secret check, SHA-256 revision over the streamed representation, every `wl-paste`/`wl-copy` diagnostic classified (≤ 2.1 and ≥ 2.2 spellings), detached write settling and daemon safety, missing `wl-paste`/`wl-copy` detection |
| `WindowsBackend` | PowerShell `listTypes`, text read (skipping a listed format that yields no string), .NET Clipboard format listing (null/throwing `GetData` and non-string text/RTF data → `measurementFailed`, non-byte objects unsized), stdin-fed writer (constant argv, CF_HTML `MemoryStream`, `UnicodeText` fallback), raw-type read (stdin JSON, `-ccontains`, `string`/`byte[]`/`Stream`, strict UTF-8/no-NUL), Windows confidential markers (`ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory`), CF_HTML fragment reads through a modeled helper (one- and two-call paths, changed clipboard → `representation_changed`, malformed header, headerless payload), in-helper SHA-256 revision over the full representation on every sliced read, image read (a decodable `PNG` before `GetImage()`, decoded dimensions, zero-length `PNG`), FileDrop reads via `GetDataObject()` (left-out paths, no listable path), PowerShell not available detection. `cf-html.test.ts` proves the CF_HTML grammar with byte-offset tests; the generated PowerShell is asserted on, never run by the suite — native Windows clipboard behavior is not exercised |

`html-to-text.test.ts` pins the HTML write fallback's `innerText` line-break, tokenizer, and WHATWG named/numeric reference-decoding rules, and its linear cost. `png-scale.test.ts` pins `scalePngToMaxDimension()`: pre-decode byte/pixel caps, passthrough on within-bound and zero-byte inputs, all PNG color types and bit depths (including palette and `tRNS`), premultiplied-alpha box averaging, and verbatim pre-`IDAT` color chunk preservation.

Most backend tests mock `child_process.spawn` — they verify the commands, arguments, and stdin constructed, not that the actual clipboard works. A mocked `spawn` cannot see an argv-size failure (`E2BIG`), a helper's format sniffing, or a runtime error inside a generated script, so `tests/services/clipboard/macos-native.test.ts` (skipped off darwin) runs `MacosBackend` against the real `osascript`: its `spawn` passes through after rewriting the script's single `$.NSPasteboard.generalPasteboard` to a uniquely named private pasteboard, refuses `pbcopy`/`pbpaste`, and checks the general pasteboard's `changeCount` is unchanged afterwards. It covers 1 MiB HTML and text writes, RTF/EPS-header text writes, byte-exact round-trips, reads below/at/past the end, absent types, declared types with nil data, BOM-led and UTF-16 text and HTML, zero-length and undecodable images (through `clipboard_inspect` and `clipboard_read` as well as the backend), and the `changeCount` revision — stable across whole, sliced, and past-the-end reads, moved by a same-size rewrite, and a rewrite spliced into the script between its two samples failing `representation_changed` for every format.

### Platform integration tests

Run on the actual platform, exercise real clipboard operations. Gated by `process.platform` and CLI tool availability checks in test setup.

- **Round-trip tests**: write → inspect → read cycle for text and HTML
- **Image read** (when image on clipboard): verify base64 is valid PNG, dimensions match
- **Type detection accuracy**: verify `inspect` reports correctly for platform-native clipboard state
- **Unicode round-trip**: write/read unicode, emoji, CJK, RTL text
- **Empty clipboard**: clear → inspect → verify empty state
- **Save/restore**: `beforeEach`/`afterEach` saves and restores clipboard state so tests don't clobber user's clipboard

### Security tests (dedicated test file, all platforms)

Injection payloads tested against every tool and every backend:

```ts
const INJECTION_PAYLOADS = [
  '"; $(whoami); "',                   // shell command substitution
  "'; `id`; '",                        // backtick execution
  '$(cat /etc/passwd)',                // subshell
  '\n; rm -rf /',                      // newline + command
  '\\"; process.exit(); //',           // JXA breakout
  "'); ObjC.import('Foundation'); //", // JXA ObjC injection
  '; Invoke-Expression "whoami"',      // PowerShell injection
  '| cat /etc/passwd',                 // pipe injection
  '\x00',                              // null byte
  'a'.repeat(1_000_000),              // size bomb
];
```

For each backend and each tool with string input:
- Pass each payload as clipboard write content
- Verify: subprocess spawned with content on stdin, NOT in command args
- Verify: no shell interpretation occurred (content round-trips literally)
- Size boundary tests: text at 512KB, 512KB+1; image at 5MB, 5MB+1; write at 1MB+1
- Concurrent access: multiple rapid read/write cycles don't corrupt

### Mocking strategy

- Backend adapters implement a `ClipboardBackend` interface — mock the interface, not the subprocess calls, for tool-level tests
- Backend-level tests mock `child_process.spawn` to verify correct command construction; the darwin-only native suite runs the real JXA against a private pasteboard
- Integration tests (`tests/integration/`) put stub `osascript`/`xclip`/`xsel`/`wl-copy`/`wl-paste` first on the server's `PATH`, so they never touch the real clipboard
- Tests run locally (`bun run test`); there is no CI test matrix. The native suite runs only on macOS, and the Linux and Windows backends are covered at the spawn seam

---

## Platform Capabilities

Not all formats are available on all platforms:

| Capability | macOS | Linux (X11/Wayland) | Windows |
|:-----------|:------|:--------------------|:--------|
| Text read/write | Yes | Yes | Yes |
| HTML read/write | Yes (JXA) | Yes (`text/html` MIME) | Yes (.NET) |
| HTML plain-text fallback on write | Yes | No — plain-text requests can receive the HTML markup itself | Yes |
| RTF read | Yes (JXA: `public.rtf`, else converted flat RTFD) | Partial (if app sets `text/rtf`) | Yes (.NET) |
| Image read (PNG) | Yes (JXA, TIFF→PNG) | Yes (`image/png` MIME; other offered image types readable via `type`) | Yes (.NET: registered `PNG`, else Bitmap→PNG) |
| Image downscaling (`maxDimension`) | Yes (Node/Bun `fast-png`, 64 MiB / 64 MP caps) | Yes (Node/Bun `fast-png`, 64 MiB / 64 MP caps) | Yes (Node/Bun `fast-png`, 64 MiB / 64 MP caps) |
| Raw type read (`type`) | Yes (JXA `run(argv)`, NUL rejected) | Yes (5 ICCCM control targets refused) | Yes (stdin JSON, `string`/`byte[]`/`Stream`) |
| Confidential markers | Yes (`org.nspasteboard.ConcealedType`) | Yes (`x-kde-passwordManagerHint` = `"secret"`) | Yes (`ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory` = 0) |
| Files read (paths) | Yes (`public.file-url`) | Yes (`text/uri-list`) | Yes (FileDrop list) |
| Items per clipboard | Several | One | One |
| Type inspection | Yes (`pb.types`) | Yes (`TARGETS` / `--list-types`) | Yes (`.GetFormats()`) |
| Byte size per type | Yes (nil data → `measurementFailed`) | Recognized types only, read to measure | Strings, byte arrays, streams, and the FileDrop list only |

When a requested format is not on the clipboard, `clipboard_read` returns `format_unavailable` (`Format "<format>" is not present on the clipboard.`). `clipboard_inspect` only reports formats actually present.

**Required CLI tools:**
- macOS: none (`osascript` is built in)
- Linux X11: `xclip`, plus `xsel` for `clipboard_write`'s `clear` (`apt install xclip xsel` / `pacman -S xclip xsel`)
- Linux Wayland: `wl-clipboard` (`apt install wl-clipboard`)
- Windows: PowerShell 5.1+ (built-in on Windows 10+)

---

## Known Limitations

- **No clipboard history.** Only the current state is accessible. History requires a persistent daemon.
- **Files are paths only.** `files` lists where copied files live on the server's machine; their contents, sizes, and existence are never read, and a path that holds a line break (on Linux, also non-UTF-8 bytes) is left out.
- **RTF write not supported at v1.** RTF output is available for read, but writing RTF requires generating valid RTF markup — deferred until there's demand.
- **Linux byte sizes require full read.** `xclip`/`wl-paste` don't report sizes without reading content. For `inspect`, the backend reads each type to measure — adds latency for large items.
- **Linux clipboard owned by a helper process.** On Wayland and X11, clipboard content is served by the process that copied it — when that process exits, the clipboard empties. `wl-copy` and `xclip -i` each fork a background owner that keeps serving the selection until another client takes it. `clipboard_write` spawns `wl-copy` detached (`detached: true`, then `unref()`), so the background `wl-copy` runs in its own session and keeps serving after the server exits — normally or by `SIGKILL`. Both write paths resolve on the foreground process's exit, not on `close`: the forked owner inherits the stdio pipes, so `close` would wait until another client took the selection.
- **JXA subprocess latency (macOS).** Inspection, every read, and every write spawn one `osascript` process each, measured at ~60–80 ms median (a 1 MiB write included). `clipboard_write` lists raw types via `listTypes()` (reading prior text only when text is listed and not marked confidential), and `auto` inspects before reading.
- **Translated types (macOS).** `pb.types` also lists types AppKit can translate to (e.g., TIFF from PNG); inspection sizes each one from its actual data, and a listed type with nil data never makes its format available.
- **Undecodable images.** An image representation with bytes that no decoder accepts (data `NSBitmapImageRep` cannot read on macOS, or a `PNG` format `System.Drawing` cannot decode on Windows) is listed with its size, so `clipboard_inspect` reports `image`, but an explicit `image` read of it fails `format_unavailable` unless another image representation decodes; `auto` moves on to the next listed format instead. Telling the two apart at inspection time would mean decoding every image.
- **Undecodable flat RTFD (macOS).** A `com.apple.flat-rtfd` that `NSAttributedString` cannot read (nil, or an `NSDeserializeException` for a malformed package) is listed as `rtf`, but an `rtf` read of it fails `format_unavailable` unless a `public.rtf` is also present; `auto` moves on. Converting at inspection time would mean decoding every RTFD.
