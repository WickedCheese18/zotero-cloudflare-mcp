import type { ZoteroClient } from "../zotero/client.js";
import { ZoteroError } from "../zotero/client.js";
import { isPdfAttachment, isStoredFile } from "../zotero/format.js";
import type { FullTextResponse, Item, ItemData } from "../zotero/types.js";
import { extractPdf } from "./extract.js";
import { fetchAttachmentFile, FileTooLargeError, FileUnavailableError } from "./files.js";

/** Page separator used when writing text back to Zotero, so pages can be recovered later. */
export const PAGE_BREAK = "\f";

export interface PipelineDeps {
  zot: ZoteroClient;
  /** Separate bucket for set-aside files and the safety log (never the Zotero bucket). */
  quarantine?: R2Bucket;
  /** GitHub login of the signed-in user, for the safety log. */
  requestedBy?: string;
  cache?: KVNamespace;
  files?: R2Bucket;
  ai?: Ai;
  maxBytes: number;
}

export interface FullText {
  attachment: { key: string; title?: string; filename?: string };
  /** Page texts when page boundaries are known, else a single entry. */
  pages: string[];
  pagesKnown: boolean;
  totalPages?: number;
  source: "zotero-index" | "cache" | "extracted";
  /** What happened to newly extracted text. */
  writeBack?: "saved-to-zotero" | "cached-only" | "not-saved";
  fileSource?: string;
  method?: string;
}

export type IndexStatus =
  | { state: "indexed" | "cached-only"; at: string }
  | { state: "no-text-layer" | "too-large" | "unavailable"; at: string; detail?: string }
  | { state: "error" | "stopped"; at: string; detail?: string; attempts: number };

interface CachedText {
  v: 1;
  md5?: string | null;
  totalPages?: number;
  pages: string[];
  pagesKnown: boolean;
}

const cacheKey = (k: string) => `ft:v1:${k}`;
export const statusKey = (k: string) => `status:v1:${k}`;
/** Set while a PDF is being downloaded and read; removed when that finishes or fails normally. */
export const extractingKey = (k: string) => `extracting:v1:${k}`;

export class NoTextLayerError extends Error {
  constructor() {
    super("This PDF has no text layer (it looks like a scan). OCR is not supported in this version.");
  }
}

/**
 * Cloudflare ends a Worker that runs out of CPU time (or memory) on the spot, so the request
 * cannot report it. The next request finds the "extracting" marker left behind and says why.
 */
export class ExtractionStoppedError extends Error {
  constructor(startedAt?: string) {
    super(
      `Cloudflare stopped the previous attempt to read this PDF${startedAt ? ` (started ${startedAt})` : ""} before it finished. ` +
        "The usual cause is the CPU-time limit: the Workers Free plan allows 10 ms of CPU per request, and reading a PDF needs " +
        "much more, so extracting PDF text needs the Workers Paid plan (see 'Free plan or no R2' in the README). On the Paid plan, a very " +
        "large or complex PDF can also run out of CPU time or memory. Text that Zotero has already indexed (for example by " +
        "Zotero desktop) still works. Asking again will try once more.",
    );
  }
}

/** Given any item key, pick the attachment to read: the item itself, or its best PDF child. */
export async function resolveAttachment(zot: ZoteroClient, key: string): Promise<{ attachment: ItemData; others: ItemData[] }> {
  const { data: item } = await zot.get<Item>(`/items/${key}`);
  if (item.data.itemType === "attachment") return { attachment: item.data, others: [] };
  if (item.data.itemType === "note") throw new FileUnavailableError("That key is a note; use get_item to read it");
  const { data: children } = await zot.get<Item[]>(`/items/${key}/children`, { itemType: "attachment", limit: 100 });
  const atts = children.map((c) => c.data).filter((d) => d.itemType === "attachment");
  const rank = (d: ItemData) => (isPdfAttachment(d) ? 0 : 2) + (isStoredFile(d) ? 0 : 1);
  atts.sort((a, b) => rank(a) - rank(b));
  const [first, ...others] = atts;
  if (!first) throw new FileUnavailableError("This item has no attachments");
  return { attachment: first, others };
}

