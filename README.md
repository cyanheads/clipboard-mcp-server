<div align="center">
  <h1>@cyanheads/clipboard-mcp-server</h1>
  <p><b>Read, write, and inspect the system clipboard across macOS, Linux (X11/Wayland), and Windows via MCP. STDIO or Streamable HTTP.</b>
  <div>3 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.3.2-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.5.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/clipboard-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/clipboard-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/clipboard-mcp-server/releases/latest/download/clipboard-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22clipboard-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fclipboard-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

---

## Overview

The system clipboard across macOS, Linux (X11/Wayland), and Windows. Read, write, and inspect text, HTML, RTF, image, and copied-file path content.

### Tools

| Tool | Description |
|:---|:---|
| `clipboard_read` | Read clipboard contents in a specified format (text, HTML, RTF, image with optional `maxDimension` downscaling, copied-file paths, exact raw platform `type`, or auto-select richest) |
| `clipboard_write` | Write plain text or HTML to the clipboard, replacing current contents, or clear it outright |
| `clipboard_inspect` | List available clipboard formats and byte sizes without reading full content |

---

## Capability reference

### `clipboard_read` <sub>tool</sub>

- Read `text`, `html`, `rtf`, `image`, or `files`; `auto` selects the richest present format (files > image > html > rtf > text). Pass `type` (an exact identifier from `clipboard_inspect`'s `rawTypes[].type`, with `format` omitted or `"auto"`) to read a raw representation directly as `format: "raw"` with `encoding: "utf-8"` or `"base64"` (five Linux ICCCM control targets are refused; Windows reads string, byte-array, and stream formats only). Whole-read limits: 512 KB text/HTML/RTF/files/raw, 5 MB image
- Pass `maxDimension` (longest edge in pixels) on an `image` read to downscale large PNGs in Node/Bun before the 5 MB limit — preserving aspect ratio and color profile, never enlarging, up to 64 MiB and 64 MP source caps — so screenshots arrive whole as a viewable image block
- `files` returns the absolute paths of files copied in a file manager, one per line (LF, no trailing newline). They are paths on the machine the server runs on, and the server never opens them. A path holding a line break (on Linux, also one whose bytes are not UTF-8) is left out, and the `notice` counts it
- A macOS clipboard can hold several items; `itemCount` reports how many, and `item` (0-based) reads one alone. Without `item`, text joins every item's text, RTF is one document built from every item holding text, HTML, or RTF, HTML comes from the first item that has it, an image from the first item holding a PNG (else the first holding another image type), files list every item, and raw `type` reads use pasteboard-level data; the `notice` says which. Linux and Windows hold one item
- Returns `format`, optional `type`/`encoding` (for `"raw"`), `content`, byte sizes, `complete`, `representationId`, and `itemCount`; images are base64 PNG with optional `width`/`height`. Content marked confidential by its source adds a note in `enrichment.notice`. Failures carry `format_unavailable` (also for an `item` past the last), `content_too_large`, `representation_changed`, `clipboard_unavailable`, `inspect_unreadable`, or `clipboard_timeout` (20 s deadline, retryable)
- For larger values, use byte `offset`/`limit` (minimum limit 4, capped per format), then pass each `nextOffset` as `offset` along with `representationId` and the same `item`, `maxDimension`, or `type` until complete. Image and base64 raw slices are byte chunks: decode each separately and concatenate in order; only a whole image attaches an image block

---

### `clipboard_write` <sub>tool</sub>

- Supply non-empty `content` or `clear: true`, exclusively; `format` accepts `text` or `html`, with a 1 MB write limit. HTML gets a tag-stripped plain-text fallback on macOS/Windows that decodes HTML Standard named character references, keeps line breaks, and tab-separates table cells; on macOS, non-ASCII HTML without a leading UTF-8 BOM or opening UTF-8 `<meta>` tag is prefixed with `<meta charset="utf-8">`; Linux plain-text pastes can receive raw markup
- Returns `format`/`byteSize`, or `cleared: true` with zero bytes, plus `previousFormats` (prior semantic formats) and optional `previousContent` (prior non-confidential plain text within the 512 KB read limit, captured under a 5 s pre-write budget so writes can still replace a hung owner's clipboard). `enrichment.notice` reports omitted confidential text, pre-write timeouts, or replaced formats/non-standard types not captured in `previousContent`. Failures carry `content_too_large`, `clipboard_unavailable`, or `clipboard_timeout` (20 s deadline, retryable); X11 clear requires `xsel`
- `CLIPBOARD_READ_ONLY` disables both writes and clears by removing the tool from `tools/list`

---

### `clipboard_inspect` <sub>tool</sub>

- Returns `primaryFormat` (files > image > html > rtf > text, or `empty`), `availableFormats` for choosing a read format, and `itemCount`
- `rawTypes` lists platform identifiers with measured `bytes`, or `measurementFailed` when unreadable; pass a readable entry's `type` to `clipboard_read({ type })` to read it directly (Linux refuses five ICCCM control targets; Windows reads string, byte-array, and stream formats only). Failures carry `inspect_unreadable`, `clipboard_unavailable`, or `clipboard_timeout` (20 s deadline, retryable)

---

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Clipboard-specific:

- Cross-platform backend detection at startup — macOS (osascript/JXA), Linux X11 (xclip), Linux Wayland (wl-clipboard), Windows (PowerShell 5.1+)
- Semantic format mapping and raw type reads — platform-native type identifiers (UTIs, TARGETS, Windows format names) map to `text`, `html`, `rtf`, `image`, `files`, and readable inspected identifiers can be read directly via `clipboard_read({ type })` as UTF-8 text or base64 bytes
- Copied-file paths — `files` reads each item's `public.file-url` on macOS, `text/uri-list` `file:` URIs on Linux, and the FileDrop list on Windows, as paths only; no file is opened
- Platform-aware HTML writes — macOS and Windows publish HTML plus a tag-stripped plain-text fallback following the HTML Standard's `innerText` rules and named character references; macOS prefixes non-ASCII HTML with `<meta charset="utf-8">` when undeclared so AppKit paste targets preserve UTF-8; on Linux the HTML is the only payload, which plain-text paste targets can also receive
- Image support and downscaling — every backend returns PNG as base64 with pixel dimensions when a readable PNG header is present, and `maxDimension` downscales oversized PNGs in Node/Bun (up to 64 MiB / 64 MP) preserving aspect ratio and color profile so screenshots fit the 5 MB limit as viewable image blocks
- Confidential-content handling — honors platform password-manager markers (`org.nspasteboard.ConcealedType` on macOS, `ExcludeClipboardContentFromMonitorProcessing` and `CanIncludeInClipboardHistory` on Windows, `x-kde-passwordManagerHint` on Linux): omits confidential text from `clipboard_write`'s `previousContent` and flags confidential reads in `enrichment.notice`

Agent-friendly output:

- Size-guarded I/O — reads and writes over the format limit fail with a typed `content_too_large` error carrying byte/limit metadata, rather than truncating silently
- Bounded continuation — `clipboard_read` slices oversized content with `offset`/`limit` and `nextOffset` instead of forcing a single all-or-nothing read, and `representationId` makes a clipboard change between slices fail loudly instead of splicing two values together
- Undo and loss reporting — `clipboard_write` returns `previousFormats` and non-confidential `previousContent` so an unintended overwrite can be reverted, with `enrichment.notice` flagging omitted confidential text, pre-write timeouts, or replaced rich/binary/non-standard content
- Discriminated failure and timeouts — `format_unavailable`, `content_too_large`, `representation_changed`, `inspect_unreadable`, `clipboard_unavailable`, and `clipboard_timeout` (20 s per-call deadline, 5 s pre-write budget, retryable) are typed reasons with recovery hints, not generic errors; each backend classifies its helper's outcomes itself (across wl-clipboard and xclip release spellings), so an empty clipboard, an absent format, an unreachable helper, and a hung clipboard owner never blur together

---

## Getting started

Add it to Claude Code:

```sh
claude mcp add clipboard-mcp-server -- npx -y @cyanheads/clipboard-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "clipboard-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/clipboard-mcp-server"]
    }
  }
}
```

Linux needs a clipboard helper installed first — see [Prerequisites](#prerequisites). For a source build or Streamable HTTP, see [Running the server](#running-the-server).

---

## Configuration

| Variable | Description | Default |
|:---------|:------------|:--------|
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for HTTP server. | `3010` |
| `MCP_HTTP_HOST` | Hostname for HTTP server. | `127.0.0.1` |
| `MCP_HTTP_ENDPOINT_PATH` | Endpoint path for the HTTP server. | `/mcp` |
| `MCP_HTTP_MAX_BODY_BYTES` | Max inbound JSON-RPC request body, in bytes. Raised above the framework's 1 MiB default so a full-size `clipboard_write` survives JSON escaping (worst case costs 6 wire bytes per source byte). `0` disables the guard and defers to the reverse proxy. | `7340032` |
| `MCP_SESSION_MODE` | HTTP session mode: `auto`, `stateful`, or `stateless`. `auto` resolves to `stateful`. This server defaults to `stateless` — it keeps no per-session state. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `notice`, `warning`, `error`). | `info` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log failed tool arguments/results, capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (16384). Redaction is by key name; secrets inside clipboard content are not redacted. | `false` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |
| `CLIPBOARD_READ_ONLY` | Serve the clipboard read-only. When `true`, `clipboard_write` is absent from `tools/list` and uncallable, but listed as disabled in the server manifest, landing page, and startup log. Accepts `true/false/1/0/yes/no/on/off`; an unrecognized value fails startup. | `false` |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

---

## Running the server

### Prerequisites

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+), plus the platform's clipboard helper:

**macOS:** No additional tools required — `osascript` is built in.

**Linux X11:** `xclip` must be installed. `xsel` is additionally required for `clipboard_write`'s `clear` mode — it is the only one of the two that can hand the selection back rather than owning an empty one.

```sh
apt install xclip xsel      # Debian/Ubuntu
pacman -S xclip xsel        # Arch
```

**Linux Wayland:** `wl-clipboard` must be installed.

```sh
apt install wl-clipboard    # Debian/Ubuntu
pacman -S wl-clipboard      # Arch
```

**Windows:** PowerShell 5.1+ (built-in on Windows 10 and later).

### Local development

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/clipboard-mcp-server.git
  cd clipboard-mcp-server && bun install
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http   # listens at http://127.0.0.1:3010/mcp
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

---

## Project structure

| Path | Purpose |
|:-----|:--------|
| `src/index.ts` | Entry point — registers tools via `createApp()` |
| `src/mcp-server/tools/definitions/` | Tool definitions: `clipboard_read`, `clipboard_write`, `clipboard_inspect` |
| `src/services/clipboard/` | Platform backends (macOS, Linux X11, Wayland, Windows) and service facade |
| `tests/` | Vitest tests for tools and backends |
| `framework-skills/` | Agent workflow skills (add-tool, field-test, polish-docs-meta, etc.) |

---

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for the full developer protocol — tool patterns, service patterns, error handling, logging conventions, and the checklist for shipping changes. The short version:

- Handlers throw, framework catches — tool logic catches only to act on a backend's typed outcome: map it to a declared error reason, or move `auto` on to the next format
- Use `ctx.log` for request-scoped logging
- No Docker — this server needs direct host OS access (JXA/NSPasteboard, xclip, wl-clipboard, PowerShell), none of which work inside a container

---

## Contributing

Issues welcome at [github.com/cyanheads/clipboard-mcp-server](https://github.com/cyanheads/clipboard-mcp-server). Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

---

## License

Apache 2.0 — see [`LICENSE`](./LICENSE).
