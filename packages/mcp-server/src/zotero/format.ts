import type { Creator, Item, ItemData } from "./types.js";

/** Fields shown separately or not useful to the model. */
const SKIP = new Set([
  "key",
  "version",
  "itemType",
  "title",
  "creators",
  "date",
  "abstractNote",
  "tags",
  "collections",
  "relations",
  "dateAdded",
  "dateModified",
  "accessDate",
  "parentItem",
  "note",
  "md5",
  "mtime",
  "charset",
]);

export function formatCreator(c: Creator): string {
  const name = c.name ?? [c.firstName, c.lastName].filter(Boolean).join(" ");
  return c.creatorType && c.creatorType !== "author" ? `${name} (${c.creatorType})` : name;
}

export function year(item: Item): string | undefined {
  return item.meta?.parsedDate?.slice(0, 4) || item.data.date?.match(/\d{4}/)?.[0];
}

export function truncate(s: string | undefined, max: number): string | undefined {
  if (!s) return s;
  return s.length > max ? s.slice(0, max).trimEnd() + "…" : s;
}

/** Strip HTML from Zotero notes to plain text. */
export function noteToText(html: string): string {
  return html
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h\d|li|blockquote|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** One-line summary used in search results and lists. */
export function summarizeItem(item: Item, opts: { abstractChars?: number } = {}) {
  const d = item.data;
  const out: Record<string, unknown> = {
    key: d.key,
    type: d.itemType,
    title: d.itemType === "note" ? truncate(noteToText(d.note ?? ""), 120) : d.title,
  };
  const creators = item.meta?.creatorSummary || (d.creators?.length ? d.creators.slice(0, 3).map(formatCreator).join("; ") : undefined);
  if (creators) out.creators = creators;
  const y = year(item);
  if (y) out.year = y;
  const venue = d.publicationTitle || (d.bookTitle as string) || (d.proceedingsTitle as string) || (d.publisher as string);
  if (venue) out.venue = venue;
  if (d.DOI) out.DOI = d.DOI;
  if (d.tags?.length) out.tags = d.tags.map((t) => t.tag);
  if (d.parentItem) out.parentItem = d.parentItem;
  if (d.itemType === "attachment") {
    out.contentType = d.contentType;
    out.linkMode = d.linkMode;
  }
  if (item.meta?.numChildren) out.numChildren = item.meta.numChildren;
  if (opts.abstractChars && d.abstractNote) out.abstract = truncate(d.abstractNote, opts.abstractChars);
  return out;
}

/** Full metadata for get_item. Empty fields are dropped. */
export function fullItem(d: ItemData) {
  const out: Record<string, unknown> = {
    key: d.key,
    version: d.version,
    type: d.itemType,
  };
  if (d.title) out.title = d.title;
  if (d.creators?.length) out.creators = d.creators.map(formatCreator);
  if (d.date) out.date = d.date;
  for (const [k, v] of Object.entries(d)) {
    if (SKIP.has(k) || v === "" || v === null || v === undefined) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  if (d.abstractNote) out.abstract = d.abstractNote;
  if (d.tags?.length) out.tags = d.tags.map((t) => t.tag);
  if (d.collections?.length) out.collections = d.collections;
  if (d.dateAdded) out.dateAdded = d.dateAdded;
  if (d.dateModified) out.dateModified = d.dateModified;
  return out;
}

export function isPdfAttachment(d: ItemData): boolean {
  return d.itemType === "attachment" && d.contentType === "application/pdf";
}

/** Attachments whose file lives in Zotero storage / WebDAV (not linked files or links). */
export function isStoredFile(d: ItemData): boolean {
  return d.linkMode === "imported_file" || d.linkMode === "imported_url";
}

export function json(value: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 1) }] };
}

export function text(value: string): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: value }] };
}

export function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}
