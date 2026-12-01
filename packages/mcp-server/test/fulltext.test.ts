import { zipSync } from "fflate";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runIndexing } from "../src/cron.js";
import type { Env } from "../src/env.js";
import { FileTooLargeError, readCapped } from "../src/pdf/files.js";
import { ExtractionStoppedError, extractingKey, getFullText, NoTextLayerError, parsePageRange, PAGE_BREAK, sliceText, statusKey, type PipelineDeps } from "../src/pdf/fulltext.js";
import { getItemFulltext } from "../src/tools/fulltext.js";
import type { ItemData } from "../src/zotero/types.js";
import { fakeZotero, item, memoryKV } from "./helpers.js";

const twoPages = new Uint8Array(readFileSync(fileURLToPath(new URL("./fixtures/two-pages.pdf", import.meta.url).href)));
const blank = new Uint8Array(readFileSync(fileURLToPath(new URL("./fixtures/blank.pdf", import.meta.url).href)));

const att = (key = "PDF00001", extra: Partial<ItemData> = {}): ItemData =>
  ({ key, version: 3, itemType: "attachment", contentType: "application/pdf", linkMode: "imported_file", filename: "paper.pdf", md5: "abc", title: "PDF", ...extra }) as ItemData;

/** Zotero Storage: /file redirects to a storage URL fetched with global fetch. */
function storageRoutes(bytes: Uint8Array, putStatus = 204) {
  const puts: string[] = [];
  const routes = {
    "GET /items/PDF00001/fulltext": () => new Response("", { status: 404 }),
    "GET /items/PDF00001/file": () => new Response(null, { status: 302, headers: { Location: "https://storage.example/file?sig=1" } }),
    "PUT /items/PDF00001/fulltext": (c: { body?: string }) => {
      puts.push(c.body!);
      return new Response(null, { status: putStatus });
    },
  };
  const downloads: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    downloads.push({ url: String(url), init });
    return new Response(bytes);
  });
  return { routes, puts, downloads };
}

afterEach(() => vi.unstubAllGlobals());

