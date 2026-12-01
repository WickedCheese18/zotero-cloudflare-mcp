import { extractText, getDocumentProxy } from "unpdf";
import { z } from "zod";
import { cleanPage, looksScanned } from "../pdf/extract.js";
import { readCapped } from "../pdf/files.js";
import { saveExtractedText, type PipelineDeps } from "../pdf/fulltext.js";
import { matchReference } from "../pdf/match.js";
import { describeRisks, latin1, pdfjsScan, rawScan, type PdfDocLike } from "../pdf/safety.js";
import { md5hex, storeAttachment } from "../pdf/upload.js";
import { logSafetyRefusal } from "../files/setaside.js";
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

export class AttachRefused extends Error {
  /** Already recorded in the safety log (so the generic issue log skips it). */
  safetyLogged = false;
}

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

/** WebDAV stores the file's MD5 in zotero/KEY.prop: <properties><mtime>…</mtime><hash>…</hash></properties> */
async function webdavHash(bucket: R2Bucket, key: string): Promise<string | null> {
  const obj = await bucket.get(`zotero/${key}.prop`).catch(() => null);
  if (!obj) return null;
  return (await obj.text()).match(/<hash>([0-9a-f]{32})<\/hash>/i)?.[1]?.toLowerCase() ?? null;
}

export async function findSameAttachment(
  attachments: ItemData[],
  md5: string,
  sourceUrl: string,
  bucket?: R2Bucket,
): Promise<{ key: string; reason: string } | null> {
  for (const a of attachments) {
    if (a.md5 && a.md5.toLowerCase() === md5) return { key: a.key, reason: "same file" };
    if (a.url && a.url === sourceUrl) return { key: a.key, reason: "same source link" };
  }
  if (bucket) {
    for (const a of attachments) {
      if (!a.md5 && (await webdavHash(bucket, a.key)) === md5) return { key: a.key, reason: "same file" };
    }
  }
  return null;
}

/** A PDF refused for safety reasons (risky features). */
export class PdfRisk extends Error {}

export async function sha256hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * Both safety layers plus page text, from one PDF.js parse. Throws PdfRisk for risky
 * features, AttachRefused for a file that isn't a readable PDF.
 */
export async function analyzePdf(bytes: Uint8Array): Promise<{ pages: string[]; totalPages: number }> {
  const risks = rawScan(bytes);
  // PDF.js may take ownership of the buffer, so give it a copy.
  const doc = await getDocumentProxy(bytes.slice()).catch(() => null);
  if (!doc) throw new AttachRefused("Refused: the file starts like a PDF but could not be opened as one (damaged or not a real PDF)");
  try {
    risks.push(...(await pdfjsScan(doc as unknown as PdfDocLike)));
    if (risks.length) throw new PdfRisk(describeRisks(risks));
    const ex = await extractText(doc, { mergePages: false });
    return { pages: ex.text.map(cleanPage), totalPages: ex.totalPages };
  } finally {
    await (doc as { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
  }
}

export async function attachPdfFromUrl(deps: PipelineDeps, args: z.infer<typeof attachPdfSchema>) {
  const { data: parent } = await deps.zot.get<Item>(`/items/${args.key}`);
  const p: ItemData = parent.data;
  if (p.itemType === "attachment" || p.itemType === "note") {
    throw new AttachRefused("Refused: PDFs can only be attached to a regular item, not to an attachment or note");
  }

  const url = checkUrl(args.url);
  const bytes = await download(url, deps.maxBytes);

  let pages: string[];
  let totalPages: number;
  try {
    ({ pages, totalPages } = await analyzePdf(bytes));
  } catch (err) {
    if (err instanceof PdfRisk) {
      await logSafetyRefusal(deps.quarantine, {
        at: new Date().toISOString(),
        source: "url",
        itemKey: args.key,
        url: url.toString(),
        size: bytes.length,
        sha256: await sha256hex(bytes),
        detectedType: "pdf",
        reason: err.message,
        requestedBy: deps.requestedBy,
      });
      const refused = new AttachRefused(err.message);
      refused.safetyLogged = true;
      throw refused;
    }
    throw err;
  }

  // Does it match the reference?
  if (looksScanned(pages)) {
    throw new AttachRefused("Refused: the PDF has no readable text (it looks like a scan), so it can't be checked against the reference");
  }
  const match = matchReference(pages.slice(0, 2).join("\n"), p);
  if (!match.ok) throw new AttachRefused(`Refused: ${match.reason}`);

  // Already attached? Same file (Zotero Storage md5, or the hash in the WebDAV .prop file), or same source link.
  const md5 = md5hex(bytes);
  const { data: children } = await deps.zot.get<Item[]>(`/items/${args.key}/children`, { itemType: "attachment", limit: 100 });
  const dup = await findSameAttachment(children.map((c) => c.data).filter(isPdfAttachment), md5, url.toString(), deps.files);
  if (dup) return { attached: false, existingAttachment: dup.key, note: `This PDF is already attached to the item (${dup.reason})` };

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