function splitPages(content: string, totalPages?: number): { pages: string[]; pagesKnown: boolean } {
  if (content.includes(PAGE_BREAK)) {
    const pages = content.split(PAGE_BREAK);
    if (pages.length > 1 && (!totalPages || Math.abs(pages.length - totalPages) <= 1)) {
      if (pages.length > 1 && pages[pages.length - 1]!.trim() === "") pages.pop();
      return { pages, pagesKnown: true };
    }
  }
  return { pages: [content], pagesKnown: false };
}

async function readZoteroIndex(zot: ZoteroClient, key: string): Promise<FullTextResponse | null> {
  try {
    const { data } = await zot.get<FullTextResponse>(`/items/${key}/fulltext`);
    return data?.content ? data : null;
  } catch (err) {
    if (err instanceof ZoteroError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Save extracted text: to Zotero's full-text index (with page breaks) when the key can
 * write, and to the KV cache when bound. Returns where it went.
 */
export async function saveExtractedText(
  deps: Pick<PipelineDeps, "zot" | "cache">,
  att: Pick<ItemData, "key" | "md5">,
  pages: string[],
  totalPages: number,
  pagesKnown = true,
): Promise<NonNullable<FullText["writeBack"]>> {
  let result: NonNullable<FullText["writeBack"]> = "not-saved";
  try {
    await deps.zot.request("PUT", `/items/${att.key}/fulltext`, {
      json: { content: pages.join(PAGE_BREAK), indexedPages: totalPages || pages.length, totalPages: totalPages || pages.length },
    });
    result = "saved-to-zotero";
  } catch (err) {
    if (!(err instanceof ZoteroError) || (err.status !== 403 && err.status !== 400)) throw err;
  }
  if (deps.cache) {
    const value: CachedText = { v: 1, md5: att.md5 ?? null, totalPages, pages, pagesKnown };
    await deps.cache.put(cacheKey(att.key), JSON.stringify(value));
    if (result === "not-saved") result = "cached-only";
  }
  if (result !== "not-saved") {
    await setStatus(deps.cache, att.key, { state: result === "saved-to-zotero" ? "indexed" : "cached-only", at: new Date().toISOString() });
  }
  return result;
}

export async function setStatus(cache: KVNamespace | undefined, key: string, status: IndexStatus) {
  await cache?.put(statusKey(key), JSON.stringify(status), { expirationTtl: 60 * 60 * 24 * 90 });
}

/**
 * Full text for an attachment: our page-aware cache, then Zotero's index,
 * then download + extract + write back.
 */
export async function getFullText(deps: PipelineDeps, att: ItemData, opts: { preferPages?: boolean } = {}): Promise<FullText> {
  const base = { attachment: { key: att.key, title: att.title, filename: att.filename } };

  if (deps.cache) {
    const cached = await deps.cache.get<CachedText>(cacheKey(att.key), "json");
    if (cached && cached.v === 1 && (cached.md5 ?? null) === (att.md5 ?? null)) {
      return { ...base, pages: cached.pages, pagesKnown: cached.pagesKnown, totalPages: cached.totalPages, source: "cache" };
    }
  }

  const indexed = await readZoteroIndex(deps.zot, att.key);
  if (indexed) {
    const split = splitPages(indexed.content, indexed.totalPages);
    // Zotero's own index lacks page breaks; extract ourselves only if the caller needs pages and we can.
    if (split.pagesKnown || !opts.preferPages || !isPdfAttachment(att) || !isStoredFile(att)) {
      return { ...base, ...split, totalPages: indexed.totalPages, source: "zotero-index" };
    }
  }

  if (!isPdfAttachment(att)) {
    throw new FileUnavailableError(`No indexed full text for this ${att.contentType ?? "attachment"}, and only PDFs can be extracted`);
  }

  const { file, ex } = await withExtractingMarker(deps.cache, att.key, async () => {
    const file = await fetchAttachmentFile(deps.zot, deps.files, att, deps.maxBytes);
    return { file, ex: await extractPdf(file.bytes, deps.ai) };
  });
  if (ex.noTextLayer) {
    await setStatus(deps.cache, att.key, { state: "no-text-layer", at: new Date().toISOString() });
    throw new NoTextLayerError();
  }
  const pagesKnown = ex.method === "unpdf";
  // Only write back when Zotero had nothing; don't overwrite desktop-indexed text.
  const wb = indexed
    ? await (async () => {
        if (!deps.cache) return "not-saved" as const;
        await deps.cache.put(cacheKey(att.key), JSON.stringify({ v: 1, md5: att.md5, totalPages: ex.totalPages, pages: ex.pages, pagesKnown } satisfies CachedText));
        return "cached-only" as const;
      })()
    : await saveExtractedText(deps, att, ex.pages, ex.totalPages, pagesKnown);
  return {
    ...base,
    pages: ex.pages,
    pagesKnown,
    totalPages: ex.totalPages || undefined,
    source: "extracted",
    writeBack: wb,
    fileSource: file.source,
    method: ex.method,
  };
}

/**
 * Run the download and extraction with a marker in KV. If a marker from an earlier attempt is
 * still there, that attempt was killed by Cloudflare (it never reached the cleanup): report it
 * once, clear the marker, and let the next request try again.
 */
async function withExtractingMarker<T>(cache: KVNamespace | undefined, key: string, run: () => Promise<T>): Promise<T> {
  if (!cache) return run();
  const mark = extractingKey(key);
  const left = await cache.get<{ at?: string }>(mark, "json");
  if (left) {
    await cache.delete(mark);
    throw new ExtractionStoppedError(left.at);
  }
  // Expires on its own after a day, so a stale marker can't block forever.
  await cache.put(mark, JSON.stringify({ at: new Date().toISOString() }), { expirationTtl: 60 * 60 * 24 });
  try {
    return await run();
  } finally {
    await cache.delete(mark);
  }
}

export function describeError(err: unknown): IndexStatus {
  const at = new Date().toISOString();
  if (err instanceof ExtractionStoppedError) return { state: "stopped", at, detail: err.message, attempts: 1 };
  if (err instanceof NoTextLayerError) return { state: "no-text-layer", at };
  if (err instanceof FileTooLargeError) return { state: "too-large", at, detail: err.message };
  if (err instanceof FileUnavailableError) return { state: "unavailable", at, detail: err.message };
  return { state: "error", at, detail: err instanceof Error ? err.message.slice(0, 200) : "unknown", attempts: 1 };
}

// ---------- slicing for the tool ----------

/** Parse "5", "3-7", "10-" into 1-based inclusive bounds. */
export function parsePageRange(spec: string, total: number): [number, number] {
  const m = spec.trim().match(/^(\d+)\s*(?:-\s*(\d*))?$/);
  if (!m) throw new Error(`Invalid page range "${spec}". Use e.g. "3", "3-7" or "10-"`);
  const from = Number(m[1]);
  const to = m[2] === undefined ? from : m[2] === "" ? total : Number(m[2]);
  if (from < 1 || to < from) throw new Error(`Invalid page range "${spec}"`);
  if (from > total) throw new Error(`Page ${from} is past the end (the document has ${total} pages)`);
  return [from, Math.min(to, total)];
}

export interface Slice {
  text: string;
  pageRange?: [number, number];
  offset: number;
  returnedChars: number;
  totalChars: number;
  nextOffset: number | null;
}

export function sliceText(ft: Pick<FullText, "pages" | "pagesKnown">, opts: { pages?: string; offset: number; maxChars: number }): Slice {
  let text: string;
  let pageRange: [number, number] | undefined;
  if (ft.pagesKnown) {
    const [from, to] = opts.pages ? parsePageRange(opts.pages, ft.pages.length) : [1, ft.pages.length];
    pageRange = [from, to];
    text = ft.pages
      .slice(from - 1, to)
      .map((p, i) => `--- Page ${from + i} ---\n${p}`)
      .join("\n\n");
  } else {
    if (opts.pages) throw new Error("Page boundaries are not known for this text; use offset/maxChars instead");
    text = ft.pages.join("\n\n");
  }
  const totalChars = text.length;
  const chunk = text.slice(opts.offset, opts.offset + opts.maxChars);
  const end = opts.offset + chunk.length;
  return {
    text: chunk,
    pageRange,
    offset: opts.offset,
    returnedChars: chunk.length,
    totalChars,
    nextOffset: end < totalChars ? end : null,
  };
}