describe("getFullText", () => {
  it("uses Zotero's index when present", async () => {
    const { zot } = fakeZotero({ "GET /items/PDF00001/fulltext": { content: "indexed text", indexedPages: 2, totalPages: 2 } });
    const ft = await getFullText({ zot, maxBytes: 1e6 }, att());
    expect(ft).toMatchObject({ source: "zotero-index", pages: ["indexed text"], pagesKnown: false });
  });

  it("recovers pages from text we wrote back earlier", async () => {
    const { zot } = fakeZotero({ "GET /items/PDF00001/fulltext": { content: `one${PAGE_BREAK}two`, totalPages: 2 } });
    const ft = await getFullText({ zot, maxBytes: 1e6 }, att());
    expect(ft).toMatchObject({ pages: ["one", "two"], pagesKnown: true });
  });

  it("downloads, extracts, writes back to Zotero and caches", async () => {
    const { routes, puts, downloads } = storageRoutes(twoPages);
    const { zot } = fakeZotero(routes);
    const cache = memoryKV();
    const ft = await getFullText({ zot, cache, maxBytes: 1e6 }, att());
    expect(ft).toMatchObject({ source: "extracted", writeBack: "saved-to-zotero", fileSource: "zotero-storage", pagesKnown: true });
    expect(ft.pages).toHaveLength(2);
    expect(ft.pages[0]).toContain("page one");
    const body = JSON.parse(puts[0]!);
    expect(body).toMatchObject({ indexedPages: 2, totalPages: 2 });
    expect(body.content.split(PAGE_BREAK)).toHaveLength(2);
    // The storage download must not carry the Zotero API key.
    expect(JSON.stringify(downloads[0]!.init ?? {})).not.toContain("test-key");
    expect(JSON.parse(cache.store.get(statusKey("PDF00001"))!).state).toBe("indexed");
    // Second read comes from cache without network calls.
    const again = await getFullText({ zot, cache, maxBytes: 1e6 }, att());
    expect(again.source).toBe("cache");
  });

  it("falls back to cache when the key cannot write full text", async () => {
    const { routes } = storageRoutes(twoPages, 403);
    const { zot } = fakeZotero(routes);
    const ft = await getFullText({ zot, cache: memoryKV(), maxBytes: 1e6 }, att());
    expect(ft.writeBack).toBe("cached-only");
  });

  it("reads Zotero WebDAV zips from R2 first", async () => {
    const zip = zipSync({ "paper.pdf": twoPages });
    const bucket = {
      async get(key: string) {
        if (key !== "zotero/PDF00001.zip") return null;
        return { size: zip.byteLength, arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength), body: { cancel: async () => {} } };
      },
    } as unknown as R2Bucket;
    const { zot, calls } = fakeZotero({
      "PUT /items/PDF00001/fulltext": () => new Response(null, { status: 204 }),
    });
    const ft = await getFullText({ zot, files: bucket, maxBytes: 1e6 }, att());
    expect(ft.fileSource).toBe("webdav-r2");
    expect(calls.some((c) => c.url.pathname.endsWith("/file"))).toBe(false);
  });

  it("reports scanned PDFs without a text layer", async () => {
    const { routes } = storageRoutes(blank);
    const { zot } = fakeZotero(routes);
    const cache = memoryKV();
    await expect(getFullText({ zot, cache, maxBytes: 1e6 }, att())).rejects.toBeInstanceOf(NoTextLayerError);
    expect(JSON.parse(cache.store.get(statusKey("PDF00001"))!).state).toBe("no-text-layer");
  });

  it("explains an attempt that Cloudflare stopped (CPU or memory limit), then tries again", async () => {
    const { routes, puts } = storageRoutes(twoPages);
    const { zot } = fakeZotero(routes);
    const cache = memoryKV();
    // A killed request never reaches its cleanup, so its marker is still there.
    await cache.put(extractingKey("PDF00001"), JSON.stringify({ at: "2026-12-01T00:00:00.000Z" }));
    const err = await getFullText({ zot, cache, maxBytes: 1e6 }, att()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExtractionStoppedError);
    expect((err as Error).message).toMatch(/CPU.*Free plan allows 10 ms.*Paid plan/s);
    expect(puts).toHaveLength(0);
    expect(cache.store.has(extractingKey("PDF00001"))).toBe(false);
    // The next request tries again and succeeds.
    const ft = await getFullText({ zot, cache, maxBytes: 1e6 }, att());
    expect(ft.source).toBe("extracted");
    expect(cache.store.has(extractingKey("PDF00001"))).toBe(false);
  });

  it("clears the marker when extraction fails normally", async () => {
    const { routes } = storageRoutes(blank);
    const { zot } = fakeZotero(routes);
    const cache = memoryKV();
    await expect(getFullText({ zot, cache, maxBytes: 1e6 }, att())).rejects.toBeInstanceOf(NoTextLayerError);
    expect(cache.store.has(extractingKey("PDF00001"))).toBe(false);
  });

  it("refuses linked files with a clear message", async () => {
    const { zot } = fakeZotero({});
    await expect(getFullText({ zot, maxBytes: 1e6 }, att("PDF00001", { linkMode: "linked_file" }))).rejects.toThrow(/linked file/);
  });

  it("enforces the size cap while streaming", async () => {
    const res = new Response(new Uint8Array(2000));
    await expect(readCapped(res, 1000)).rejects.toBeInstanceOf(FileTooLargeError);
    const declared = new Response("x", { headers: { "Content-Length": "5000" } });
    await expect(readCapped(declared, 1000)).rejects.toBeInstanceOf(FileTooLargeError);
  });
});

describe("slicing", () => {
  it("parses page ranges", () => {
    expect(parsePageRange("3", 10)).toEqual([3, 3]);
    expect(parsePageRange("3-5", 10)).toEqual([3, 5]);
    expect(parsePageRange("8-", 10)).toEqual([8, 10]);
    expect(parsePageRange("8-99", 10)).toEqual([8, 10]);
    expect(() => parsePageRange("11", 10)).toThrow(/past the end/);
    expect(() => parsePageRange("a", 10)).toThrow(/Invalid/);
  });

  it("chunks by characters with nextOffset and page markers", () => {
    const ft = { pages: ["a".repeat(100), "b".repeat(100), "c".repeat(100)], pagesKnown: true };
    const s = sliceText(ft, { pages: "2-3", offset: 0, maxChars: 50 });
    expect(s.text.startsWith("--- Page 2 ---\n")).toBe(true);
    expect(s.returnedChars).toBe(50);
    expect(s.nextOffset).toBe(50);
    const last = sliceText(ft, { pages: "2-3", offset: s.totalChars - 10, maxChars: 50 });
    expect(last.nextOffset).toBeNull();
  });

  it("refuses page ranges when boundaries are unknown", () => {
    expect(() => sliceText({ pages: ["x"], pagesKnown: false }, { pages: "1", offset: 0, maxChars: 10 })).toThrow(/offset/);
  });
});

