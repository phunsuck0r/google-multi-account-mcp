import { inflateRawSync } from "node:zlib";

// Plain-text extraction for Word, Excel and PowerPoint (OOXML) attachments, so any MCP client
// can read them. Text only: formatting, images, charts and formulas are dropped.

const OFFICE_TYPES: Record<string, "docx" | "xlsx" | "pptx"> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};
const OFFICE_EXT = /\.(docx|xlsx|pptx)$/i;

/** Which Office format a file is, by MIME type or, failing that (e.g. octet-stream), by extension. */
export function officeKind(mimeType: string, filename?: string) {
  const byType = OFFICE_TYPES[mimeType.split(";")[0].trim().toLowerCase()];
  if (byType) return byType;
  const ext = filename?.match(OFFICE_EXT)?.[1].toLowerCase();
  return ext as "docx" | "xlsx" | "pptx" | undefined;
}

const MAX_ENTRY_BYTES = 50 * 1024 * 1024;

/** Read a zip archive's files (stored or deflated), keyed by path. Enough for Office files; no ZIP64. */
export function unzip(buf: Buffer): Map<string, Buffer> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a valid Office file (no zip directory found)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Corrupt Office file (bad zip directory)");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const rawSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (rawSize > MAX_ENTRY_BYTES) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    if (method === 0) out.set(name, data);
    else if (method === 8) out.set(name, inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES }));
  }
  return out;
}

const decode = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

const tidy = (s: string) => s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

function docxText(files: Map<string, Buffer>) {
  const xml = files.get("word/document.xml")?.toString("utf8");
  if (!xml) throw new Error("Word file has no document body");
  // Table cells become " | "-separated on one line per row; \u0001 marks a cell end.
  const text = decode(
    xml
      .replace(/<w:tab\/>/g, "\t")
      .replace(/<w:(br|cr)\b[^>]*\/>/g, "\n")
      .replace(/<\/w:p>/g, "\n")
      .replace(/<\/w:tc>/g, "\u0001")
      .replace(/<\/w:tr>/g, "\n")
      .replace(/<[^>]+>/g, ""),
  );
  return tidy(text.replace(/\n?\u0001/g, " | ").replace(/ \| *\n/g, "\n"));
}

/** "AB12" -> 27 (zero-based column index). */
const colIndex = (ref: string) => [...(ref.match(/^[A-Z]+/)?.[0] ?? "A")].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
const allText = (xml: string) => decode([...xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));

function xlsxText(files: Map<string, Buffer>) {
  const shared = [...(files.get("xl/sharedStrings.xml")?.toString("utf8") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => allText(m[1]));
  const workbook = files.get("xl/workbook.xml")?.toString("utf8") ?? "";
  const rels = files.get("xl/_rels/workbook.xml.rels")?.toString("utf8") ?? "";
  const target = new Map([...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => [m[0].match(/Id="([^"]+)"/)?.[1], m[0].match(/Target="([^"]+)"/)?.[1]]));
  const sheets = [...workbook.matchAll(/<sheet\b[^>]*>/g)].map((m) => ({
    name: decode(m[0].match(/name="([^"]*)"/)?.[1] ?? "Sheet"),
    path: (target.get(m[0].match(/r:id="([^"]+)"/)?.[1]) ?? "").replace(/^\/?(xl\/)?/, "xl/"),
  }));
  const out: string[] = [];
  for (const s of sheets) {
    const xml = files.get(s.path)?.toString("utf8");
    if (!xml) continue;
    const rows: string[] = [];
    for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      for (const c of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1];
        const inner = c[2] ?? "";
        const type = attrs.match(/\bt="([^"]+)"/)?.[1];
        const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        const value = type === "s" ? shared[Number(v)] ?? "" : type === "inlineStr" ? allText(inner) : v !== undefined ? decode(v) : "";
        const ref = attrs.match(/\br="([A-Z]+)\d+"/)?.[1];
        const i = ref ? colIndex(ref) : cells.length;
        while (cells.length < i) cells.push("");
        cells[i] = value;
      }
      if (cells.some((x) => x !== "")) rows.push(cells.join("\t"));
    }
    out.push(`## Sheet: ${s.name}\n${rows.join("\n")}`);
  }
  if (!out.length) throw new Error("Excel file has no readable sheets");
  return out.join("\n\n");
}

function pptxText(files: Map<string, Buffer>) {
  const slides = [...files.keys()]
    .map((k) => ({ k, n: Number(k.match(/^ppt\/slides\/slide(\d+)\.xml$/)?.[1]) }))
    .filter((s) => s.n)
    .sort((a, b) => a.n - b.n);
  if (!slides.length) throw new Error("PowerPoint file has no slides");
  return slides
    .map(({ k, n }) => {
      const xml = files.get(k)!.toString("utf8");
      const paras = [...xml.matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)]
        .map((p) => decode([...p[1].matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((t) => t[1]).join("")))
        .filter(Boolean);
      return `## Slide ${n}\n${paras.join("\n")}`;
    })
    .join("\n\n");
}

/**
 * Extract readable text from a .docx, .xlsx or .pptx file. Returns undefined when the file is not
 * one of those. The format comes from the MIME type or filename, or else from the archive's contents,
 * so files sent as application/octet-stream are still recognised.
 */
export function officeText(buf: Buffer, mimeType: string, filename?: string) {
  let kind = officeKind(mimeType, filename);
  if (!kind && buf.subarray(0, 4).toString("binary") !== "PK\x03\x04") return undefined;
  let files: Map<string, Buffer>;
  try {
    files = unzip(buf);
  } catch (e) {
    if (kind) throw e;
    return undefined;
  }
  kind ??= files.has("word/document.xml") ? "docx" : files.has("xl/workbook.xml") ? "xlsx" : files.has("ppt/presentation.xml") ? "pptx" : undefined;
  if (!kind) return undefined;
  return { kind, text: kind === "docx" ? docxText(files) : kind === "xlsx" ? xlsxText(files) : pptxText(files) };
}
