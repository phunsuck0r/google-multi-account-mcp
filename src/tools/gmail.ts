import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { gmail_v1 } from "googleapis";
import { fanOut, gmailFor, resolve, resolveOne, type Account } from "../accounts.js";
import { audit } from "../db.js";
import { config } from "../config.js";
import { attachments, bodies, buildMime, escapeHtml, header, htmlToText, isTextMime, summarise, unwrap, type OutAttachment } from "../mime.js";
import { accountArg, accountOrAllArg, emailList, ok, safe } from "./util.js";
import { createUpload, getUpload, MAX_UPLOAD_BYTES } from "../uploads.js";
import { officeText } from "../office.js";
import { isPdf, pdfText } from "../pdf.js";
import { checkUrl, fetchFile, putFile, sha256, transferEnabled } from "../transfer.js";
import { holdDraft, isHeld, releaseDraft } from "../holds.js";

const RO = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const SENDS = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;

const MAX_ATTACHMENT_BYTES = MAX_UPLOAD_BYTES;

/** Link that opens a draft in Gmail's web UI, in the right account. */
const draftLink = (email: string, messageId?: string | null) =>
  messageId ? `https://mail.google.com/mail/u/?authuser=${encodeURIComponent(email)}#drafts?compose=${messageId}` : undefined;

const holdArg = z.boolean().optional().describe("Hold the draft: gmail_send_draft will refuse it, so only a person can send it from Gmail. Use for anything that must have human sign-off.");

async function send(gmail: gmail_v1.Gmail, raw: string, threadId?: string) {
  const res = await gmail.users.messages.send({
    userId: "me",
    requestBody: threadId ? { threadId } : {},
    media: { mimeType: "message/rfc822", body: raw },
  });
  return res.data;
}

async function createDraft(gmail: gmail_v1.Gmail, raw: string, threadId?: string) {
  const res = await gmail.users.drafts.create({
    userId: "me",
    requestBody: { message: threadId ? { threadId } : {} },
    media: { mimeType: "message/rfc822", body: raw },
  });
  return res.data;
}

async function labelIds(gmail: gmail_v1.Gmail, names: string[] = []) {
  if (!names.length) return [];
  const labels = (await gmail.users.labels.list({ userId: "me" })).data.labels ?? [];
  return names.map((n) => {
    const l = labels.find((x) => x.id === n || x.name?.toLowerCase() === n.toLowerCase());
    if (!l?.id) throw new Error(`Label not found: ${n}`);
    return l.id;
  });
}

/** Download a message's attachments (optionally only some of them) for re-attaching to a new message. */
async function fetchAttachments(gmail: gmail_v1.Gmail, messageId: string, message?: gmail_v1.Schema$Message, only?: string[]) {
  const m = message ?? (await gmail.users.messages.get({ userId: "me", id: messageId, format: "full" })).data;
  const wanted = attachments(m.payload).filter((a) => !only?.length || only.includes(a.attachmentId) || only.includes(a.filename));
  if (only?.length && !wanted.length) throw new Error(`No matching attachments on message ${messageId}`);
  const out: OutAttachment[] = [];
  let total = 0;
  for (const a of wanted) {
    total += a.size;
    if (total > MAX_ATTACHMENT_BYTES) throw new Error("Attachments exceed Gmail's 25 MB message limit");
    const data = (await gmail.users.messages.attachments.get({ userId: "me", messageId, id: a.attachmentId })).data.data ?? "";
    out.push({ filename: a.filename, mimeType: a.mimeType, data: Buffer.from(data, "base64url") });
  }
  return out;
}

const attachmentInput = z.object({
  upload_id: z.string().optional().describe("From gmail_create_upload, after the file has been PUT to its link. Use this for any real file."),
  url: z.string().optional().describe("https URL the server fetches the file from itself, so the bytes never pass through the client. Only hosts in the deployer's FILE_TRANSFER_HOSTS are accepted."),
  content_base64: z.string().optional().describe("Inline base64. Only for files of a few KB; give exactly one of upload_id, url or content_base64."),
  filename: z.string().optional().describe("Required with content_base64; overrides the uploaded or fetched name otherwise"),
  mime_type: z.string().optional(),
  sha256: z.string().optional().describe("Expected SHA-256 (hex) of the file; the draft is refused if it differs"),
});
const attachFromInput = z.object({
  message_id: z.string().describe("Existing message in the same account"),
  attachments: z.array(z.string()).optional().describe("Attachment IDs or filenames to include; omit for all"),
});

