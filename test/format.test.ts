import "./env.js";
import { test } from "node:test";
import assert from "node:assert/strict";

const { buildMime, htmlToText, summarise, unwrap, MAX_BODY, isTextMime, textToHtml } = await import("../src/mime.js");
const { cleanDescription } = await import("../src/tools/calendar.js");
const { encrypt, decrypt } = await import("../src/crypto.js");

test("buildMime produces a multipart message with encoded subject and attachment", () => {
  const raw = buildMime({
    from: "me@example.com",
    to: ["a@example.com"],
    cc: ["b@example.com"],
    subject: "Quarterly résumé",
    text: "Hello",
    html: "<p>Hello</p>",
    attachments: [{ filename: "notes.txt", mimeType: "text/plain", data: Buffer.from("hi") }],
  });
  assert.match(raw, /^From: me@example.com\r\n/);
  assert.match(raw, /Subject: =\?UTF-8\?B\?/);
  assert.match(raw, /multipart\/mixed/);
  assert.match(raw, /multipart\/alternative/);
  assert.match(raw, /filename="notes.txt"/);
  assert.ok(raw.includes(Buffer.from("Hello").toString("base64")));
});

test("buildMime rejects line breaks in headers and escapes quotes in attachment names", () => {
  const base = { from: "me@example.com", to: ["a@example.com"], subject: "Hi", text: "Hello" };
  assert.throws(() => buildMime({ ...base, to: ["a@example.com\r\nBcc: x@example.net"] }), /To must not contain line breaks/);
  assert.throws(() => buildMime({ ...base, cc: ["b@example.com\nBcc: x@example.net"] }), /Cc must not contain line breaks/);
  assert.throws(
    () => buildMime({ ...base, attachments: [{ filename: "a.txt", mimeType: "text/plain\r\nX-Evil: 1", data: Buffer.from("hi") }] }),
    /MIME type must not contain line breaks/,
  );
  // A line break in the subject is encoded, not rejected.
  assert.doesNotMatch(buildMime({ ...base, subject: "Hi\r\nX-Evil: 1" }), /X-Evil/);
  const raw = buildMime({ ...base, attachments: [{ filename: 'a"b.txt', mimeType: "text/plain", data: Buffer.from("hi") }] });
  assert.match(raw, /filename="a\\"b.txt"/);
});

test("htmlToText strips markup and decodes entities", () => {
  assert.equal(htmlToText("<style>x{}</style><p>Fish &amp; chips</p><br>Done"), "Fish & chips\n\nDone");
});

test("summarise prefers the plain-text body and lists attachments", () => {
  const b64 = (s: string) => Buffer.from(s).toString("base64url");
  const m = summarise(
    {
      id: "1",
      threadId: "t",
      payload: {
        headers: [{ name: "Subject", value: "Hi" }, { name: "From", value: "x@example.com" }],
        parts: [
          { mimeType: "text/plain", body: { data: b64("plain body") } },
          { mimeType: "text/html", body: { data: b64("<b>html</b>") } },
          { filename: "a.pdf", mimeType: "application/pdf", body: { attachmentId: "att1", size: 10 } },
        ],
      },
    },
    true,
  ) as any;
  assert.equal(m.subject, "Hi");
  assert.equal(m.body, "plain body");
  assert.deepEqual(m.attachments, [{ filename: "a.pdf", mimeType: "application/pdf", size: 10, attachmentId: "att1" }]);
});

test("cleanDescription drops conferencing boilerplate but keeps real notes", () => {
  const zoom = "Agenda: review numbers\n\nJoin Zoom Meeting\nhttps://zoom.us/j/1?pwd=x\nMeeting ID: 1\nPasscode: 2";
  assert.equal(cleanDescription(zoom, 300), "Agenda: review numbers");
  const teams = "\n" + "_".repeat(40) + "\nMicrosoft Teams meeting\nJoin: https://teams.microsoft.com/meet/1\n";
  assert.equal(cleanDescription(teams, 300), undefined);
  assert.equal(cleanDescription("x".repeat(400), 10), "xxxxxxxxxx…");
});

test("token encryption round-trips and is non-deterministic", () => {
  const a = encrypt("refresh-token");
  const b = encrypt("refresh-token");
  assert.notEqual(a, b);
  assert.equal(decrypt(a), "refresh-token");
});

test("toUtc reads local times in the given zone, including across DST", async () => {
  const { toUtc } = await import("../src/time.js");
  assert.equal(toUtc("2026-07-01T09:00", "Europe/London"), "2026-07-01T08:00:00.000Z");
  assert.equal(toUtc("2026-12-01T09:00", "Europe/London"), "2026-12-01T09:00:00.000Z");
  assert.equal(toUtc("2026-11-03", "America/New_York"), "2026-11-03T05:00:00.000Z");
  assert.equal(toUtc("2026-11-03T09:00:00+02:00", "UTC"), "2026-11-03T07:00:00.000Z");
  assert.equal(toUtc("2026-11-03T09:00:00Z", "Asia/Tokyo"), "2026-11-03T09:00:00.000Z");
  assert.throws(() => toUtc("next tuesday", "UTC"), /Invalid date-time/);
});

test("unwrap reflows hard-wrapped paragraphs but keeps short lines and quotes", () => {
  const wrapped = [
    "WITHOUT PREJUDICE AND SUBJECT TO CONTRACT", "", "Neave,", "",
    "Thanks for coming back to me. I'm happy to accept the changes to",
    "clauses 7.2 and 7.3, the legal fees at £908 plus VAT, and Philomena's",
    "details at Annex C.", "",
    "I've added a new clause 3.6 on your payslip and P45. Both will be sent",
    "to you by email once your final salary payment has been processed, and",
    "in any event by 31 December.", "", "Thanks", "", "Alex Example", "Director, Example Ltd",
    "", "> a quoted line from the earlier message that runs right up to width", "> and continues here",
  ].join("\n");
  assert.equal(
    unwrap(wrapped),
    [
      "WITHOUT PREJUDICE AND SUBJECT TO CONTRACT", "", "Neave,", "",
      "Thanks for coming back to me. I'm happy to accept the changes to clauses 7.2 and 7.3, the legal fees at £908 plus VAT, and Philomena's details at Annex C.", "",
      "I've added a new clause 3.6 on your payslip and P45. Both will be sent to you by email once your final salary payment has been processed, and in any event by 31 December.",
      "", "Thanks", "", "Alex Example", "Director, Example Ltd",
      "", "> a quoted line from the earlier message that runs right up to width", "> and continues here",
    ].join("\n"),
  );
  const flowing = "A paragraph already written as one long line, well past eighty characters, should be left exactly as it is.\n\nSecond.";
  assert.equal(unwrap(flowing), flowing);
});

test("summarise returns long bodies whole and flags only those past the cap", () => {
  const msg = (n: number) => ({ id: "1", payload: { mimeType: "text/plain", body: { data: Buffer.from("x".repeat(n)).toString("base64url") } } });
  const long = summarise(msg(150_000), true) as any;
  assert.equal(long.body.length, 150_000);
  assert.equal(long.bodyTruncated, undefined);
  const over = summarise(msg(MAX_BODY + 1), true) as any;
  assert.equal(over.body.length, MAX_BODY);
  assert.equal(over.bodyTruncated, true);
});

test("isTextMime treats Office files as binary, not text", () => {
  for (const t of ["text/plain", "text/csv; charset=utf-8", "application/json", "application/xml", "image/svg+xml", "application/ld+json", "text/markdown"]) {
    assert.equal(isTextMime(t), true, t);
  }
  for (const t of [
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/pdf", "application/zip", "application/octet-stream", "image/png",
  ]) {
    assert.equal(isTextMime(t), false, t);
  }
});

test("officeText extracts Word, Excel and PowerPoint text, recognising them by content", async () => {
  const { readFileSync } = await import("node:fs");
  const { officeText } = await import("../src/office.js");
  const fx = (f: string) => readFileSync(new URL(`./fixtures/${f}`, import.meta.url));

  const docx = officeText(fx("sample.docx"), "application/octet-stream");
  assert.equal(docx?.kind, "docx");
  assert.equal(docx?.text, "Test Agreement\nClause 1: fees are £908 & VAT.\nParty | Role\nAcme Ltd | Employer");

  const xlsx = officeText(fx("sample.xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.equal(xlsx?.text, "## Sheet: Orders & Co\nItem\tQty\tPrice\nWidget <A>\t3\t9.5\nGadget\t\t\t\tfar right\n\n## Sheet: Notes\nSecond sheet");

  const pptx = officeText(fx("sample.pptx"), "application/octet-stream", "deck.pptx");
  assert.equal(pptx?.text, "## Slide 1\nQuarterly review\nRevenue up & costs down\n\n## Slide 2\nNext steps\nHire two engineers");

  assert.equal(officeText(Buffer.from("%PDF-1.7"), "application/pdf", "x.pdf"), undefined);
  assert.equal(officeText(Buffer.from("PK\x03\x04junk", "binary"), "application/zip"), undefined, "non-Office zip is left alone");
  assert.throws(() => officeText(Buffer.from("not a zip"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document"), /Not a valid Office file/);
});

test("pdfText extracts a PDF's text page by page", async () => {
  const { readFileSync } = await import("node:fs");
  const { pdfText, isPdf } = await import("../src/pdf.js");
  const buf = readFileSync(new URL("./fixtures/sample.pdf", import.meta.url));
  assert.ok(isPdf(buf, "application/octet-stream"), "recognised by content");
  const r = await pdfText(buf);
  assert.equal(r.pages, 1);
  assert.match(r.text, /--- Page 1 ---\nQuote total 1,234\.00/);
});

test("authResults trusts only Gmail's own Authentication-Results header", async () => {
  const { authResults } = await import("../src/mime.js");
  const msg = (headers: { name: string; value: string }[]) => ({ payload: { headers: [{ name: "From", value: "Pat <Pat@Example.com>" }, ...headers] } });
  assert.deepEqual(
    authResults(msg([{ name: "Authentication-Results", value: "mx.google.com; dkim=pass header.i=@example.com; spf=pass smtp.mailfrom=pat@example.com; dmarc=pass (p=REJECT) header.from=example.com" }])),
    { from_address: "pat@example.com", spf: "pass", dkim: "pass", dmarc: "pass" },
  );
  assert.equal(authResults(msg([{ name: "Authentication-Results", value: "evil.example; dmarc=pass" }])), undefined, "sender-written copy ignored");
  assert.equal(authResults(msg([])), undefined);
  assert.equal(authResults(msg([{ name: "Authentication-Results", value: "mx.google.com; spf=softfail" }]))!.dmarc, "none");
});

test("attachments marks inline parts such as signature images", async () => {
  const { attachments } = await import("../src/mime.js");
  const list = attachments({
    parts: [
      { filename: "image001.png", mimeType: "image/png", headers: [{ name: "Content-Disposition", value: "inline; filename=image001.png" }], body: { attachmentId: "a", size: 1 } },
      { filename: "quote.pdf", mimeType: "application/pdf", headers: [{ name: "Content-Disposition", value: "attachment; filename=quote.pdf" }], body: { attachmentId: "b", size: 2 } },
    ],
  });
  assert.deepEqual(list.map((a) => [a.filename, a.inline]), [["image001.png", true], ["quote.pdf", undefined]]);
});

test("buildMime adds extra headers", () => {
  assert.match(buildMime({ to: ["a@example.com"], subject: "s", text: "t", extraHeaders: { "X-Ref": "abc" } }), /\r\nX-Ref: abc\r\n/);
});

test("checkUrl allows only https on listed hosts", async () => {
  const { checkUrl } = await import("../src/transfer.js");
  assert.equal(checkUrl("https://files.example.com/a/b.pdf?sig=1").hostname, "files.example.com");
  assert.throws(() => checkUrl("http://files.example.com/x"), /Only https/);
  assert.throws(() => checkUrl("https://files.example.com.evil.example/x"), /not in FILE_TRANSFER_HOSTS/);
  assert.throws(() => checkUrl("https://169.254.169.254/latest"), /not in FILE_TRANSFER_HOSTS/);
  assert.throws(() => checkUrl("https://u:p@files.example.com/x"), /credentials/);
  assert.throws(() => checkUrl("not a url"), /Not a valid URL/);
});

test("buildMime rejects line breaks and non-X- names in extra headers", () => {
  const base = { to: ["a@example.com"], subject: "s", text: "t" };
  assert.throws(() => buildMime({ ...base, extraHeaders: { "X-Ref": "a\r\nBcc: x@evil.example" } }), /line breaks/);
  assert.throws(() => buildMime({ ...base, extraHeaders: { Bcc: "x@evil.example" } }), /only X- headers/);
});

test("buildMime adds an HTML part to a plain-text body so Gmail does not hard-wrap it on send", () => {
  const long = "This sentence is long enough that a plain text compose window would wrap it well before the end of the line.";
  const raw = buildMime({ to: ["a@example.com"], subject: "Hi", text: `Hello,\n\n${long}\n\nThanks\nSam` });
  assert.match(raw, /multipart\/alternative/);
  assert.match(raw, /Content-Type: text\/plain/);
  assert.match(raw, /Content-Type: text\/html/);
  const html = textToHtml(`Hello,\n\n${long}\n\nThanks\nSam`);
  assert.ok(raw.includes(Buffer.from(html).toString("base64").slice(0, 76)));
  assert.equal(html, `<div dir="auto"><div>Hello,</div><br><div>${long}</div><br><div>Thanks<br>Sam</div></div>`);
});

test("textToHtml escapes markup and turns quoted lines into a blockquote", () => {
  const html = textToHtml("Yes <b>&</b>\r\n\r\nOn Mon, A wrote:\r\n> first\r\n>\r\n> > older");
  assert.equal(
    html,
    '<div dir="auto"><div>Yes &lt;b&gt;&amp;&lt;/b&gt;</div><br><div>On Mon, A wrote:</div>' +
      '<blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex"><div>first</div><br>' +
      '<blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex"><div>older</div></blockquote></blockquote></div>',
  );
});
