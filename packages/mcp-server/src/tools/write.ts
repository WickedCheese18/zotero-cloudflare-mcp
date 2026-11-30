import { z } from "zod";
import type { ZoteroClient } from "../zotero/client.js";
import { ZoteroError } from "../zotero/client.js";
import type { Item, ItemData } from "../zotero/types.js";

const key = z.string().regex(/^[A-Z0-9]{8}$/, "Zotero keys are 8 characters, A-Z and 0-9");

const creator = z.object({
  creatorType: z.string().default("author").describe('e.g. "author", "editor"'),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  name: z.string().optional().describe("Single-field name (organisations); use instead of first/last"),
});

/** Fields that must go through dedicated parameters or cannot be edited. */
const PROTECTED_FIELDS = new Set([
  "key",
  "version",
  "itemType",
  "tags",
  "collections",
  "relations",
  "creators",
  "parentItem",
  "dateAdded",
  "dateModified",
  "note",
  "linkMode",
  "contentType",
  "filename",
  "md5",
  "mtime",
]);

function writeToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

interface MultiWriteResponse {
  successful?: Record<string, Item>;
  success?: Record<string, string>;
  failed?: Record<string, { code: number; message: string }>;
}

async function createOne(zot: ZoteroClient, obj: Record<string, unknown>): Promise<Item> {
  const res = await zot.request<MultiWriteResponse>("POST", "/items", {
    json: [obj],
    headers: { "Zotero-Write-Token": writeToken() },
  });
  const failed = res.data.failed?.["0"];
  if (failed) throw new ZoteroError(failed.code, `Zotero rejected the item: ${failed.message}`);
  const created = res.data.successful?.["0"];
  if (!created) throw new Error("Zotero did not confirm the new item");
  return created;
}

// ---------- save_item ----------

export const saveItemSchema = z.object({
  itemType: z.string().describe('Zotero item type, e.g. "journalArticle", "book", "webpage"'),
  title: z.string(),
  creators: z.array(creator).default([]),
  fields: z
    .record(z.string(), z.string())
    .default({})
    .describe('Other Zotero fields, e.g. {"date":"2024","DOI":"10.1/x","publicationTitle":"Nature","url":"…"}'),
  tags: z.array(z.string()).default([]),
  collections: z.array(key).default([]).describe("Collection keys to add the item to"),
});

/** Longest creator name Zotero accepts; fail early with a clear message instead of a vague 400. */
const MAX_CREATOR_NAME = 255;

function checkCreators(creators: z.infer<typeof creator>[]) {
  creators.forEach((c, i) => {
    for (const f of ["firstName", "lastName", "name"] as const) {
      const v = c[f];
      if (v && v.length > MAX_CREATOR_NAME) {
        throw new Error(
          `creators[${i}].${f} is ${v.length} characters; Zotero allows at most ${MAX_CREATOR_NAME}. ` +
            `Shorten it (for a consortium, use the short group name) and put the full name in the "extra" field.`,
        );
      }
    }
  });
}

export async function saveItem(zot: ZoteroClient, args: z.infer<typeof saveItemSchema>) {
  checkCreators(args.creators);
  for (const f of Object.keys(args.fields)) {
    if (PROTECTED_FIELDS.has(f) || f === "title") throw new Error(`Set "${f}" with its own parameter, not in fields`);
  }
  const item = await createOne(zot, {
    itemType: args.itemType,
    title: args.title,
    creators: args.creators,
    ...args.fields,
    tags: args.tags.map((tag) => ({ tag })),
    collections: args.collections,
  });
  return { created: item.key, version: item.version, title: item.data.title };
}

// ---------- create_note ----------

export const createNoteSchema = z.object({
  parentKey: key.optional().describe("Item to attach the note to. Omit for a standalone note"),
  text: z.string().min(1).describe("Note text. Blank lines separate paragraphs; HTML is escaped"),
  tags: z.array(z.string()).default([]),
});

export function textToNoteHtml(text: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return text
    .trim()
    .split(/\n\s*\n/)
    .map((para) => `<p>${esc(para).replace(/\n/g, "<br/>")}</p>`)
    .join("\n");
}

export async function createNote(zot: ZoteroClient, args: z.infer<typeof createNoteSchema>) {
  const item = await createOne(zot, {
    itemType: "note",
    note: textToNoteHtml(args.text),
    parentItem: args.parentKey,
    tags: args.tags.map((tag) => ({ tag })),
  });
  return { created: item.key, parentItem: args.parentKey };
}

// ---------- update_item ----------

export const updateItemSchema = z.object({
  key,
  addTags: z.array(z.string()).default([]),
  removeTags: z.array(z.string()).default([]),
  addToCollections: z.array(key).default([]),
  removeFromCollections: z.array(key).default([]),
  fields: z
    .record(z.string(), z.string())
    .default({})
    .describe('Field edits, e.g. {"date":"2021","extra":"…"}. Use "" to clear a field'),
});

export async function updateItem(zot: ZoteroClient, args: z.infer<typeof updateItemSchema>) {
  for (const f of Object.keys(args.fields)) {
    if (PROTECTED_FIELDS.has(f)) throw new Error(`Field "${f}" cannot be changed with update_item`);
  }
  const nothing =
    !args.addTags.length &&
    !args.removeTags.length &&
    !args.addToCollections.length &&
    !args.removeFromCollections.length &&
    !Object.keys(args.fields).length;
  if (nothing) throw new Error("Nothing to change");

  const { data: item } = await zot.get<Item>(`/items/${args.key}`);
  const d: ItemData = item.data;
  const patch: Record<string, unknown> = { ...args.fields };

  if (args.addTags.length || args.removeTags.length) {
    const remove = new Set(args.removeTags.map((t) => t.toLowerCase()));
    const tags = (d.tags ?? []).filter((t) => !remove.has(t.tag.toLowerCase()));
    for (const tag of args.addTags) if (!tags.some((t) => t.tag === tag)) tags.push({ tag });
    patch.tags = tags;
  }
  if (args.addToCollections.length || args.removeFromCollections.length) {
    if (d.parentItem) throw new Error("Child items (attachments, notes) cannot be in collections; update the parent instead");
    const remove = new Set(args.removeFromCollections);
    const cols = (d.collections ?? []).filter((c) => !remove.has(c));
    for (const c of args.addToCollections) if (!cols.includes(c)) cols.push(c);
    patch.collections = cols;
  }

  // Optimistic concurrency: fails with 412 if the item changed since we read it.
  await zot.request("PATCH", `/items/${args.key}`, {
    json: patch,
    headers: { "If-Unmodified-Since-Version": String(d.version) },
  });
  const after = await zot.get<Item>(`/items/${args.key}`);
  return {
    updated: args.key,
    version: after.data.version,
    tags: after.data.data.tags?.map((t) => t.tag),
    collections: after.data.data.collections,
    changedFields: Object.keys(args.fields),
  };
}
