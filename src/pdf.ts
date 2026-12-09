import { extractText, getDocumentProxy } from "unpdf";

export const isPdf = (buf: Buffer, mimeType: string, filename?: string) =>
  /^application\/pdf$/i.test(mimeType.split(";")[0].trim()) || /\.pdf$/i.test(filename ?? "") || buf.subarray(0, 5).toString("latin1") === "%PDF-";

/**
 * Extract a PDF's text layer, page by page. Returns empty text for a scanned PDF (images only);
 * the caller then falls back to the original file.
 */
export async function pdfText(buf: Buffer) {
  const doc = await getDocumentProxy(new Uint8Array(buf));
  const { totalPages, text } = await extractText(doc, { mergePages: false });
  const pages = text.map((t, i) => `--- Page ${i + 1} ---\n${t.trim()}`);
  const hasText = text.some((t) => t.trim());
  return { pages: totalPages, text: hasText ? pages.join("\n\n") : "" };
}
