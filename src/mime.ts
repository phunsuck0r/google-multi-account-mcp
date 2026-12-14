import type { gmail_v1 } from "googleapis";
import { randomBytes } from "node:crypto";

type Part = gmail_v1.Schema$MessagePart;

export const header = (msg: gmail_v1.Schema$Message | Part | undefined, name: string) =>
  ((msg as gmail_v1.Schema$Message)?.payload ?? (msg as Part))?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";

const b64u = (s: string) => Buffer.from(s, "base64url");

function walk(p: Part | undefined, fn: (p: Part) => void) {
  if (!p) return;
  fn(p);
  p.parts?.forEach((c) => walk(c, fn));
}

export function bodies(payload: Part | undefined) {
  let text = "";
  let html = "";
  walk(payload, (p) => {
    if (p.filename) return;
    if (p.mimeType === "text/plain" && p.body?.data && !text) text = b64u(p.body.data).toString("utf8");
    if (p.mimeType === "text/html" && p.body?.data && !html) html = b64u(p.body.data).toString("utf8");
  });
  return { text, html };
}

export function htmlToText(html: string) {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function attachments(payload: Part | undefined) {
  const out: { filename: string; mimeType: string; size: number; attachmentId: string; inline?: true }[] = [];
  walk(payload, (p) => {
    if (p.filename && p.body?.attachmentId) {
      // Inline parts are usually signature logos embedded in the body, not real attachments.
      const inline = /^\s*inline/i.test(header(p, "Content-Disposition"));
      out.push({ filename: p.filename, mimeType: p.mimeType ?? "application/octet-stream", size: p.body.size ?? 0, attachmentId: p.body.attachmentId, ...(inline && { inline: true as const }) });
    }
  });
  return out;
}

/**
 * Sender verification from the receiving server's Authentication-Results header (RFC 8601).
 * Only the header added by Gmail's own servers (mx.google.com) is trusted; any other copy could
 * have been written by the sender. Undefined when Gmail added none (e.g. mail you sent yourself).
 */
export function authResults(m: gmail_v1.Schema$Message) {
  const all = (m.payload?.headers ?? []).filter((h) => h.name?.toLowerCase() === "authentication-results").map((h) => h.value ?? "");
  const ours = all.find((v) => /^\s*mx\.google\.com\s*;/i.test(v));
  if (!ours) return undefined;
  const result = (method: string) => new RegExp(`\\b${method}=(\\w+)`, "i").exec(ours)?.[1]?.toLowerCase() ?? "none";
  const from = header(m, "From");
  return {
    from_address: (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase(),
    spf: result("spf"),
    dkim: result("dkim"),
    dmarc: result("dmarc"),
  };
}

// Per message. Long enough for mail padded with rewritten tracking links; bodyTruncated flags anything cut.
export const MAX_BODY = 200_000;

export function summarise(m: gmail_v1.Schema$Message, includeBody: boolean) {
  const base = {
    id: m.id,
    threadId: m.threadId,
    from: header(m, "From"),
    to: header(m, "To"),
    cc: header(m, "Cc") || undefined,
    subject: header(m, "Subject"),
    date: header(m, "Date"),
    labels: m.labelIds ?? [],
    snippet: m.snippet ?? "",
    auth: authResults(m),
  };
  if (!includeBody) return base;
  const { text, html } = bodies(m.payload);
  let body = text || htmlToText(html);
  const truncated = body.length > MAX_BODY;
  if (truncated) body = body.slice(0, MAX_BODY);
  return { ...base, body, bodyTruncated: truncated || undefined, attachments: attachments(m.payload) };
}

// ---- Building outgoing MIME ----

const encWord = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString("base64")}?=`);
/** Header values that are written verbatim must not contain line breaks, or they could smuggle extra headers (e.g. a hidden Bcc). */
const headerValue = (name: string, s: string) => {
  if (/[\r\n]/.test(s)) throw new Error(`${name} must not contain line breaks`);
  return s;
};
/** Quoted MIME parameter: encoded if non-ASCII, with quotes and backslashes escaped. */
const quotedParam = (s: string) => encWord(s).replace(/["\\]/g, "\\$&");
const wrap76 = (b64: string) => b64.replace(/.{76}/g, "$&\r\n");
const boundary = () => `b_${randomBytes(12).toString("hex")}`;

export type OutAttachment = { filename: string; mimeType: string; data: Buffer };

export function buildMime(o: {
  from?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  html?: string;
  inReplyTo?: string;
  references?: string;
  /** Extra headers; names must start with X-. */
  extraHeaders?: Record<string, string>;
  attachments?: OutAttachment[];
}): string {
  const h: string[] = [];
  if (o.from) h.push(`From: ${headerValue("From", o.from)}`);
  h.push(`To: ${headerValue("To", o.to.join(", "))}`);
  if (o.cc?.length) h.push(`Cc: ${headerValue("Cc", o.cc.join(", "))}`);
  if (o.bcc?.length) h.push(`Bcc: ${headerValue("Bcc", o.bcc.join(", "))}`);
  h.push(`Subject: ${encWord(o.subject)}`);
  if (o.inReplyTo) h.push(`In-Reply-To: ${headerValue("In-Reply-To", o.inReplyTo)}`);
  if (o.references) h.push(`References: ${headerValue("References", o.references)}`);
  for (const [k, v] of Object.entries(o.extraHeaders ?? {})) {
    if (!/^X-[A-Za-z0-9-]+$/.test(k)) throw new Error(`Header ${k} is not allowed; only X- headers can be set`);
    h.push(`${k}: ${headerValue(k, v)}`);
  }
  h.push("MIME-Version: 1.0");

  // Always send an HTML alternative. A text/plain-only draft opens in Gmail's plain text compose
  // mode, which hard-wraps every line at ~72 columns when a person sends it from the Gmail UI.
  const html = o.html ?? textToHtml(o.text);
  const textPart = `Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(Buffer.from(o.text).toString("base64"))}`;
  const b = boundary();
  const htmlPart = `Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(Buffer.from(html).toString("base64"))}`;
  let body = `Content-Type: multipart/alternative; boundary="${b}"\r\n\r\n--${b}\r\n${textPart}\r\n--${b}\r\n${htmlPart}\r\n--${b}--`;

  if (o.attachments?.length) {
    const b = boundary();
    const parts = [body, ...o.attachments.map((a) =>
      `Content-Type: ${headerValue("Attachment MIME type", a.mimeType)}; name="${quotedParam(a.filename)}"\r\nContent-Disposition: attachment; filename="${quotedParam(a.filename)}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap76(a.data.toString("base64"))}`)];
    body = `Content-Type: multipart/mixed; boundary="${b}"\r\n\r\n${parts.map((p) => `--${b}\r\n${p}`).join("\r\n")}\r\n--${b}--`;
  }
  return `${h.join("\r\n")}\r\n${body}\r\n`;
}

