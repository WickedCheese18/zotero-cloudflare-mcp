import { unzipSync, zlibSync } from "fflate";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getDocumentProxy } from "unpdf";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matchReference } from "../src/pdf/match.js";
import { decodeName, describeRisks, isLocalOrProgramTarget, pdfjsScan, rawScan, type PdfDocLike } from "../src/pdf/safety.js";
import { md5hex, storeAttachment, webdavFiles } from "../src/pdf/upload.js";
import { attachPdfFromUrl, attachPdfSchema, checkUrl, filenameFor } from "../src/tools/attach.js";
import type { ItemData } from "../src/zotero/types.js";
import { fakeZotero, item, memoryKV, type Call } from "./helpers.js";

const fixture = (name: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url).href)));
const paper = fixture("paper.pdf");

afterEach(() => vi.unstubAllGlobals());

describe("safety scan", () => {
  it("passes a clean PDF", async () => {
    expect(rawScan(paper)).toEqual([]);
    expect(await pdfjsScan((await getDocumentProxy(paper.slice())) as unknown as PdfDocLike)).toEqual([]);
  });

  it.each([
    ["risky-openaction-js.pdf", "javascript"],
    ["risky-obfuscated.pdf", "javascript"],
    ["risky-objstm.pdf", "javascript"],
    ["risky-between-streams.pdf", "javascript"],
    ["risky-embedded.pdf", "embedded-file"],
    ["risky-launch.pdf", "launch"],
  ])("raw scan flags %s as %s", (file, feature) => {
    expect(rawScan(fixture(file)).map((r) => r.feature)).toContain(feature);
  });

  it("PDF.js layer independently finds JavaScript and embedded files", async () => {
    const js = await pdfjsScan((await getDocumentProxy(fixture("risky-openaction-js.pdf"))) as unknown as PdfDocLike);
    expect(js.map((r) => r.feature)).toContain("javascript");
    const emb = await pdfjsScan((await getDocumentProxy(fixture("risky-embedded.pdf"))) as unknown as PdfDocLike);
    expect(emb.map((r) => r.feature)).toContain("embedded-file");
  });

  it("gives a specific reason", () => {
    const msg = describeRisks(rawScan(fixture("risky-launch.pdf")));
    expect(msg).toMatch(/^Refused: .*'Launch' action/);
  });

  it("decodes obfuscated names and judges link targets", () => {
    expect(decodeName("J#61vaScript")).toBe("JavaScript");
    expect(isLocalOrProgramTarget("newser.com")).toBe(false);
    expect(isLocalOrProgramTarget("https://x.org/a.exe")).toBe(false);
    expect(isLocalOrProgramTarget("setup.exe")).toBe(true);
    expect(isLocalOrProgramTarget("file:///etc/passwd")).toBe(true);
    expect(isLocalOrProgramTarget("C:\\Windows\\calc")).toBe(true);
  });
});

