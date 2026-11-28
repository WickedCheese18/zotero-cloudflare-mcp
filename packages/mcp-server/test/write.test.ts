import { describe, expect, it } from "vitest";
import { createNote, saveItem, saveItemSchema, textToNoteHtml, updateItem, updateItemSchema } from "../src/tools/write.js";
import { fakeZotero, item, type Call } from "./helpers.js";

describe("update_item", () => {
  const current = item("AAAA1111", { tags: [{ tag: "keep" }, { tag: "Old" }], collections: ["COLL0001"] });

  it("adds/removes tags and collections relative to the current item, with version check", async () => {
    let patched: Record<string, unknown> | undefined;
    const { zot, calls } = fakeZotero({
      "GET /items/AAAA1111": () => Response.json(patched ? { ...current, version: 6, data: { ...current.data, ...patched } } : current),
      "PATCH /items/AAAA1111": (c: Call) => {
        patched = JSON.parse(c.body!);
        return new Response(null, { status: 204 });
      },
    });
    const res = await updateItem(
      zot,
      updateItemSchema.parse({ key: "AAAA1111", addTags: ["new", "keep"], removeTags: ["old"], addToCollections: ["COLL0002"], fields: { date: "2020" } }),
    );
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.headers["If-Unmodified-Since-Version"]).toBe("5");
    expect(patched).toEqual({
      date: "2020",
      tags: [{ tag: "keep" }, { tag: "new" }],
      collections: ["COLL0001", "COLL0002"],
    });
    expect(res.tags).toEqual(["keep", "new"]);
  });

  it("does not send tags or collections when not asked to change them", async () => {
    let body = "";
    const { zot } = fakeZotero({
      "GET /items/AAAA1111": current,
      "PATCH /items/AAAA1111": (c: Call) => {
        body = c.body!;
        return new Response(null, { status: 204 });
      },
    });
    await updateItem(zot, updateItemSchema.parse({ key: "AAAA1111", fields: { extra: "x" } }));
    expect(JSON.parse(body)).toEqual({ extra: "x" });
  });

  it("refuses protected fields and empty updates", async () => {
    const { zot } = fakeZotero({});
    await expect(updateItem(zot, updateItemSchema.parse({ key: "AAAA1111", fields: { tags: "x" } }))).rejects.toThrow(/cannot be changed/);
    await expect(updateItem(zot, updateItemSchema.parse({ key: "AAAA1111" }))).rejects.toThrow(/Nothing to change/);
  });

  it("reports a version conflict clearly", async () => {
    const { zot } = fakeZotero({
      "GET /items/AAAA1111": current,
      "PATCH /items/AAAA1111": () => new Response("", { status: 412 }),
    });
    await expect(updateItem(zot, updateItemSchema.parse({ key: "AAAA1111", addTags: ["x"] }))).rejects.toThrow(/version conflict/);
  });
});

describe("save_item / create_note", () => {
  it("creates an item with a write token", async () => {
    const { zot, calls } = fakeZotero({
      "POST /items": { successful: { "0": item("NEW00001", { title: "T" }) } },
    });
    const res = await saveItem(zot, saveItemSchema.parse({ itemType: "book", title: "T", fields: { date: "2001" }, tags: ["a"] }));
    expect(res.created).toBe("NEW00001");
    expect(calls[0]!.headers["Zotero-Write-Token"]).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(calls[0]!.body!)[0]).toMatchObject({ itemType: "book", title: "T", date: "2001", tags: [{ tag: "a" }] });
  });

  it("surfaces Zotero's per-item failure", async () => {
    const { zot } = fakeZotero({ "POST /items": { failed: { "0": { code: 400, message: "Invalid field 'foo'" } } } });
    await expect(saveItem(zot, saveItemSchema.parse({ itemType: "book", title: "T", fields: { foo: "x" } }))).rejects.toThrow(/Invalid field/);
  });

  it("escapes note HTML", async () => {
    expect(textToNoteHtml("a <script>\nb\n\nc & d")).toBe("<p>a &lt;script&gt;<br/>b</p>\n<p>c &amp; d</p>");
    const { zot, calls } = fakeZotero({ "POST /items": { successful: { "0": item("NOTE0001", { itemType: "note" }) } } });
    await createNote(zot, { parentKey: "AAAA1111", text: "hi", tags: [] });
    expect(JSON.parse(calls[0]!.body!)[0]).toMatchObject({ itemType: "note", parentItem: "AAAA1111", note: "<p>hi</p>" });
  });
});