/** Combine uploaded and re-used attachments for a draft. */
async function draftAttachments(
  gmail: gmail_v1.Gmail,
  uploaded: z.infer<typeof attachmentInput>[] = [],
  from?: z.infer<typeof attachFromInput>,
) {
  const out: OutAttachment[] = [];
  const sources: string[] = [];
  for (const a of uploaded) {
    if ([a.upload_id, a.url, a.content_base64].filter(Boolean).length !== 1) throw new Error("Each attachment needs exactly one of upload_id, url or content_base64");
    let att: OutAttachment;
    if (a.upload_id) {
      const u = await getUpload(a.upload_id);
      att = { filename: a.filename ?? u.filename, mimeType: a.mime_type ?? u.mimeType, data: u.data };
      sources.push("upload");
    } else if (a.url) {
      const f = await fetchFile(a.url, MAX_ATTACHMENT_BYTES);
      att = { filename: a.filename ?? f.filename, mimeType: a.mime_type ?? f.mimeType, data: f.data };
      sources.push(new URL(a.url).hostname);
    } else {
      if (!a.filename) throw new Error("filename is required with content_base64");
      att = { filename: a.filename, mimeType: a.mime_type ?? "application/octet-stream", data: Buffer.from(a.content_base64!, "base64") };
      sources.push("inline");
    }
    if (a.sha256 && a.sha256.toLowerCase() !== sha256(att.data)) throw new Error(`SHA-256 mismatch for ${att.filename}`);
    out.push(att);
  }
  if (from) {
    const reused = await fetchAttachments(gmail, from.message_id, undefined, from.attachments);
    out.push(...reused);
    sources.push(...reused.map(() => `message ${from.message_id}`));
  }
  const total = out.reduce((n, a) => n + a.data.length, 0);
  if (total > MAX_ATTACHMENT_BYTES) throw new Error("Attachments exceed Gmail's 25 MB message limit");
  return out.map((a, i) => Object.assign(a, { source: sources[i] }));
}

/** What a draft tool reports back about its attachments, so a reviewer can check them. */
const attachmentReport = (atts: (OutAttachment & { source?: string })[]) =>
  atts.map((a) => ({ filename: a.filename, size_bytes: a.data.length, sha256: sha256(a.data), source: a.source }));

/** Build a Gmail-style inline forward of a message, re-attaching its attachments. */
async function buildForward(gmail: gmail_v1.Gmail, account: Account, messageId: string, to: string[], note?: string) {
  const m = (await gmail.users.messages.get({ userId: "me", id: messageId, format: "full" })).data;
  const { text, html } = bodies(m.payload);
  const fields = ["From", "Date", "Subject", "To", "Cc"]
    .map((h) => [h, header(m, h)] as const)
    .filter(([, v]) => v);
  const hdrText = `---------- Forwarded message ---------\n${fields.map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n`;
  const hdrHtml = `<div>---------- Forwarded message ---------<br>${fields.map(([k, v]) => `${k}: ${escapeHtml(v)}`).join("<br>")}</div><br>`;
  const notePrefix = note ? `${note}\n\n` : "";

  const atts = await fetchAttachments(gmail, messageId, m);

  const subject = header(m, "Subject");
  const raw = buildMime({
    from: account.email,
    to,
    subject: /^fwd?:/i.test(subject) ? subject : `Fwd: ${subject}`,
    text: notePrefix + hdrText + (text || htmlToText(html)),
    html: html ? `${note ? `<div>${escapeHtml(note).replace(/\n/g, "<br>")}</div><br>` : ""}${hdrHtml}${html}` : undefined,
    attachments: atts,
  });
  return { raw, subject, attachmentCount: atts.length };
}

