import "./env.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const { migrate, pool, q } = await import("../src/db.js");
const { createApp } = await import("../src/app.js");
const { completeLogin } = await import("../src/oauthProvider.js");

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
let server: Server;
let B: string;

before(async () => {
  await migrate();
  await q("truncate oauth_clients, pending, auth_codes, tokens, accounts, audit_log, uploads");
  server = createApp().listen(0);
  await new Promise((r) => server.once("listening", r));
  B = `http://localhost:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.close();
  await pool.end();
});

const form = (body: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(body),
});

async function register(redirect = CALLBACK) {
  return fetch(`${B}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
}

/** Run /authorize and return the pending sign-in id the server put in the Google state param. */
async function startAuthorize(clientId: string, challenge: string, state: string) {
  const res = await fetch(
    `${B}/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(CALLBACK)}` +
      `&code_challenge=${challenge}&code_challenge_method=S256&state=${state}`,
    { redirect: "manual" },
  );
  assert.equal(res.status, 302);
  const google = new URL(res.headers.get("location")!);
  assert.equal(google.host, "accounts.google.com");
  return google.searchParams.get("state")!.split(":")[1];
}

async function fullLogin() {
  const client = await (await register()).json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const pending = await startAuthorize(client.client_id, challenge, "s1");
  const back = new URL(await completeLogin(pending, "owner@example.com"));
  const code = back.searchParams.get("code")!;
  const tok = await (await fetch(`${B}/token`, form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id, redirect_uri: CALLBACK }))).json();
  return { client, code, verifier, tok };
}

async function mcp(token: string, body: unknown) {
  const res = await fetch(`${B}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : text);
}

test("publishes OAuth discovery metadata", async () => {
  const prm = await (await fetch(`${B}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.ok(prm.resource.endsWith("/mcp"));
  const as = await (await fetch(`${B}/.well-known/oauth-authorization-server`)).json();
  assert.ok(as.registration_endpoint);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
});