describe("reference matching", () => {
  const base = { key: "AAAA1111", version: 1, itemType: "journalArticle" } as ItemData;
  const text = "Neural Retrieval for Citation Graphs\nJane Okafor and Lee Chen\ndoi: 10.1234/example.5678";

  it("matches by DOI even with a different title", () => {
    expect(matchReference(text, { ...base, title: "Other", DOI: "https://doi.org/10.1234/EXAMPLE.5678" }).matchedBy).toBe("doi");
  });
  it("matches by title words plus first author", () => {
    const m = matchReference(text, { ...base, title: "Neural retrieval for citation graphs", creators: [{ creatorType: "author", lastName: "Okafor" }] });
    expect(m).toMatchObject({ ok: true, matchedBy: "title-and-author" });
  });
  it("handles accents and line-break hyphens", () => {
    const m = matchReference("Réseaux neuro-\nnaux profonds\nby José Müller", {
      ...base,
      title: "Réseaux neuronaux profonds",
      creators: [{ creatorType: "author", lastName: "Müller" }],
    });
    expect(m.ok).toBe(true);
  });
  it("refuses a different paper and says why", () => {
    const m = matchReference(text, { ...base, title: "Deep learning for protein folding", creators: [{ creatorType: "author", lastName: "Smith" }] });
    expect(m.ok).toBe(false);
    expect(m.reason).toMatch(/title's words.*"Smith"/);
  });
  it("refuses when the title matches but the author doesn't", () => {
    const m = matchReference(text, { ...base, title: "Neural Retrieval for Citation Graphs", creators: [{ creatorType: "author", lastName: "Smith" }] });
    expect(m.ok).toBe(false);
  });
});

describe("URL and filename checks", () => {
  it.each([
    ["http://example.org/a.pdf", /https/],
    ["https://localhost/a.pdf", /private/],
    ["https://192.168.1.2/a.pdf", /private/],
    ["https://user:pw@example.org/a.pdf", /credentials/],
    ["notaurl", /valid URL/],
  ])("refuses %s", (url, re) => {
    expect(() => checkUrl(url)).toThrow(re);
  });
  it("names files sensibly", () => {
    expect(filenameFor(new URL("https://x.org/papers/My%20Paper.pdf"), "T")).toBe("My Paper.pdf");
    expect(filenameFor(new URL("https://x.org/download?id=1"), "A: B/C")).toBe("A_ B_C.pdf");
  });
});

describe("upload", () => {
  const att = { parentKey: "AAAA1111", title: "Full Text PDF", url: "https://x.org/p.pdf", filename: "p.pdf", bytes: paper };
  const created = { successful: { "0": item("NEWATT01", { itemType: "attachment" }) } };

  it("writes Zotero's WebDAV layout to R2", async () => {
    const puts = new Map<string, Uint8Array | string>();
    const bucket = { put: async (k: string, v: Uint8Array | string) => void puts.set(k, v), delete: async () => {} } as unknown as R2Bucket;
    const { zot } = fakeZotero({ "POST /items": created });
    const res = await storeAttachment(zot, bucket, att);
    expect(res).toEqual({ key: "NEWATT01", storedIn: "webdav-r2" });
    const files = unzipSync(puts.get("zotero/NEWATT01.zip") as Uint8Array);
    expect(Object.keys(files)).toEqual(["p.pdf"]);
    expect(String(puts.get("zotero/NEWATT01.prop"))).toMatch(new RegExp(`<hash>${md5hex(paper)}</hash>`));
    expect(webdavFiles(att, "abc", 1).prop).toBe('<properties version="1"><mtime>1</mtime><hash>abc</hash></properties>');
  });

  it("does Zotero Storage's authorize / upload / register steps", async () => {
    const steps: string[] = [];
    const { zot, calls } = fakeZotero({
      "POST /items": created,
      "POST /items/NEWATT01/file": (c: Call) => {
        if (c.body!.startsWith("md5=")) {
          steps.push("authorize");
          return Response.json({ url: "https://uploads.example/", contentType: "multipart/form-data; boundary=x", prefix: "PRE", suffix: "SUF", uploadKey: "uk1" });
        }
        steps.push(`register:${new URLSearchParams(c.body!).get("upload")}`);
        return new Response(null, { status: 204 });
      },
    });
    let uploaded: Uint8Array | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      steps.push("upload");
      uploaded = init.body as Uint8Array;
      return new Response(null, { status: 201 });
    });
    const res = await storeAttachment(zot, undefined, att);
    expect(res.storedIn).toBe("zotero-storage");
    expect(steps).toEqual(["authorize", "upload", "register:uk1"]);
    expect(new TextDecoder().decode(uploaded!.subarray(0, 3))).toBe("PRE");
    const auth = calls.find((c) => c.body?.startsWith("md5="))!;
    expect(auth.headers["If-None-Match"]).toBe("*");
    expect(new URLSearchParams(auth.body!).get("md5")).toBe(md5hex(paper));
  });

  it("removes the just-created attachment if the upload fails", async () => {
    let deleted = "";
    const { zot } = fakeZotero({
      "POST /items": created,
      "POST /items/NEWATT01/file": () => new Response("", { status: 413 }),
      "DELETE /items/NEWATT01": (c: Call) => {
        deleted = c.headers["If-Unmodified-Since-Version"]!;
        return new Response(null, { status: 204 });
      },
    });
    await expect(storeAttachment(zot, undefined, att)).rejects.toThrow(/nothing was attached: .*Storage is full/);
    expect(deleted).toBe("5");
  });
});