/**
 * Undo hard line wrapping in a body the client wrapped at ~70 columns, so paragraphs reflow
 * in the reader's window instead of showing as a narrow column. A line is joined to the next
 * only when the next line's first word would not have fitted, so short lines (greetings,
 * signatures, lists, addresses) keep their breaks. Quoted lines are left alone.
 */
export function unwrap(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const width = Math.max(...lines.map((l) => l.length));
  if (width > 80) return text; // not hard-wrapped
  const out: string[] = [];
  let joinNext = false;
  lines.forEach((line, i) => {
    if (joinNext) out[out.length - 1] += ` ${line.trimStart()}`;
    else out.push(line);
    const next = lines[i + 1] ?? "";
    const firstWord = next.trimStart().split(/\s/)[0];
    joinNext =
      line.length >= 40 && Boolean(firstWord) && line.length + 1 + firstWord.length > width &&
      !/^\s*>/.test(line) && !/^\s*(>|[-*•]\s|\d+[.)]\s)/.test(next);
  });
  return out.join("\n");
}

/**
 * Whether an attachment can be returned as UTF-8 text. Matches the type exactly: Office files
 * (…officedocument.spreadsheetml.sheet and friends) contain "xml" in their name but are zip archives.
 */
export const isTextMime = (mimeType: string) =>
  /^(text\/.+|application\/(json|xml|csv|x-ndjson|javascript|x-yaml|yaml)|[\w.-]+\/[\w.-]+\+(json|xml))$/i.test(mimeType.split(";")[0].trim());

export const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const QUOTE_STYLE = "margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex";

/**
 * HTML version of a plain-text body: blank lines separate paragraphs, single line breaks become
 * <br>, and runs of "> " quoted lines become a blockquote. Lines are not wrapped, so the reader's
 * window reflows them.
 */
export function textToHtml(text: string): string {
  const render = (lines: string[]): string => {
    const out: string[] = [];
    let para: string[] = [];
    const flush = () => {
      if (para.length) out.push(`<div>${para.map(escapeHtml).join("<br>")}</div>`);
      para = [];
    };
    for (let i = 0; i < lines.length; i++) {
      if (/^>/.test(lines[i])) {
        flush();
        const quoted: string[] = [];
        while (i < lines.length && /^>/.test(lines[i])) quoted.push(lines[i++].replace(/^> ?/, ""));
        i--;
        out.push(`<blockquote style="${QUOTE_STYLE}">${render(quoted)}</blockquote>`);
      } else if (lines[i].trim() === "") {
        flush();
        if (out.length) out.push("<br>");
      } else {
        para.push(lines[i]);
      }
    }
    flush();
    while (out.at(-1) === "<br>") out.pop();
    return out.join("");
  };
  return `<div dir="auto">${render(text.replace(/\r\n?/g, "\n").split("\n"))}</div>`;
}
