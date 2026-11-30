import { z } from "zod";
import type { ZoteroClient } from "../zotero/client.js";
import { fullItem, isPdfAttachment, noteToText, summarizeItem, truncate } from "../zotero/format.js";
import type { Collection, Item, TagEntry } from "../zotero/types.js";

const key = z
  .string()
  .regex(/^[A-Z0-9]{8}$/, "Zotero keys are 8 characters, A-Z and 0-9")
  .describe("Zotero item key (8 characters)");

export const SORT_FIELDS = [
  "dateAdded",
  "dateModified",
  "title",
  "creator",
  "itemType",
  "date",
  "publisher",
  "publicationTitle",
] as const;

const paging = {
  limit: z.number().int().min(1).max(100).default(25).describe("Max results (1-100)"),
  start: z.number().int().min(0).default(0).describe("Offset for paging"),
};

function page(totalResults: number | undefined, start: number, count: number) {
  const total = totalResults ?? count;
  return { total, start, returned: count, nextStart: start + count < total ? start + count : null };
}

// ---------- search_items ----------

export const searchItemsSchema = z.object({
  query: z.string().optional().describe("Search text. Omit to list items by the filters only"),
  qmode: z
    .enum(["titleCreatorYear", "everything"])
    .default("titleCreatorYear")
    .describe("titleCreatorYear = title, creators, year; everything = all fields plus indexed full text"),
  tags: z
    .array(z.string())
    .optional()
    .describe('Items must have ALL these tags. Use "a || b" for either, "-a" to exclude'),
  itemType: z.string().optional().describe('e.g. "journalArticle", "book", "-attachment" to exclude'),
  collection: key.optional().describe("Only items in this collection (key)"),
  includeChildren: z.boolean().default(false).describe("Also return attachments and notes as separate results"),
  sort: z.enum(SORT_FIELDS).optional(),
  direction: z.enum(["asc", "desc"]).optional(),
  ...paging,
});

export async function searchItems(zot: ZoteroClient, args: z.infer<typeof searchItemsSchema>) {
  const base = args.collection ? `/collections/${args.collection}/items` : "/items";
  const path = args.includeChildren ? base : `${base}/top`;
  const res = await zot.get<Item[]>(path, {
    q: args.query,
    qmode: args.query ? args.qmode : undefined,
    tag: args.tags,
    itemType: args.itemType,
    sort: args.sort,
    direction: args.direction,
    limit: args.limit,
    start: args.start,
  });
  return {
    ...page(res.totalResults, args.start, res.data.length),
    items: res.data.map((i) => summarizeItem(i, { abstractChars: 300 })),
  };
}

// ---------- get_item ----------

export const getItemSchema = z.object({
  key,
  includeNotes: z.boolean().default(false).describe("Return full note text instead of a short preview"),
});

export async function getItem(zot: ZoteroClient, args: z.infer<typeof getItemSchema>) {
  const { data: item } = await zot.get<Item>(`/items/${args.key}`);
  const out: Record<string, unknown> = fullItem(item.data);
  if (item.data.itemType === "note") {
    out.note = noteToText(item.data.note ?? "");
    return out;
  }
  if (item.data.itemType === "attachment") return out;
  const { data: children } = await zot.get<Item[]>(`/items/${args.key}/children`, { limit: 100 });
  const attachments = children
    .filter((c) => c.data.itemType === "attachment")
    .map((c) => ({
      key: c.data.key,
      title: c.data.title,
      contentType: c.data.contentType,
      linkMode: c.data.linkMode,
      filename: c.data.filename,
      url: c.data.linkMode === "linked_url" ? c.data.url : undefined,
      isPdf: isPdfAttachment(c.data) || undefined,
    }));
  const notes = children
    .filter((c) => c.data.itemType === "note")
    .map((c) => {
      const t = noteToText(c.data.note ?? "");
      return { key: c.data.key, text: args.includeNotes ? t : truncate(t, 300) };
    });
  out.attachments = attachments;
  out.notes = notes;
  return out;
}

// ---------- list_collections ----------

export const listCollectionsSchema = z.object({
  parent: key.optional().describe("Only sub-collections of this collection"),
});