test("rejects unauthenticated MCP calls with a resource metadata pointer", async () => {
  const res = await fetch(`${B}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate") ?? "", /resource_metadata=/);
});

test("only allowlisted redirect hosts can register", async () => {
  assert.equal((await register()).status, 201);
  assert.equal((await register("http://localhost:33418/callback")).status, 201, "local clients like Claude Code");
  const bad = await register("https://evil.example.com/cb");
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "invalid_client_metadata");
  assert.equal((await register("http://claude.ai/cb")).status, 400, "non-loopback redirects must be https");
});

test("health and setup pages respond without exposing secrets", async () => {
  const health = await (await fetch(`${B}/healthz`)).json();
  assert.equal(health.ok, true);
  const html = await (await fetch(`${B}/setup`)).text();
  assert.match(html, /oauth\/google\/callback/);
  assert.ok(!html.includes(process.env.GOOGLE_CLIENT_SECRET!), "secret must not appear");
  assert.ok(!html.includes(process.env.ENCRYPTION_KEY!), "encryption key must not appear");
  assert.ok(!html.includes("owner@example.com"), "owner addresses must not appear");
});

test("non-owner Google identities are denied", async () => {
  const client = await (await register()).json();
  const pending = await startAuthorize(client.client_id, "x".repeat(43), "s0");
  const back = new URL(await completeLogin(pending, "someone-else@example.com"));
  assert.equal(back.searchParams.get("error"), "access_denied");
  assert.equal(back.searchParams.get("code"), null);
});

test("owner completes PKCE flow; codes are single use; refresh tokens rotate", async () => {
  const { client, code, verifier, tok } = await fullLogin();
  assert.ok(tok.access_token && tok.refresh_token);

  const reuse = await fetch(`${B}/token`, form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client.client_id }));
  assert.equal(reuse.status, 400);

  const r1 = await fetch(`${B}/token`, form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: client.client_id }));
  assert.equal(r1.status, 200);
  const r2 = await fetch(`${B}/token`, form({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: client.client_id }));
  assert.equal(r2.status, 400, "old refresh token must not be reusable");
});

test("authorised client can list tools and use admin tools", async () => {
  const { tok } = await fullLogin();
  const init = await mcp(tok.access_token, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  assert.equal(init.result.serverInfo.name, "google-multi-account");

  const tools = (await mcp(tok.access_token, { jsonrpc: "2.0", id: 2, method: "tools/list" })).result.tools.map((t: any) => t.name);
  for (const name of ["list_accounts", "add_account", "gmail_search", "gmail_send_draft", "calendar_list_events", "forward_to_allowlist", "send_to_allowlist", "gmail_export_attachments", "gmail_export_message"]) {
    assert.ok(tools.includes(name), `missing tool ${name}`);
  }

  const add = await mcp(tok.access_token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "add_account", arguments: { label: "work" } } });
  const link = JSON.parse(add.result.content[0].text).link as string;
  const connect = await fetch(link.replace("http://localhost:0", B), { redirect: "manual" });
  const consent = new URL(connect.headers.get("location")!);
  assert.equal(consent.searchParams.get("access_type"), "offline");
  assert.match(consent.searchParams.get("scope")!, /gmail\.modify/);
  assert.match(consent.searchParams.get("scope")!, /auth\/calendar/);

  const search = await mcp(tok.access_token, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "gmail_search", arguments: { query: "x" } } });
  assert.equal(search.result.isError, true);
  assert.match(search.result.content[0].text, /No mailboxes connected/);
});

test("forward_to_allowlist refuses destinations off the allowlist", async () => {
  const { tok } = await fullLogin();
  const res = await mcp(tok.access_token, {
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "forward_to_allowlist", arguments: { message_ids: ["1"], to: "someone@elsewhere.example" } },
  });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /not allowlisted/);
});

test("attachment uploads: one-time link takes raw bytes without passing them through the model", async () => {
  const { getUpload } = await import("../src/uploads.js");
  const { tok } = await fullLogin();
  const res = await mcp(tok.access_token, {
    jsonrpc: "2.0", id: 6, method: "tools/call",
    params: { name: "gmail_create_upload", arguments: { filename: "signed.pdf", mime_type: "application/pdf" } },
  });
  const { upload_id, upload_url } = JSON.parse(res.result.content[0].text);
  const url = (upload_url as string).replace("http://localhost:0", B);
  await assert.rejects(getUpload(upload_id), /Nothing has been uploaded/);

  const bytes = randomBytes(1024 * 1024);
  const put = await fetch(url, { method: "PUT", body: bytes });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).bytes, bytes.length);

  const stored = await getUpload(upload_id);
  assert.equal(stored.filename, "signed.pdf");
  assert.equal(stored.mimeType, "application/pdf");
  assert.ok(stored.data.equals(bytes));

  assert.equal((await fetch(url, { method: "PUT", body: "overwrite" })).status, 404, "link accepts one upload");
  assert.equal((await fetch(`${B}/uploads/nope`, { method: "PUT", body: "x" })).status, 404);

  await q("update uploads set expires_at = now() - interval '1 minute' where id=$1", [upload_id]);
  await assert.rejects(getUpload(upload_id), /not found or expired/);
});

test("draft tools accept upload_id attachments, including gmail_reply", async () => {
  const { tok } = await fullLogin();
  const list = await mcp(tok.access_token, { jsonrpc: "2.0", id: 7, method: "tools/list" });
  const props = (name: string) => list.result.tools.find((t: any) => t.name === name).inputSchema.properties;
  for (const name of ["gmail_create_draft", "gmail_update_draft", "gmail_reply"]) {
    assert.ok(props(name).attachments.items.properties.upload_id, `${name} takes upload_id`);
    assert.ok(props(name).attach_from, `${name} takes attach_from`);
    assert.ok(props(name).attachments.items.properties.url, `${name} takes url`);
    assert.ok(props(name).hold, `${name} takes hold`);
  }
});

test("send_to_allowlist refuses recipients off the allowlist and non-X- headers", async () => {
  const { tok } = await fullLogin();
  const call = (args: object, id: number) => mcp(tok.access_token, { jsonrpc: "2.0", id, method: "tools/call", params: { name: "send_to_allowlist", arguments: args } });
  const off = await call({ to: "someone@elsewhere.example", subject: "s", body: "b" }, 8);
  assert.equal(off.result.isError, true);
  assert.match(off.result.content[0].text, /not allowlisted/);
  const hdr = await call({ to: "agent@example.org", subject: "s", body: "b", headers: { Bcc: "x@elsewhere.example" } }, 9);
  assert.equal(hdr.result.isError, true);
  assert.match(hdr.result.content[0].text, /only X- headers/);
  const crlf = await call({ to: "agent@example.org", subject: "s", body: "b", headers: { "X-Ref": "a\r\nBcc: x@elsewhere.example" } }, 10);
  assert.match(crlf.result.content[0].text, /line break/);
});

test("export tools refuse upload URLs off FILE_TRANSFER_HOSTS before touching Gmail", async () => {
  const { tok } = await fullLogin();
  const res = await mcp(tok.access_token, {
    jsonrpc: "2.0", id: 11, method: "tools/call",
    params: { name: "gmail_export_message", arguments: { message_id: "1", put_url: "https://elsewhere.example/upload" } },
  });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /not in FILE_TRANSFER_HOSTS/);
});

test("held drafts are recorded per account and released on delete", async () => {
  const { holdDraft, isHeld, releaseDraft } = await import("../src/holds.js");
  await holdDraft("work", "d1");
  await holdDraft("work", "d1");
  assert.equal(await isHeld("work", "d1"), true);
  assert.equal(await isHeld("home", "d1"), false);
  await releaseDraft("work", "d1");
  assert.equal(await isHeld("work", "d1"), false);
});
