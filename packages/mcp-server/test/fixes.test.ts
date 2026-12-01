import { describe, expect, it } from "vitest";
import { findSameAttachment } from "../src/tools/attach.js";
import { importByDoi, importByDoiSchema } from "../src/tools/import.js";
import { getLibraryStats } from "../src/tools/read.js";
import { saveItem, saveItemSchema } from "../src/tools/write.js";
import { IdIndex, identifiersOf } from "../src/zotero/idindex.js";
import { convert, decodeEntities, MAX_CREATOR_NAME, type Csl } from "../src/zotero/identifiers.js";
import type { ItemData } from "../src/zotero/types.js";
import { fakeZotero, item, memoryKV, type Call } from "./helpers.js";

const tpl = (fields: string[]) => Object.fromEntries(fields.map((f) => [f, ""]));
const JOURNAL_FIELDS = ["itemType", "title", "creators", "publicationTitle", "volume", "issue", "pages", "date", "DOI", "ISSN", "extra", "libraryCatalog", "accessDate", "tags", "collections", "relations"];

describe("DOI/PMID index (Zotero search does not find DOIs)", () => {
  it("reads identifiers from fields and from extra lines", () => {
    const d = { key: "A", version: 1, itemType: "report", DOI: "https://doi.org/10.1/ABC", extra: "PMID: 123\nDOI: 10.2/xyz\nour-ref: R1" } as ItemData;
    expect(identifiersOf(d)).toEqual({ doi: ["10.1/abc", "10.2/xyz"], pmid: ["123"] });
  });

  it("finds a duplicate that only exists in extra, by paging the library rather than searching", async () => {
    const existing = item("OLD00001", { itemType: "report", extra: "DOI: 10.6063/motricidade.21143" });
    const { zot, calls } = fakeZotero({ "GET /items": [existing], "GET /items/OLD00001": existing });
    const idx = await IdIndex.load(zot);
    expect((await idx.find("doi", "10.6063/MOTRICIDADE.21143"))?.key).toBe("OLD00001");
    expect(calls.some((c) => c.url.searchParams.has("q"))).toBe(false);
  });

  it("ignores stale entries (item trashed, or DOI changed since)", async () => {
    const trashed = item("OLD00001", { DOI: "10.1/a", deleted: 1 });
    const { zot } = fakeZotero({ "GET /items": [item("OLD00001", { DOI: "10.1/a" })], "GET /items/OLD00001": trashed });
    const idx = await IdIndex.load(zot);
    expect(await idx.find("doi", "10.1/a")).toBeUndefined();
  });

  it("keeps the index in KV and only fetches changes on later calls", async () => {
    const kv = memoryKV();
    const first = fakeZotero({ "GET /items": [item("OLD00001", { DOI: "10.1/a" })] });
    await IdIndex.load(first.zot, kv);
    const second = fakeZotero({ "GET /items": [item("NEW00001", { DOI: "10.1/b" })], "GET /items/NEW00001": item("NEW00001", { DOI: "10.1/b" }) });
    const idx = await IdIndex.load(second.zot, kv);
    expect(second.calls[0]!.url.searchParams.get("since")).toBe("42");
    expect((await idx.find("doi", "10.1/b"))?.key).toBe("NEW00001");
  });

  it("catches a repeat of the same DOI in a later call and within one call", async () => {
    const kv = memoryKV();
    const csl: Csl = { type: "journal-article", title: "T", DOI: "10.1234/rep", author: [{ family: "A", given: "B" }] };
    const created = new Map<string, unknown>();
    const { zot } = fakeZotero({
      "GET /items": [],
      "GET /items/new": tpl(JOURNAL_FIELDS),
      "GET /itemTypeCreatorTypes": [{ creatorType: "author" }],
      "POST /items": (c: Call) => {
        const items = JSON.parse(c.body!) as Record<string, unknown>[];
        const out = Object.fromEntries(items.map((it, i) => [String(i), item(`NEW0000${created.size + i}`, it)]));
        for (const v of Object.values(out)) created.set((v as { key: string }).key, v);
        return Response.json({ successful: out });
      },
      "GET /items/NEW00000": () => Response.json(created.get("NEW00000")),
    });
    const fetchImpl = (async () => Response.json(csl)) as unknown as typeof fetch;
    const a = await importByDoi(zot, importByDoiSchema.parse({ identifiers: ["10.1234/rep", "doi:10.1234/REP"] }), { fetch: fetchImpl, cache: kv });
    expect(a.results.map((r) => r.status)).toEqual(["created", "duplicate-in-request"]);
    const b = await importByDoi(zot, importByDoiSchema.parse({ identifiers: ["https://doi.org/10.1234/rep"] }), { fetch: fetchImpl, cache: kv });
    expect(b.results[0]).toMatchObject({ status: "already-in-library", key: "NEW00000" });
  });
});