export function registerGmailTools(server: McpServer) {
  server.registerTool(
    "gmail_search",
    {
      title: "Search Gmail",
      description:
        'Search messages with Gmail query syntax (e.g. "is:unread newer_than:1d", "from:bob has:attachment"). Use account="all" to search every connected mailbox. Returns headers and snippets; use gmail_read_thread for full content.',
      inputSchema: {
        account: accountOrAllArg,
        query: z.string().describe("Gmail search query"),
        max_results: z.number().int().min(1).max(100).default(20).describe("Per account"),
        page_token: z.string().optional().describe("Only valid for a single account"),
      },
      annotations: RO,
    },
    safe(async ({ account, query, max_results, page_token }) => {
      const accounts = await resolve(account, true);
      const results = await fanOut(accounts, async (a) => {
        const gmail = await gmailFor(a.label);
        const list = await gmail.users.messages.list({ userId: "me", q: query, maxResults: max_results, pageToken: accounts.length === 1 ? page_token : undefined });
        const msgs = await Promise.all(
          (list.data.messages ?? []).map(async (m) =>
            summarise((await gmail.users.messages.get({ userId: "me", id: m.id!, format: "metadata", metadataHeaders: ["From", "To", "Cc", "Subject", "Date", "Authentication-Results"] })).data, false),
          ),
        );
        return { messages: msgs, nextPageToken: list.data.nextPageToken ?? undefined };
      });
      return ok(accounts.length === 1 ? { account: results[0].account, ...(results[0].result ?? { error: results[0].error }) } : results);
    }),
  );

  server.registerTool(
    "gmail_read_thread",
    {
      title: "Read Gmail thread",
      description: "Read every message in a thread, with bodies and attachment metadata.",
      inputSchema: { account: accountArg, thread_id: z.string() },
      annotations: RO,
    },
    safe(async ({ account, thread_id }) => {
      const a = await resolveOne(account);
      const t = (await (await gmailFor(a.label)).users.threads.get({ userId: "me", id: thread_id, format: "full" })).data;
      return ok({ account: a.label, threadId: t.id, messages: (t.messages ?? []).map((m) => summarise(m, true)) });
    }),
  );

  server.registerTool(
    "gmail_read_message",
    {
      title: "Read Gmail message",
      description: "Read one message with body and attachment metadata.",
      inputSchema: { account: accountArg, message_id: z.string() },
      annotations: RO,
    },
    safe(async ({ account, message_id }) => {
      const a = await resolveOne(account);
      const m = (await (await gmailFor(a.label)).users.messages.get({ userId: "me", id: message_id, format: "full" })).data;
      return ok({ account: a.label, ...summarise(m, true) });
    }),
  );

  server.registerTool(
    "gmail_get_attachment",
    {
      title: "Get Gmail attachment",
      description:
        "Fetch an attachment. Text files are returned as text, images as images, and PDF, Word, Excel and PowerPoint files (.pdf, .docx, .xlsx, .pptx) as their extracted text. Other files, and scanned PDFs with no text layer, come back as an embedded base64 resource.",
      inputSchema: {
        account: accountArg,
        message_id: z.string(),
        attachment_id: z.string(),
        filename: z.string().optional(),
        mime_type: z.string().optional(),
        raw: z.boolean().default(false).describe("Return PDF/Word/Excel/PowerPoint files as the original file instead of extracted text"),
      },
      annotations: RO,
    },
    safe(async ({ account, message_id, attachment_id, filename, mime_type, raw }) => {
      const a = await resolveOne(account);
      const gmail = await gmailFor(a.label);
      if (!mime_type || !filename) {
        const m = (await gmail.users.messages.get({ userId: "me", id: message_id, format: "full" })).data;
        // Gmail can hand out a different attachment ID on each fetch, so fall back to the only attachment.
        const all = attachments(m.payload);
        const meta = all.find((x) => x.attachmentId === attachment_id) ?? (all.length === 1 ? all[0] : undefined);
        mime_type ??= meta?.mimeType;
        filename ??= meta?.filename;
      }
      const data = (await gmail.users.messages.attachments.get({ userId: "me", messageId: message_id, id: attachment_id })).data.data ?? "";
      const buf = Buffer.from(data, "base64url");
      const mt = mime_type ?? "application/octet-stream";
      if (isTextMime(mt)) return ok(buf.toString("utf8"));
      if (/^image\//.test(mt)) return { content: [{ type: "image", data: buf.toString("base64"), mimeType: mt }] };
      const office = raw ? undefined : officeText(buf, mt, filename);
      if (office) {
        return ok(`${filename ?? "Attachment"} (.${office.kind}, ${buf.length} bytes). Extracted text only: formatting, images, charts and formulas are not included. Pass raw: true for the original file.\n\n${office.text}`);
      }
      let note: string | undefined;
      if (!raw && isPdf(buf, mt, filename)) {
        const pdf = await pdfText(buf).catch(() => undefined);
        if (pdf?.text) {
          return ok(`${filename ?? "Attachment"} (PDF, ${pdf.pages} pages, ${buf.length} bytes). Extracted text only: layout, images and scanned pages are not included. Pass raw: true for the original file.\n\n${pdf.text}`);
        }
        note = pdf ? "This PDF has no text layer (probably scanned), so the original file is returned." : "The PDF text could not be read, so the original file is returned.";
      }
      return {
        content: [
          ...(note ? [{ type: "text" as const, text: note }] : []),
          { type: "resource", resource: { uri: `attachment://${a.label}/${message_id}/${encodeURIComponent(filename ?? attachment_id)}`, mimeType: mt, blob: buf.toString("base64") } },
        ],
      };
    }),
  );

  server.registerTool(
    "gmail_list_labels",
    { title: "List Gmail labels", description: "List labels for an account.", inputSchema: { account: accountArg }, annotations: RO },
    safe(async ({ account }) => {
      const a = await resolveOne(account);
      const labels = (await (await gmailFor(a.label)).users.labels.list({ userId: "me" })).data.labels ?? [];
      return ok(labels.map((l) => ({ id: l.id, name: l.name, type: l.type })));
    }),
  );

  server.registerTool(
    "gmail_create_label",
    { title: "Create Gmail label", description: "Create a label (use / for nesting, e.g. Clients/Acme).", inputSchema: { account: accountArg, name: z.string() }, annotations: WRITE },
    safe(async ({ account, name }) => {
      const a = await resolveOne(account);
      const l = (await (await gmailFor(a.label)).users.labels.create({ userId: "me", requestBody: { name, labelListVisibility: "labelShow", messageListVisibility: "show" } })).data;
      await audit("gmail_create_label", a.label, { name });
      return ok({ id: l.id, name: l.name });
    }),
  );

  server.registerTool(
    "gmail_modify",
    {
      title: "Label / archive / mark Gmail",
      description: "Add or remove labels on messages or threads, with shortcuts for archive, read/unread and star.",
      inputSchema: {
        account: accountArg,
        message_ids: z.array(z.string()).optional(),
        thread_ids: z.array(z.string()).optional(),
        add_labels: z.array(z.string()).optional().describe("Label names or IDs"),
        remove_labels: z.array(z.string()).optional().describe("Label names or IDs"),
        archive: z.boolean().optional(),
        mark_read: z.boolean().optional().describe("true = read, false = unread"),
        star: z.boolean().optional().describe("true = star, false = unstar"),
      },
      annotations: WRITE,
    },
    safe(async (args) => {
      const a = await resolveOne(args.account);
      const gmail = await gmailFor(a.label);
      const add = await labelIds(gmail, args.add_labels);
      const remove = await labelIds(gmail, args.remove_labels);
      if (args.archive) remove.push("INBOX");
      if (args.mark_read === true) remove.push("UNREAD");
      if (args.mark_read === false) add.push("UNREAD");
      if (args.star === true) add.push("STARRED");
      if (args.star === false) remove.push("STARRED");
      if (!add.length && !remove.length) throw new Error("Nothing to change");
      if (!args.message_ids?.length && !args.thread_ids?.length) throw new Error("Provide message_ids or thread_ids");
      if (args.message_ids?.length) {
        await gmail.users.messages.batchModify({ userId: "me", requestBody: { ids: args.message_ids, addLabelIds: add, removeLabelIds: remove } });
      }
      for (const id of args.thread_ids ?? []) {
        await gmail.users.threads.modify({ userId: "me", id, requestBody: { addLabelIds: add, removeLabelIds: remove } });
      }
      await audit("gmail_modify", a.label, { messages: args.message_ids, threads: args.thread_ids, add, remove });
      return ok({ account: a.label, added: add, removed: remove, messages: args.message_ids?.length ?? 0, threads: args.thread_ids?.length ?? 0 });
    }),
  );

  server.registerTool(
    "gmail_trash",
    {
      title: "Trash / untrash Gmail",
      description: "Move messages or threads to Trash (recoverable for 30 days), or restore them.",
      inputSchema: {
        account: accountArg,
        message_ids: z.array(z.string()).optional(),
        thread_ids: z.array(z.string()).optional(),
        restore: z.boolean().default(false).describe("true to untrash"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    safe(async ({ account, message_ids, thread_ids, restore }) => {
      const a = await resolveOne(account);
      const gmail = await gmailFor(a.label);
      for (const id of message_ids ?? []) {
        if (restore) await gmail.users.messages.untrash({ userId: "me", id });
        else await gmail.users.messages.trash({ userId: "me", id });
      }
      for (const id of thread_ids ?? []) {
        if (restore) await gmail.users.threads.untrash({ userId: "me", id });
        else await gmail.users.threads.trash({ userId: "me", id });
      }
      await audit(restore ? "gmail_untrash" : "gmail_trash", a.label, { message_ids, thread_ids });
      return ok({ account: a.label, restored: restore, messages: message_ids?.length ?? 0, threads: thread_ids?.length ?? 0 });
    }),
  );

  // ---- Drafts and sending ----

  server.registerTool(
    "gmail_list_drafts",
    { title: "List Gmail drafts", description: "List drafts for an account.", inputSchema: { account: accountArg, max_results: z.number().int().min(1).max(50).default(20) }, annotations: RO },
    safe(async ({ account, max_results }) => {
      const a = await resolveOne(account);
      const gmail = await gmailFor(a.label);
      const list = (await gmail.users.drafts.list({ userId: "me", maxResults: max_results })).data.drafts ?? [];
      const drafts = await Promise.all(
        list.map(async (d) => {
          const full = (await gmail.users.drafts.get({ userId: "me", id: d.id!, format: "metadata" })).data;
          return { draftId: d.id, ...summarise(full.message!, false) };
        }),
      );
      return ok({ account: a.label, drafts });
    }),
  );

  server.registerTool(
    "gmail_create_upload",
    {
      title: "Create attachment upload link",
      description:
        "Get a one-time link for uploading a file to attach. PUT the raw bytes to upload_url (e.g. curl -sS -T <file> <upload_url>; max 24 MB), then pass { upload_id } in attachments of gmail_create_draft, gmail_update_draft or gmail_reply. Use this rather than content_base64 for anything but tiny files.",
      inputSchema: { filename: z.string(), mime_type: z.string().default("application/octet-stream") },
      annotations: WRITE,
    },
    safe(async ({ filename, mime_type }) => {
      const u = await createUpload(filename, mime_type);
      return ok({ ...u, method: "PUT", example: `curl -sS -T "<file>" "${u.upload_url}"` });
    }),
  );

  const attachFields = {
    attachments: z.array(attachmentInput).optional().describe("Files to attach"),
    attach_from: attachFromInput.optional().describe("Re-use attachments from an existing message"),
  };
  const draftFields = {
    to: emailList,
    cc: emailList.optional(),
    bcc: emailList.optional(),
    subject: z.string(),
    body: z.string().describe("Plain text body. One line per paragraph; do not hard-wrap lines."),
    html_body: z.string().optional().describe("Optional HTML version; generated from body when omitted"),
    ...attachFields,
  };

  server.registerTool(
    "gmail_create_draft",
    { title: "Create Gmail draft", description: "Create a new draft. Send it with gmail_send_draft.", inputSchema: { account: accountArg, ...draftFields, hold: holdArg }, annotations: WRITE },
    safe(async (args) => {
      const a = await resolveOne(args.account);
      const gmail = await gmailFor(a.label);
      const atts = await draftAttachments(gmail, args.attachments, args.attach_from);
      const raw = buildMime({ from: a.email, to: args.to, cc: args.cc, bcc: args.bcc, subject: args.subject, text: unwrap(args.body), html: args.html_body, attachments: atts });
      const d = await createDraft(gmail, raw);
      if (args.hold) await holdDraft(a.label, d.id!);
      const report = attachmentReport(atts);
      await audit("gmail_create_draft", a.label, { draftId: d.id, to: args.to, subject: args.subject, hold: args.hold, attachments: report });
      return ok({ account: a.label, draftId: d.id, messageId: d.message?.id, held: args.hold || undefined, webLink: draftLink(a.email, d.message?.id), attachments: report });
    }),
  );

  server.registerTool(
    "gmail_update_draft",
    { title: "Update Gmail draft", description: "Replace a draft's content entirely, including attachments (pass them again to keep them). A held draft stays held.", inputSchema: { account: accountArg, draft_id: z.string(), ...draftFields, hold: holdArg }, annotations: WRITE },
    safe(async (args) => {
      const a = await resolveOne(args.account);
      const gmail = await gmailFor(a.label);
      const existing = (await gmail.users.drafts.get({ userId: "me", id: args.draft_id, format: "metadata" })).data;
      const atts = await draftAttachments(gmail, args.attachments, args.attach_from);
      const raw = buildMime({
        from: a.email, to: args.to, cc: args.cc, bcc: args.bcc, subject: args.subject, text: unwrap(args.body), html: args.html_body, attachments: atts,
        inReplyTo: header(existing.message, "In-Reply-To") || undefined, references: header(existing.message, "References") || undefined,
      });
      const d = (await gmail.users.drafts.update({
        userId: "me", id: args.draft_id,
        requestBody: { id: args.draft_id, message: existing.message?.threadId ? { threadId: existing.message.threadId } : {} },
        media: { mimeType: "message/rfc822", body: raw },
      })).data;
      if (args.hold) await holdDraft(a.label, d.id!);
      const report = attachmentReport(atts);
      await audit("gmail_update_draft", a.label, { draftId: d.id, hold: args.hold, attachments: report });
      return ok({ account: a.label, draftId: d.id, held: (await isHeld(a.label, d.id!)) || undefined, webLink: draftLink(a.email, d.message?.id), attachments: report });
    }),
  );

  server.registerTool(
    "gmail_delete_draft",
    { title: "Delete Gmail draft", description: "Delete a draft.", inputSchema: { account: accountArg, draft_id: z.string() }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } },
    safe(async ({ account, draft_id }) => {
      const a = await resolveOne(account);
      await (await gmailFor(a.label)).users.drafts.delete({ userId: "me", id: draft_id });
      await releaseDraft(a.label, draft_id);
      await audit("gmail_delete_draft", a.label, { draft_id });
      return ok({ account: a.label, deleted: draft_id });
    }),
  );

  server.registerTool(
    "gmail_send_draft",
    {
      title: "Send Gmail draft",
      description: "Send an existing draft. This is the only way to send new mail, replies or forwards to arbitrary recipients. Refuses drafts created with hold: true; those can only be sent by a person from Gmail.",
      inputSchema: { account: accountArg, draft_id: z.string() },
      annotations: SENDS,
    },
    safe(async ({ account, draft_id }) => {
      const a = await resolveOne(account);
      if (await isHeld(a.label, draft_id)) {
        await audit("gmail_send_draft_refused", a.label, { draft_id, reason: "held" });
        throw new Error("This draft is on hold and can only be sent by a person from Gmail.");
      }
      const gmail = await gmailFor(a.label);
      const draft = (await gmail.users.drafts.get({ userId: "me", id: draft_id, format: "metadata" })).data;
      const m = (await gmail.users.drafts.send({ userId: "me", requestBody: { id: draft_id } })).data;
      await audit("gmail_send_draft", a.label, { draft_id, messageId: m.id, to: header(draft.message, "To"), subject: header(draft.message, "Subject") });
      return ok({ account: a.label, sent: true, messageId: m.id, threadId: m.threadId, to: header(draft.message, "To"), subject: header(draft.message, "Subject") });
    }),
  );

  server.registerTool(
    "gmail_reply",
    {
      title: "Draft Gmail reply",
      description: "Create a reply draft in the original thread (with quoted original), optionally with attachments. Send it with gmail_send_draft.",
      inputSchema: {
        account: accountArg,
        message_id: z.string().describe("Message being replied to"),
        body: z.string().describe("Plain text. One line per paragraph; do not hard-wrap lines."),
        reply_all: z.boolean().default(false),
        cc: emailList.optional().describe("Extra Cc recipients"),
        include_quote: z.boolean().default(true),
        ...attachFields,
        hold: holdArg,
      },
      annotations: WRITE,
    },
    safe(async ({ account, message_id, body, reply_all, cc, include_quote, attachments: uploaded, attach_from, hold }) => {
      const a = await resolveOne(account);
      const gmail = await gmailFor(a.label);
      const m = (await gmail.users.messages.get({ userId: "me", id: message_id, format: "full" })).data;
      const self = a.email.toLowerCase();
      const split = (s: string) => s.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map((x) => x.trim()).filter(Boolean);
      const notSelf = (x: string) => !x.toLowerCase().includes(self);
      const fromSelf = header(m, "From").toLowerCase().includes(self);
      let to = fromSelf ? split(header(m, "To")) : [header(m, "Reply-To") || header(m, "From")];
      let ccList = cc ?? [];
      if (reply_all) {
        const extra = [...(fromSelf ? [] : split(header(m, "To"))), ...split(header(m, "Cc"))].filter(notSelf);
        ccList = [...new Set([...ccList, ...extra.filter((x) => !to.includes(x))])];
      }
      to = to.filter(Boolean);
      const subject = header(m, "Subject");
      const msgId = header(m, "Message-ID") || header(m, "Message-Id");
      const refs = [header(m, "References"), msgId].filter(Boolean).join(" ");
      let text = unwrap(body);
      if (include_quote) {
        const { text: ot, html: oh } = bodies(m.payload);
        const orig = (ot || htmlToText(oh)).slice(0, 10000);
        text += `\n\nOn ${header(m, "Date")}, ${header(m, "From")} wrote:\n${orig.split("\n").map((l) => `> ${l}`).join("\n")}`;
      }
      const atts = await draftAttachments(gmail, uploaded, attach_from);
      const raw = buildMime({ from: a.email, to, cc: ccList, subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`, text, inReplyTo: msgId, references: refs, attachments: atts });
      const d = await createDraft(gmail, raw, m.threadId ?? undefined);
      if (hold) await holdDraft(a.label, d.id!);
      const report = attachmentReport(atts);
      await audit("gmail_reply", a.label, { draftId: d.id, inReplyTo: message_id, to, cc: ccList, hold, attachments: report });
      return ok({
        account: a.label, draftId: d.id, messageId: d.message?.id, to, cc: ccList, held: hold || undefined, webLink: draftLink(a.email, d.message?.id), attachments: report,
        note: hold ? "Draft created and held: a person must send it from Gmail." : "Draft created. Use gmail_send_draft to send.",
      });
    }),
  );

  server.registerTool(
    "gmail_forward",
    {
      title: "Draft Gmail forward",
      description: "Create a forward draft (inline, attachments included) to any recipient. Send it with gmail_send_draft. If the destination is on the deployer allowlist, forward_to_allowlist sends immediately instead.",
      inputSchema: { account: accountArg, message_id: z.string(), to: emailList, note: z.string().optional(), hold: holdArg },
      annotations: WRITE,
    },
    safe(async ({ account, message_id, to, note, hold }) => {
      const a = await resolveOne(account);
      const gmail = await gmailFor(a.label);
      const f = await buildForward(gmail, a, message_id, to, note);
      const d = await createDraft(gmail, f.raw);
      if (hold) await holdDraft(a.label, d.id!);
      await audit("gmail_forward_draft", a.label, { draftId: d.id, message_id, to, hold });
      return ok({
        account: a.label, draftId: d.id, subject: f.subject, attachments: f.attachmentCount, held: hold || undefined, webLink: draftLink(a.email, d.message?.id),
        note: hold ? "Draft created and held: a person must send it from Gmail." : "Draft created. Use gmail_send_draft to send.",
      });
    }),
  );

  // Optional: server-to-server export to hosts the deployer allows, so large files never pass through the client.
  if (transferEnabled()) {
    const putUrlArg = z.string().describe(`https upload URL (PUT). Allowed hosts: ${config.fileTransferHosts.join(", ")}`);
    server.registerTool(
      "gmail_export_attachments",
      {
        title: "Export Gmail attachments to URLs",
        description: "Copy attachments straight from Gmail to upload URLs (HTTP PUT), server to server, so the bytes never pass through the client. Returns each file's name, size and SHA-256. Inline parts (marked inline in read results) are usually signature images.",
        inputSchema: {
          account: accountArg,
          message_id: z.string(),
          targets: z.array(z.object({ attachment_id: z.string().describe("Attachment ID or filename"), put_url: putUrlArg })).min(1).max(25),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      safe(async ({ account, message_id, targets }) => {
        targets.forEach((t) => checkUrl(t.put_url));
        const a = await resolveOne(account);
        const gmail = await gmailFor(a.label);
        const m = (await gmail.users.messages.get({ userId: "me", id: message_id, format: "full" })).data;
        const all = attachments(m.payload);
        const results = [];
        for (const t of targets) {
          const meta = all.find((x) => x.attachmentId === t.attachment_id || x.filename === t.attachment_id) ?? (all.length === 1 ? all[0] : undefined);
          try {
            if (!meta) throw new Error("No such attachment on this message");
            const data = Buffer.from((await gmail.users.messages.attachments.get({ userId: "me", messageId: message_id, id: meta.attachmentId })).data.data ?? "", "base64url");
            await putFile(t.put_url, data, meta.mimeType);
            results.push({ attachment_id: t.attachment_id, filename: meta.filename, size_bytes: data.length, sha256: sha256(data), status: "exported" });
          } catch (e: any) {
            results.push({ attachment_id: t.attachment_id, filename: meta?.filename, status: "failed", error: e?.message ?? String(e) });
          }
        }
        await audit("gmail_export_attachments", a.label, { message_id, results });
        return ok({ account: a.label, message_id, results });
      }),
    );

    server.registerTool(
      "gmail_export_message",
      {
        title: "Export Gmail message as .eml",
        description: "Copy the whole original message (headers, body and attachments) as a .eml file straight to an upload URL (HTTP PUT), server to server. Returns its size and SHA-256.",
        inputSchema: { account: accountArg, message_id: z.string(), put_url: putUrlArg },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      safe(async ({ account, message_id, put_url }) => {
        checkUrl(put_url);
        const a = await resolveOne(account);
        const m = (await (await gmailFor(a.label)).users.messages.get({ userId: "me", id: message_id, format: "raw" })).data;
        const data = Buffer.from(m.raw ?? "", "base64url");
        await putFile(put_url, data, "message/rfc822");
        const result = { message_id, size_bytes: data.length, sha256: sha256(data), status: "exported" };
        await audit("gmail_export_message", a.label, result);
        return ok({ account: a.label, ...result });
      }),
    );
  }

  // Optional: immediate forwarding to a fixed allowlist (e.g. an agent's inbox), so it can be auto-approved safely.
  if (!config.forwardAllowlist.length) return;
  server.registerTool(
    "forward_to_allowlist",
    {
      title: "Forward to allowlisted address",
      description: `Immediately forward one or more messages (inline, with attachments) to an allowlisted address. Allowed destinations: ${config.forwardAllowlist.join(", ")}. Cannot send anywhere else; use gmail_forward for other recipients.`,
      inputSchema: {
        account: accountArg,
        message_ids: z.array(z.string()).min(1).max(25),
        to: z.string().optional().describe(`Destination; defaults to ${config.forwardAllowlist[0]}`),
        note: z.string().optional().describe("Optional context added above the forwarded message"),
      },
      annotations: SENDS,
    },
    safe(async ({ account, message_ids, to, note }) => {
      const dest = (to ?? config.forwardAllowlist[0]).trim().toLowerCase();
      if (!config.forwardAllowlist.includes(dest)) {
        throw new Error(`Destination ${to} is not allowlisted. Allowed: ${config.forwardAllowlist.join(", ")}. Use gmail_forward for other recipients.`);
      }
      const a = await resolveOne(account);
      const gmail = await gmailFor(a.label);
      const results = [];
      for (const id of message_ids) {
        try {
          const f = await buildForward(gmail, a, id, [dest], note);
          const sent = await send(gmail, f.raw);
          results.push({ message_id: id, subject: f.subject, sent: true, sentMessageId: sent.id });
        } catch (e: any) {
          results.push({ message_id: id, sent: false, error: e?.message ?? String(e) });
        }
      }
      await audit("forward_to_allowlist", a.label, { to: dest, results });
      return ok({ account: a.label, to: dest, results });
    }),
  );

  server.registerTool(
    "send_to_allowlist",
    {
      title: "Send to allowlisted address",
      description: `Immediately send a new plain-text email to an allowlisted address, with no draft step. Allowed recipients: ${config.forwardAllowlist.join(", ")}. Refuses any other recipient; use gmail_create_draft for everyone else.`,
      inputSchema: {
        account: accountArg,
        to: z.string().describe(`Recipient; must be one of ${config.forwardAllowlist.join(", ")}`),
        subject: z.string(),
        body: z.string().describe("Plain text. One line per paragraph; do not hard-wrap lines."),
        headers: z.record(z.string(), z.string()).optional().describe('Optional custom headers whose names start with "X-", e.g. a reference id to match the reply later'),
      },
      annotations: SENDS,
    },
    safe(async ({ account, to, subject, body, headers }) => {
      const dest = to.trim().toLowerCase();
      if (!config.forwardAllowlist.includes(dest)) {
        throw new Error(`Recipient ${to} is not allowlisted. Allowed: ${config.forwardAllowlist.join(", ")}. Use gmail_create_draft for other recipients.`);
      }
      for (const [k, v] of Object.entries(headers ?? {})) {
        if (!/^X-[A-Za-z0-9-]+$/.test(k)) throw new Error(`Header ${k} is not allowed; only X- headers can be set`);
        if (/[\r\n]/.test(v)) throw new Error(`Header ${k} contains a line break`);
      }
      if (/[\r\n]/.test(subject)) throw new Error("Subject contains a line break");
      const a = await resolveOne(account);
      const sent = await send(await gmailFor(a.label), buildMime({ from: a.email, to: [dest], subject, text: unwrap(body), extraHeaders: headers }));
      await audit("send_to_allowlist", a.label, { to: dest, subject, headers, messageId: sent.id });
      return ok({ account: a.label, to: dest, sent: true, messageId: sent.id, threadId: sent.threadId });
    }),
  );
}