describe("get_item_fulltext", () => {
  it("resolves a parent item to its PDF and returns a header plus text", async () => {
    const { zot } = fakeZotero({
      "GET /items/AAAA1111": item("AAAA1111"),
      "GET /items/AAAA1111/children": [
        item("SNAP0001", { itemType: "attachment", contentType: "text/html", linkMode: "imported_url" }),
        item("PDF00001", { itemType: "attachment", contentType: "application/pdf", linkMode: "imported_file" }),
      ],
      "GET /items/PDF00001/fulltext": { content: `first page${PAGE_BREAK}second page`, totalPages: 2 },
    });
    const out = await getItemFulltext({ zot, maxBytes: 1e6 } as PipelineDeps, { key: "AAAA1111", pages: "2", offset: 0, maxChars: 20000 });
    const [header, ...rest] = out.split("\n\n");
    expect(JSON.parse(header!)).toMatchObject({ attachmentKey: "PDF00001", totalPages: 2, pageRange: "2-2", nextOffset: null });
    expect(rest.join("\n\n")).toBe("--- Page 2 ---\nsecond page");
  });
});

describe("cron indexing", () => {
  it("skips indexed and already-tried attachments and processes at most INDEX_PER_RUN", async () => {
    const atts = ["PDF00001", "PDF00002", "PDF00003", "PDF00004", "PDF00005", "PDF00006"].map((k) =>
      item(k, { itemType: "attachment", contentType: "application/pdf", linkMode: "imported_file", md5: k }),
    );
    atts.push(item("HTML0001", { itemType: "attachment", contentType: "text/html", linkMode: "imported_url" }));
    const processed: string[] = [];
    const { zot } = fakeZotero({
      "GET /fulltext": { PDF00001: 10 },
      "GET /items": atts,
    });
    const cache = memoryKV();
    await cache.put(statusKey("PDF00002"), JSON.stringify({ state: "no-text-layer", at: "x" }));
    await cache.put(statusKey("PDF00003"), JSON.stringify({ state: "error", at: "x", attempts: 1 }));
    // Every remaining candidate fails to download: they should be recorded, not retried forever.
    const deps: PipelineDeps = {
      zot: {
        ...zot,
        get: (path: string, q?: Record<string, unknown>) => {
          const m = path.match(/^\/items\/(\w+)\/fulltext$/);
          if (m) processed.push(m[1]!);
          return zot.get(path, q as never);
        },
        raw: zot.raw.bind(zot),
        request: zot.request.bind(zot),
      } as unknown as PipelineDeps["zot"],
      cache,
      maxBytes: 1e6,
    };
    const report = await runIndexing({ INDEX_PER_RUN: "3" } as Env, deps);
    expect(report.candidates).toBe(3);
    expect(processed).toEqual(["PDF00003", "PDF00004", "PDF00005"]);
    expect(report.results.every((r) => r.state === "unavailable")).toBe(true);
    expect(JSON.parse(cache.store.get(statusKey("PDF00004"))!).state).toBe("unavailable");
  });

  it("records PDFs whose reading Cloudflare stopped, and gives up after three tries", async () => {
    const atts = [item("PDF00001", { itemType: "attachment", contentType: "application/pdf", linkMode: "imported_file", md5: "m" })];
    const { zot } = fakeZotero({ "GET /fulltext": {}, "GET /items": atts, "GET /items/PDF00001/fulltext": () => new Response("", { status: 404 }) });
    const cache = memoryKV();
    for (let run = 1; run <= 3; run++) {
      await cache.put(extractingKey("PDF00001"), JSON.stringify({ at: "x" }));
      const report = await runIndexing({} as Env, { zot, cache, maxBytes: 1e6 });
      expect(report.results).toEqual([{ key: "PDF00001", state: "stopped" }]);
      expect(JSON.parse(cache.store.get(statusKey("PDF00001"))!)).toMatchObject({ state: "stopped", attempts: run });
    }
    expect((await runIndexing({} as Env, { zot, cache, maxBytes: 1e6 })).candidates).toBe(0);
  });

  it("does nothing without the CACHE binding", async () => {
    const { zot } = fakeZotero({});
    const report = await runIndexing({} as Env, { zot, maxBytes: 1 });
    expect(report.skippedReason).toMatch(/CACHE/);
  });
});
