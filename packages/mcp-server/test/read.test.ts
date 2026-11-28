import { describe, expect, it } from "vitest";
import { getItem, getLibraryStats, listCollections, searchItems, searchItemsSchema } from "../src/tools/read.js";
import { ZoteroClient } from "../src/zotero/client.js";
import { noteToText } from "../src/zotero/format.js";
import { fakeZotero, item } from "./helpers.js";

describe("ZoteroClient", () => {
  it("sends API version and key headers, builds repeated tag params", async () => {
    const { zot, calls } = fakeZotero({ "GET /items/top": [] });
    await zot.get("/items/top", { tag: ["a", "b"], q: "x", empty: "" });
    const c = calls[0]!;
    expect(c.headers["Zotero-API-Version"]).toBe("3");
    expect(c.headers["Zotero-API-Key"]).toBe("test-key");
    expect(c.url.pathname).toBe("/users/123/items/top");
    expect(c.url.searchParams.getAll("tag")).toEqual(["a", "b"]);
    expect(c.url.searchParams.has("empty")).toBe(false);
  });

  it("retries on 429 then succeeds", async () => {
    let n = 0;
    const { zot, calls } = fakeZotero({
      "GET /items": () => (n++ === 0 ? new Response("", { status: 429, headers: { "Retry-After": "1" } }) : Response.json([])),
    });
    await zot.get("/items");
    expect(calls).toHaveLength(2);
  });

  it("does not leak the API key in 403 errors", async () => {
    const { zot } = fakeZotero({ "GET /items": () => new Response("Invalid key test-key", { status: 403 }) });
    await expect(zot.get("/items")).rejects.toThrow(/lacks permission/);
    await expect(zot.get("/items")).rejects.not.toThrow(/test-key/);
  });

  it("rejects a non-numeric library ID", () => {
    expect(() => new ZoteroClient({ apiKey: "k", libraryId: "abc" })).toThrow(/numeric/);
  });
});

describe("search_items", () => {
  it("searches top-level items in a collection with qmode", async () => {
    const { zot, calls } = fakeZotero({
      "GET /collections/ABCD1234/items/top": [
        item("AAAA1111", { title: "Attention", DOI: "10.1/x", tags: [{ tag: "ml" }], abstractNote: "x".repeat(500) }, { creatorSummary: "Vaswani et al.", parsedDate: "2017-06-12" }),
      ],
    });
    const args = searchItemsSchema.parse({ query: "attention", qmode: "everything", collection: "ABCD1234" });
    const res = await searchItems(zot, args);
    expect(calls[0]!.url.searchParams.get("qmode")).toBe("everything");
    expect(res.items[0]).toMatchObject({ key: "AAAA1111", title: "Attention", creators: "Vaswani et al.", year: "2017", tags: ["ml"] });
    expect(String(res.items[0]!.abstract).length).toBeLessThanOrEqual(301);
    expect(res.nextStart).toBeNull();
  });
});

describe("get_item", () => {
  it("returns metadata, attachments and note previews", async () => {
    const { zot } = fakeZotero({
      "GET /items/AAAA1111": item("AAAA1111", { title: "Paper", creators: [{ creatorType: "author", firstName: "A", lastName: "B" }], extra: "", volume: "3" }),
      "GET /items/AAAA1111/children": [
        item("PDF00001", { itemType: "attachment", contentType: "application/pdf", linkMode: "imported_file", title: "Full Text PDF", filename: "p.pdf" }),
        item("NOTE0001", { itemType: "note", note: "<p>Hello &amp; <b>world</b></p>" }),
      ],
    });
    const res = await getItem(zot, { key: "AAAA1111", includeNotes: false });
    expect(res).toMatchObject({ title: "Paper", creators: ["A B"], volume: "3" });
    expect(res).not.toHaveProperty("extra");
    expect(res.attachments).toEqual([expect.objectContaining({ key: "PDF00001", isPdf: true })]);
    expect(res.notes).toEqual([{ key: "NOTE0001", text: "Hello & world" }]);
  });
});

describe("list_collections", () => {
  it("builds full paths", async () => {
    const { zot } = fakeZotero({
      "GET /collections": [
        { key: "PARENT01", version: 1, meta: { numItems: 2 }, data: { key: "PARENT01", name: "Research", parentCollection: false } },
        { key: "CHILD001", version: 1, meta: { numItems: 5 }, data: { key: "CHILD001", name: "ML", parentCollection: "PARENT01" } },
      ],
    });
    const res = await listCollections(zot, {});
    expect(res.collections.map((c) => c.path)).toEqual(["Research", "Research / ML"]);
  });
});

describe("get_library_stats", () => {
  it("counts via Total-Results and the fulltext map", async () => {
    const { zot } = fakeZotero({
      "GET /items/top": [{}, {}],
      "GET /items": [{}],
      "GET /collections": [],
      "GET /tags": [{}, {}, {}],
      "GET /fulltext": { AAAA1111: 3, BBBB2222: 4 },
    });
    const res = await getLibraryStats(zot);
    expect(res).toMatchObject({ topLevelItems: 2, tags: 3, attachmentsWithIndexedFullText: 2 });
  });
});

describe("noteToText", () => {
  it("strips tags and decodes entities", () => {
    expect(noteToText("<h1>T</h1><p>a<br>b &lt;c&gt;</p>")).toBe("T\na\nb <c>");
  });
});
