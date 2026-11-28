import { extractText, getDocumentProxy } from "unpdf";
import { z } from "zod";
import { cleanPage, looksScanned } from "../pdf/extract.js";
import { readCapped } from "../pdf/files.js";
import { saveExtractedText, type PipelineDeps } from "../pdf/fulltext.js";
import { matchReference } from "../pdf/match.js";
import { describeRisks, latin1, pdfjsScan, rawScan, type PdfDocLike } from "../pdf/safety.js";
import { md5hex, storeAttachment } from "../pdf/upload.js";
import { isPdfAttachment } from "../zotero/format.js";
import type { Item, ItemData } from "../zotero/types.js";

export const attachPdfSchema = z.object({
  key: z
    .string()
    .regex(/^[A-Z0-9]{8}$/)
    .describe("Key of the existing item to attach the PDF to"),
  url: z.string().url().describe("https link that downloads the PDF itself (not a landing page)"),
  title: z.string().max(200).default("Full Text PDF").describe("Attachment title shown in Zotero"),
});

export class AttachRefused extends Error {}

const DOWNLOAD_TIMEOUT_MS = 30_000;

/** Only public https URLs. (Workers can't reach private networks anyway; this is belt and braces.) */
export function checkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AttachRefused("Refused: that is not a valid URL");
  }
  if (url.protocol !== "https:") throw new AttachRefused("Refused: only https:// links are allowed");
  if (url.username || url.password) throw new AttachRefused("Refused: links with embedded credentials are not allowed");
  const host = url.hostname.toLowerCase();
  const privateHost =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal") ||
    host.endsWith(".local") ||
    /^(10|127|0)\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^169\.254\./.test(host) ||
    host.startsWith("[");
  if (privateHost) throw new AttachRefused("Refused: links to local or private network addresses are not allowed");
  return url;
}

export function looksLikePdf(bytes: Uint8Array): boolean {
  const head = latin1(bytes.subarray(0, 1024));
  return head.includes("%PDF-");
}

export async function download(url: URL, maxBytes: number): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await fetch(url.toString(), {
      redirect: "follow",
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      headers: { Accept: "application/pdf,*/*;q=0.5", "User-Agent": "zotero-cloudflare-mcp (PDF attach)" },
    });
  } catch {
    throw new AttachRefused("Refused: the download failed or took longer than 30 seconds");
  }
  if (res.url && !res.url.startsWith("https://")) {
    await res.body?.cancel();
    throw new AttachRefused("Refused: the link redirected to a non-https address");
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new AttachRefused(`Refused: the site answered with HTTP ${res.status}${res.status === 403 || res.status === 401 ? " (it may require a login or block automated downloads)" : ""}`);
  }
  const bytes = await readCapped(res, maxBytes).catch((err) => {
    throw new AttachRefused(`Refused: ${err instanceof Error ? err.message : "download failed"}`);
  });
  if (!looksLikePdf(bytes)) {
    const head = new TextDecoder().decode(bytes.subarray(0, 512)).toLowerCase();
    throw new AttachRefused(
      head.includes("<html") || head.includes("<!doctype")
        ? "Refused: the link returned a web page, not a PDF (probably a landing page, login or paywall). Find the direct PDF link"
        : "Refused: the downloaded file is not a PDF",
    );
  }
  return bytes;
}

export function filenameFor(url: URL, title: string | undefined): string {
  const base = decodeURIComponent(url.pathname.split("/").pop() ?? "");
  const fromUrl = /\.pdf$/i.test(base) ? base : "";
  const fromTitle = (title ?? "").slice(0, 60).trim();
  const name = [...(fromUrl || (fromTitle ? `${fromTitle}.pdf` : "fulltext.pdf"))]
    .map((c) => (c.charCodeAt(0) < 32 ? "_" : c))
    .join("")
    .replace(/[\\/:*?"<>|]+/g, "_");
  return /\.pdf$/i.test(name) ? name : `${name}.pdf`;
}

export async function attachPdfFromUrl(deps: PipelineDeps, args: z.infer<typeof attachPdfSchema>) {
  const { data: parent } = await deps.zot.get<Item>(`/items/${args.key}`);
  const p: ItemData = parent.data;
  if (p.itemType === "attachment" || p.itemType === "note") {
    throw new AttachRefused("Refused: PDFs can only be attached to a regular item, not to an attachment or note");
  }

  const url = checkUrl(args.url);
  const bytes = await download(url, deps.maxBytes);

  // Safety layer 1: raw structure.
  const risks = rawScan(bytes);

  // Safety layer 2 + text, from one PDF.js parse. PDF.js may take ownership of the buffer, so give it a copy.
  let pages: string[];
  let totalPages: number;
  const doc = await getDocumentProxy(bytes.slice()).catch(() => null);
  if (!doc) throw new AttachRefused("Refused: the file starts like a PDF but could not be opened as one (damaged or not a real PDF)");
  try {
    risks.push(...(await pdfjsScan(doc as unknown as PdfDocLike)));
    if (risks.length) throw new AttachRefused(describeRisks(risks));
    const ex = await extractText(doc, { mergePages: false });
    pages = ex.text.map(cleanPage);
    totalPages = ex.totalPages;
  } finally {
    await (doc as { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
  }

  // Does it match the reference?
  if (looksScanned(pages)) {
    throw new AttachRefused("Refused: the PDF has no readable text (it looks like a scan), so it can't be checked against the reference");
  }
  const match = matchReference(pages.slice(0, 2).join("\n"), p);
  if (!match.ok) throw new AttachRefused(`Refused: ${match.reason}`);

  // Already attached?
  const md5 = md5hex(bytes);
  const { data: children } = await deps.zot.get<Item[]>(`/items/${args.key}/children`, { itemType: "attachment", limit: 100 });
  const dup = children.find((c) => isPdfAttachment(c.data) && c.data.md5 === md5);
  if (dup) return { attached: false, existingAttachment: dup.key, note: "This exact PDF is already attached to the item" };

  const stored = await storeAttachment(deps.zot, deps.files, {
    parentKey: args.key,
    title: args.title,
    url: url.toString(),
    filename: filenameFor(url, p.title),
    bytes,
  });

  // We already have the text: index it so it's searchable right away.
  const indexed = await saveExtractedText(
    deps,
    { key: stored.key, md5: stored.storedIn === "zotero-storage" ? md5 : null },
    pages,
    totalPages,
  ).catch(() => "not-saved" as const);

  return {
    attached: true,
    attachmentKey: stored.key,
    storedIn: stored.storedIn,
    matchedBy: match.matchedBy,
    titleMatch: `${Math.round(match.titleScore * 100)}%`,
    pages: totalPages,
    fullText: indexed,
  };
}
