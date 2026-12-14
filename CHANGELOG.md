# Changelog

## 1.4.1

### Fixed
- Drafts, replies and forwards built from a plain-text body now carry an HTML part too. A text/plain-only draft opened in Gmail's plain text compose mode, which hard-wrapped every line at about 72 columns when a person sent it from Gmail (held drafts in particular). The HTML is generated from `body` when `html_body` is omitted: blank lines separate paragraphs, single line breaks become `<br>`, and quoted lines become a blockquote.

## 1.4.0

### Added
- `hold: true` on `gmail_create_draft`, `gmail_update_draft`, `gmail_reply` and `gmail_forward`: `gmail_send_draft` refuses a held draft, so only a person can send it from Gmail. Draft tools also return `webLink`, which opens the draft in Gmail.
- `gmail_get_attachment` returns PDFs as extracted text, page by page. Scanned PDFs with no text layer still come back as the original file, with a note. `raw: true` returns the original.
- Attach by URL: `attachments[].url` on the draft tools. The server fetches the file itself, so the bytes never pass through the client. Optional `sha256` is checked. Draft tools now report each attachment's name, size, SHA-256 and source.
- `gmail_export_attachments` and `gmail_export_message`: copy attachments, or the whole message as .eml, straight to upload URLs (PUT), server to server.
- `FILE_TRANSFER_HOSTS`: the only hosts attach-by-URL and export may reach (exact host, https, no redirects). Empty disables them.
- `send_to_allowlist`: send a new plain-text email immediately, only to `FORWARD_ALLOWLIST` addresses, with optional `X-` headers.
- Search and read results include `auth` (`from_address`, `spf`, `dkim`, `dmarc`), taken only from Gmail's own Authentication-Results header, so a reply's sender can be verified.
- Attachment lists mark inline parts (`inline: true`), usually signature images.

### Changed
- Draft tools return `attachments` as objects (`filename`, `size_bytes`, `sha256`, `source`) rather than a list of names.

## 1.3.0

### Added
- `gmail_get_attachment` returns Word, Excel and PowerPoint files (.docx, .xlsx, .pptx) as extracted text, so clients that can't open a binary resource (the Claude app) can read them. Spreadsheets come back sheet by sheet, tab-separated; slides in order; Word tables one row per line. Files sent as `application/octet-stream` are recognised from their contents. `raw: true` returns the original file.

### Fixed
- `gmail_get_attachment` falls back to the message's only attachment when Gmail returns a different attachment ID, so the filename and type are no longer lost.

## 1.2.3

### Fixed
- `gmail_get_attachment` no longer returns Office files (xlsx, pptx, docx) as UTF-8 text, which corrupted them. Their MIME types contain "xml" and matched a loose text check; they now come back as binary like any other file.

## 1.2.2

### Changed
- Message bodies are returned up to 200,000 characters (was 20,000). Long emails, such as order updates full of rewritten tracking links, were being cut off part-way. `bodyTruncated` still flags anything longer.

## 1.2.1

### Fixed
- Draft and reply bodies that the client hard-wrapped at ~70 columns are reflowed into one line per paragraph, so mail no longer shows as a narrow column. Short lines (greetings, signatures, lists) and quoted text keep their breaks.

## 1.2.0

### Added
- `gmail_create_upload`: one-time upload link for attachments. The client PUTs the raw file (`curl -T`), then passes `upload_id` in `attachments`. Previously the only route for a new file was `content_base64`, which the model has to type out in the tool call, so anything beyond a few KB could not be attached.
- `gmail_reply` accepts `attachments` and `attach_from`, and returns the draft's `messageId`.

### Changed
- In `attachments`, `filename` is optional with `upload_id` (defaults to the uploaded name). `content_base64` is unchanged.

## 1.1.1

### Fixed
- `calendar_create_event` and `calendar_update_event` accept times without seconds (`2026-11-03T09:00`) and read them in `time_zone` / `DEFAULT_TZ`. Previously Google rejected them with "Bad Request".

## 1.1.0

### Added
- `/setup` page: live configuration checklist (database, Google client credentials verified against Google, owners) with the exact URLs to paste into Google Cloud and Claude. Also served at `/`.
- The server now starts without Google credentials or owners, so a fresh deploy can be configured from `/setup`. Sign-in is refused until both are set.
- Draft attachments: upload files as base64 or re-use attachments from an existing message (`attach_from`) in `gmail_create_draft` and `gmail_update_draft`.
- `list_accounts` `check` option tests each mailbox's Google access and flags any that need reconnecting.
- Claude Code and other desktop clients: `localhost` and `127.0.0.1` are allowed redirect hosts by default.
- `docker-compose.yml` for single-host deployments.
- Troubleshooting guide, client setup for Claude Code, issue templates, Dependabot.

### Changed
- Calendar time windows without an offset are read in `DEFAULT_TZ` (previously treated as UTC). Bare dates mean midnight in that zone.
- `DEFAULT_TZ` is validated at start-up.
- Client registration rejects non-HTTPS redirect URIs except on loopback.
- `/healthz` checks the database and reports the version.
- MCP request size limit raised to 35 MB to allow attachments.

## 1.0.0

First public release.

- Remote MCP server (Streamable HTTP) with built-in OAuth 2.1 authorization server: dynamic client registration, PKCE, owner-only Google sign-in, rotating refresh tokens, redirect host allowlist.
- Multiple Google accounts per deployment, routed by label, address or domain, with `"all"` fan-out for read tools.
- Gmail: search, read, attachments, labels, archive/read/star, trash, drafts, replies, inline forwards with attachments, draft-then-send.
- Optional `forward_to_allowlist` for immediate forwarding to configured addresses only.
- Google Calendar: list, merged timelines, create/update/delete, invite responses, free/busy across accounts; compact list output.
- AES-256-GCM encryption of Google refresh tokens; audit log of writes.
- Render Blueprint, Dockerfile, CI with Postgres-backed tests.
