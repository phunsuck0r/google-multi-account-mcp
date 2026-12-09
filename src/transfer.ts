import { createHash } from "node:crypto";
import { config } from "./config.js";

// Server-to-server file transfer for attach-by-URL and export. The server fetches from or
// PUTs to URLs the client supplies, so every URL must be https on a host the deployer listed
// in FILE_TRANSFER_HOSTS (exact match), and redirects are refused: no reaching internal hosts.

export const transferEnabled = () => config.fileTransferHosts.length > 0;

export function checkUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`Not a valid URL: ${raw}`);
  }
  if (u.protocol !== "https:") throw new Error("Only https URLs are allowed");
  if (u.username || u.password) throw new Error("URLs with credentials are not allowed");
  if (!config.fileTransferHosts.includes(u.hostname.toLowerCase())) {
    throw new Error(`Host ${u.hostname} is not in FILE_TRANSFER_HOSTS. Allowed: ${config.fileTransferHosts.join(", ") || "none"}`);
  }
  return u;
}

export const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** Download a file from an allowed host, refusing anything over maxBytes. */
export async function fetchFile(raw: string, maxBytes: number) {
  const u = checkUrl(raw);
  const res = await fetch(u, { redirect: "error" });
  if (!res.ok) throw new Error(`Fetching ${u.hostname}${u.pathname} failed: HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > maxBytes) throw new Error(`File is ${declared} bytes; the limit is ${maxBytes}`);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of res.body ?? []) {
    total += c.length;
    if (total > maxBytes) throw new Error(`File exceeds the ${maxBytes}-byte limit`);
    chunks.push(Buffer.from(c));
  }
  const disposition = res.headers.get("content-disposition") ?? "";
  const named = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1] ?? /filename="?([^";]+)"?/i.exec(disposition)?.[1];
  const filename = named ? decodeURIComponent(named) : decodeURIComponent(u.pathname.split("/").pop() || "attachment");
  const mimeType = (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0].trim();
  return { data: Buffer.concat(chunks), filename, mimeType };
}

/** PUT bytes to an allowed host. */
export async function putFile(raw: string, data: Buffer, contentType: string) {
  const u = checkUrl(raw);
  const res = await fetch(u, { method: "PUT", body: new Uint8Array(data), headers: { "content-type": contentType }, redirect: "error" });
  if (!res.ok) throw new Error(`Upload to ${u.hostname} failed: HTTP ${res.status}`);
}