describe("attach_pdf_from_url", () => {
  const parent = item("AAAA1111", {
    title: "Neural Retrieval for Citation Graphs",
    creators: [{ creatorType: "author", firstName: "Jane", lastName: "Okafor" }],
  });

  function setup(download: Uint8Array | Response, children: unknown[] = []) {
    const puts = new Map<string, unknown>();
    const bucket = { put: async (k: string, v: unknown) => void puts.set(k, v), delete: async () => {} } as unknown as R2Bucket;
    const { zot, calls } = fakeZotero({
      "GET /items/AAAA1111": parent,
      "GET /items/AAAA1111/children": children,
      "POST /items": { successful: { "0": item("NEWATT01", { itemType: "attachment" }) } },
      "PUT /items/NEWATT01/fulltext": () => new Response(null, { status: 204 }),
    });
    vi.stubGlobal("fetch", async () => (download instanceof Response ? download : new Response(download)));
    return { deps: { zot, files: bucket, cache: memoryKV(), maxBytes: 5e6 }, calls, puts };
  }
  const args = (url = "https://journal.example/paper.pdf") => attachPdfSchema.parse({ key: "AAAA1111", url });

  it("attaches a matching, clean PDF to R2 and indexes its text", async () => {
    const { deps, calls, puts } = setup(paper);
    const res = await attachPdfFromUrl(deps, args());
    expect(res).toMatchObject({ attached: true, attachmentKey: "NEWATT01", storedIn: "webdav-r2", matchedBy: "title-and-author", fullText: "saved-to-zotero" });
    expect(puts.has("zotero/NEWATT01.zip")).toBe(true);
    const created = JSON.parse(calls.find((c) => c.method === "POST")!.body!)[0];
    expect(created).toMatchObject({ itemType: "attachment", parentItem: "AAAA1111", linkMode: "imported_url", contentType: "application/pdf" });
  });

  it("refuses risky PDFs with the specific reason and creates nothing", async () => {
    const { deps, calls } = setup(fixture("risky-openaction-js.pdf"));
    await expect(attachPdfFromUrl(deps, args())).rejects.toThrow(/Refused: .*JavaScript/);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("refuses a PDF of a different paper", async () => {
    const { deps } = setup(fixture("two-pages.pdf"));
    await expect(attachPdfFromUrl(deps, args())).rejects.toThrow(/doesn't appear to be this reference/);
  });

  it("refuses web pages served instead of PDFs", async () => {
    const { deps } = setup(new Response("<!doctype html><html>Sign in</html>", { headers: { "Content-Type": "text/html" } }));
    await expect(attachPdfFromUrl(deps, args())).rejects.toThrow(/web page, not a PDF/);
  });

  it("refuses scanned PDFs it can't check", async () => {
    const { deps } = setup(fixture("blank.pdf"));
    await expect(attachPdfFromUrl(deps, args())).rejects.toThrow(/no readable text/);
  });

  it("refuses files over the size cap", async () => {
    const { deps } = setup(paper);
    await expect(attachPdfFromUrl({ ...deps, maxBytes: 100 }, args())).rejects.toThrow(/Refused: File is/);
  });

  it("does not attach the same file twice", async () => {
    const dup = item("OLDATT01", { itemType: "attachment", contentType: "application/pdf", linkMode: "imported_file", md5: md5hex(paper) });
    const { deps, calls } = setup(paper, [dup]);
    const res = await attachPdfFromUrl(deps, args());
    expect(res).toMatchObject({ attached: false, existingAttachment: "OLDATT01" });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("only attaches to regular items", async () => {
    const { deps } = setup(paper);
    const zot = fakeZotero({ "GET /items/AAAA1111": item("AAAA1111", { itemType: "note" }) }).zot;
    await expect(attachPdfFromUrl({ ...deps, zot }, args())).rejects.toThrow(/regular item/);
  });
});

describe("safety scan: indirect stream lengths (regression)", () => {
  const objStmPdf = (body: string, lengthEntry: (n: number) => string) => {
    // Pad with varied, poorly compressible filler so the stream is far longer than 123 bytes, like real ones.
    let filler = "";
    for (let i = 0; i < 400; i++) filler += ` /K${(i * 7919) % 104729} ${(i * 104723) % 7919}`;
    const data = zlibSync(new TextEncoder().encode(`${body} 4 0 << ${filler} >>`));
    const head = new TextEncoder().encode(
      `%PDF-1.5\n1 0 obj\n<< /Type /ObjStm /N 1 /First 4 ${lengthEntry(data.length)} /Filter /FlateDecode >>\nstream\n`,
    );
    const tail = new TextEncoder().encode(`\nendstream\nendobj\n2 0 obj\n${data.length}\nendobj\n%%EOF\n`);
    const out = new Uint8Array(head.length + data.length + tail.length);
    out.set(head);
    out.set(data, head.length);
    out.set(tail, head.length + data.length);
    return out;
  };

  it("reads object streams whose /Length is a reference ('/Length 1234 0 R')", () => {
    expect(rawScan(objStmPdf("3 0 << /Type /Page >>", () => "/Length 1234 0 R"))).toEqual([]);
    expect(rawScan(objStmPdf("3 0 << /Type /Page >>", (n) => `/Length ${n}`))).toEqual([]);
  });

  it("still finds JavaScript inside such a stream", () => {
    expect(rawScan(objStmPdf("3 0 << /S /JavaScript /JS (x) >>", () => "/Length 1234 0 R")).map((r) => r.feature)).toContain("javascript");
  });
});