export async function listCollections(zot: ZoteroClient, args: z.infer<typeof listCollectionsSchema>) {
  const path = args.parent ? `/collections/${args.parent}/collections` : "/collections";
  const all: Collection[] = [];
  for (let start = 0; start < 1000; start += 100) {
    const res = await zot.get<Collection[]>(path, { limit: 100, start, sort: "title" });
    all.push(...res.data);
    if (all.length >= (res.totalResults ?? 0) || res.data.length < 100) break;
  }
  const byKey = new Map(all.map((c) => [c.key, c]));
  const pathOf = (c: Collection): string => {
    const names = [c.data.name];
    let p = c.data.parentCollection;
    for (let i = 0; p && i < 20; i++) {
      const parent = byKey.get(p);
      if (!parent) break;
      names.unshift(parent.data.name);
      p = parent.data.parentCollection;
    }
    return names.join(" / ");
  };
  return {
    total: all.length,
    collections: all
      .map((c) => ({
        key: c.key,
        name: c.data.name,
        path: pathOf(c),
        parent: c.data.parentCollection || undefined,
        numItems: c.meta?.numItems,
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  };
}

// ---------- get_collection_items ----------

export const getCollectionItemsSchema = z.object({
  collection: key.describe("Collection key"),
  sort: z.enum(SORT_FIELDS).optional(),
  direction: z.enum(["asc", "desc"]).optional(),
  ...paging,
});

export async function getCollectionItems(zot: ZoteroClient, args: z.infer<typeof getCollectionItemsSchema>) {
  const res = await zot.get<Item[]>(`/collections/${args.collection}/items/top`, {
    sort: args.sort,
    direction: args.direction,
    limit: args.limit,
    start: args.start,
  });
  return { ...page(res.totalResults, args.start, res.data.length), items: res.data.map((i) => summarizeItem(i)) };
}

// ---------- list_tags ----------

export const listTagsSchema = z.object({
  filter: z.string().optional().describe("Only tags containing this text"),
  limit: z.number().int().min(1).max(100).default(100),
  start: z.number().int().min(0).default(0),
});

export async function listTags(zot: ZoteroClient, args: z.infer<typeof listTagsSchema>) {
  const res = await zot.get<TagEntry[]>("/tags", {
    q: args.filter,
    qmode: args.filter ? "contains" : undefined,
    sort: "title",
    limit: args.limit,
    start: args.start,
  });
  return {
    ...page(res.totalResults, args.start, res.data.length),
    tags: res.data.map((t) => ({ tag: t.tag, numItems: t.meta?.numItems, automatic: t.meta?.type === 1 || undefined })),
  };
}

// ---------- get_recent_items ----------

export const getRecentItemsSchema = z.object({
  by: z.enum(["dateAdded", "dateModified"]).default("dateAdded"),
  limit: z.number().int().min(1).max(100).default(10),
});

export async function getRecentItems(zot: ZoteroClient, args: z.infer<typeof getRecentItemsSchema>) {
  const res = await zot.get<Item[]>("/items/top", { sort: args.by, direction: "desc", limit: args.limit });
  return {
    items: res.data.map((i) => ({ ...summarizeItem(i), [args.by]: i.data[args.by] })),
  };
}

// ---------- get_library_stats ----------

export const getLibraryStatsSchema = z.object({});

export async function getLibraryStats(zot: ZoteroClient) {
  const count = async (path: string, query: Record<string, string | number> = {}) =>
    (await zot.get<unknown[]>(path, { ...query, limit: 1 })).totalResults ?? 0;
  const [topLevel, attachments, notes, collections, tags, fulltext] = await Promise.all([
    count("/items/top"),
    count("/items", { itemType: "attachment" }),
    count("/items", { itemType: "note" }),
    count("/collections"),
    // /tags with only limit=1 reported 0 on a library with 31 tags; list_tags' request is reliable.
    listTags(zot, { limit: 1, start: 0 }).then((r) => r.total),
    zot.get<Record<string, number>>("/fulltext", { since: 0 }),
  ]);
  return {
    topLevelItems: topLevel,
    attachments,
    notes,
    collections,
    tags,
    attachmentsWithIndexedFullText: Object.keys(fulltext.data ?? {}).length,
    libraryVersion: fulltext.libraryVersion,
  };
}
