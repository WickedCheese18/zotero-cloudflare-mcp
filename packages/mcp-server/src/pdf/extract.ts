import { extractText, getDocumentProxy } from "unpdf";

export interface Extracted {
  pages: string[];
  totalPages: number;
  method: "unpdf" | "workers-ai";
  /** True when the PDF has (almost) no text layer, e.g. a scan. */
  noTextLayer: boolean;
}

/** Below this many characters per page on average we treat the PDF as scanned. */
const MIN_CHARS_PER_PAGE = 40;

export function cleanPage(text: string): string {
  return text
    .replaceAll("\u0000", "")
    .replace(/([a-z])-\n([a-z])/g, "$1$2") // re-join words hyphenated across lines
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function looksScanned(pages: string[]): boolean {
  const chars = pages.reduce((n, p) => n + p.replace(/\s/g, "").length, 0);
  return chars < Math.max(1, pages.length) * MIN_CHARS_PER_PAGE;
}

/**
 * Extract text page by page with unpdf (PDF.js). If that fails and a Workers AI
 * binding is available, fall back to env.AI.toMarkdown(), which returns one block
 * of text without page boundaries.
 */
export async function extractPdf(bytes: Uint8Array, ai?: Ai): Promise<Extracted> {
  let firstError: unknown;
  try {
    const pdf = await getDocumentProxy(bytes);
    try {
      const { totalPages, text } = await extractText(pdf, { mergePages: false });
      const pages = text.map(cleanPage);
      return { pages, totalPages, method: "unpdf", noTextLayer: looksScanned(pages) };
    } finally {
      await (pdf as { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
    }
  } catch (err) {
    firstError = err;
  }
  if (ai) {
    const [result] = await ai.toMarkdown([{ name: "document.pdf", blob: new Blob([bytes], { type: "application/pdf" }) }]);
    if (result && result.format === "markdown") {
      const pages = [cleanPage(result.data)];
      return { pages, totalPages: 0, method: "workers-ai", noTextLayer: looksScanned(pages) };
    }
  }
  throw new Error(`Could not read this PDF (${firstError instanceof Error ? firstError.message : "unknown error"})`);
}