describe("imported text", () => {
  it("decodes HTML entities, including doubly escaped ones", () => {
    expect(decodeEntities("Medicine &amp; Science in Sports &amp; Exercise")).toBe("Medicine & Science in Sports & Exercise");
    expect(decodeEntities("A &amp;amp; B &#8211; C &#x2019;s")).toBe("A & B – C ’s");
    expect(decodeEntities("AT&T &unknown;")).toBe("AT&T &unknown;");
  });

  it("stores journal names, titles and authors without entities", () => {
    const csl: Csl = {
      type: "journal-article",
      title: "Strength &amp; power",
      "container-title": "Medicine &amp; Science in Sports &amp; Exercise",
      author: [{ family: "M&amp;uuml;ller", given: "A." }],
    };
    const { item: z } = convert(csl, { fields: new Set(JOURNAL_FIELDS), creatorTypes: new Set(["author"]) }, "x");
    expect(z.title).toBe("Strength & power");
    expect(z.publicationTitle).toBe("Medicine & Science in Sports & Exercise");
    expect(JSON.stringify(z)).not.toContain("&amp;");
  });

  it("shortens over-long consortium names and keeps the full name in extra", () => {
    const long = "The " + "Very Long Consortium Name ".repeat(12).trim();
    const { item: z, notStored } = convert(
      { type: "journal-article", title: "T", author: [{ literal: long }] },
      { fields: new Set(JOURNAL_FIELDS), creatorTypes: new Set(["author"]) },
      "x",
    );
    const name = (z.creators as { name: string }[])[0]!.name;
    expect(name.length).toBeLessThanOrEqual(MAX_CREATOR_NAME);
    expect(String(z.extra)).toContain(long);
    expect(notStored.join()).toMatch(/shortened/);
  });

  it("reports fields the item type cannot hold instead of dropping them silently", () => {
    const { notStored } = convert(
      { type: "posted-content", title: "P", volume: "3", page: "1-9", publisher: "SportRxiv" },
      { fields: new Set(["title", "repository", "date", "DOI", "extra", "creators"]), creatorTypes: new Set(["author"]) },
      "x",
    );
    expect(notStored).toEqual(expect.arrayContaining(["volume: 3", "pages: 1-9"]));
    expect(notStored.join()).not.toMatch(/publisher/); // stored as repository
  });

  it("save_item names the field and limit for a too-long author name", async () => {
    const { zot, calls } = fakeZotero({});
    await expect(
      saveItem(zot, saveItemSchema.parse({ itemType: "journalArticle", title: "T", creators: [{ name: "x".repeat(300) }] })),
    ).rejects.toThrow(/creators\[0\]\.name is 300 characters; Zotero allows at most 255/);
    expect(calls).toHaveLength(0);
  });
});

describe("other fixes", () => {
  it("get_library_stats counts tags the way list_tags does", async () => {
    const { zot } = fakeZotero({
      "GET /items/top": [{}],
      "GET /items": [],
      "GET /collections": [],
      "GET /tags": (c: Call) =>
        c.url.searchParams.get("sort") === "title"
          ? Response.json([{ tag: "a" }], { headers: { "Total-Results": "31" } })
          : Response.json([{ tag: "a" }]), // no Total-Results, as seen live
      "GET /fulltext": {},
    });
    expect((await getLibraryStats(zot)).tags).toBe(31);
  });

  it("attach duplicate check: WebDAV hash, Zotero Storage md5, or same source link", async () => {
    const atts = [
      { key: "WEBDAV01", version: 1, itemType: "attachment", contentType: "application/pdf", md5: null },
      { key: "ZFS00001", version: 1, itemType: "attachment", contentType: "application/pdf", md5: "bbb" },
      { key: "LINK0001", version: 1, itemType: "attachment", contentType: "application/pdf", url: "https://x.org/p.pdf" },
    ] as ItemData[];
    const bucket = {
      get: async (k: string) => (k === "zotero/WEBDAV01.prop" ? { text: async () => '<properties version="1"><mtime>1</mtime><hash>0123456789ABCDEF0123456789ABCDEF</hash></properties>' } : null),
    } as unknown as R2Bucket;
    expect(await findSameAttachment(atts, "0123456789abcdef0123456789abcdef", "https://other", bucket)).toEqual({ key: "WEBDAV01", reason: "same file" });
    expect(await findSameAttachment(atts, "bbb", "https://other", bucket)).toEqual({ key: "ZFS00001", reason: "same file" });
    expect(await findSameAttachment(atts, "ccc", "https://x.org/p.pdf", bucket)).toEqual({ key: "LINK0001", reason: "same source link" });
    expect(await findSameAttachment(atts, "ccc", "https://other", bucket)).toBeNull();
  });
});

describe("issue log for imports", () => {
  it("records identifiers that could not be imported", async () => {
    const log: string[] = [];
    const issues = { put: async (_k: string, v: string) => void log.push(v) } as unknown as R2Bucket;
    const { zot } = fakeZotero({ "GET /items": [] });
    const fetchImpl = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    await importByDoi(zot, importByDoiSchema.parse({ identifiers: ["not-an-id", "10.9999/missing"] }), { fetch: fetchImpl, issues, requestedBy: "owner" });
    const recs = log.map((v) => JSON.parse(v));
    expect(recs.map((r) => r.reason)).toEqual([expect.stringMatching(/^invalid/), expect.stringMatching(/^not-found: DOI not found/)]);
    expect(recs[0]).toMatchObject({ category: "import-problem", tool: "import_by_doi", requestedBy: "owner" });
  });
});
