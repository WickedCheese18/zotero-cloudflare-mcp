import { strToU8, unzipSync, zipSync } from "fflate";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { detectKind, inspect, Refused, sanitizeHtml } from "../src/files/inspect.js";
import { itemIds, jatsSupplementNames, verifyFulltext, verifySupplement } from "../src/files/verify.js";
import { crc32, listZip, readEntry, storedZipParts, concat } from "../src/files/zip.js";
import { findCandidates, pmcDatasetPdf } from "../src/tools/openaccess.js";
import { createManifestLink, createUploadLinks, handleManifest, handleUpload, MANIFEST_MAX_FILES, parseCsv } from "../src/tools/upload.js";
import type { ItemData } from "../src/zotero/types.js";
import { fakeZotero, item, memoryKV, type Call } from "./helpers.js";

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const fixture = (name: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url).href)));

const ITEM = {
  key: "ITEM0001",
  version: 1,
  itemType: "journalArticle",
  title: "Neural Retrieval for Citation Graphs",
  creators: [{ creatorType: "author", firstName: "Jane", lastName: "Okafor" }],
  DOI: "10.1234/example.5678",
  extra: "PMID: 31234567\nPMCID: PMC7654321",
} as ItemData;
const ids = itemIds(ITEM);
/** GET /items?itemKey=A,B: the batched parent lookup; only ITEM0001 exists. */
const itemsByKey = (c: Call) => Response.json((c.url.searchParams.get("itemKey") ?? "").split(",").filter((k) => k === "ITEM0001").map((k) => item(k, ITEM)));

const jats = (doi: string, supp = "") =>
  enc(`<?xml version="1.0"?><article><front><article-meta><article-id pub-id-type="doi">${doi}</article-id><title-group><article-title>Neural Retrieval for Citation Graphs</article-title></title-group></article-meta></front><body><p>Text.</p>${supp}</body><back><ref-list><ref><pub-id pub-id-type="doi">10.9999/other</pub-id></ref></ref-list></back></article>`);
const docx = (text: string, extra: Record<string, Uint8Array> = {}) =>
  zipSync({
    "[Content_Types].xml": strToU8('<Types><Default Extension="xml" ContentType="application/xml"/></Types>'),
    "word/document.xml": strToU8(`<w:document><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`),
    ...extra,
  });

describe("zip helpers", () => {
  it("lists and reads entries, and writes a valid stored zip", () => {
    const z = zipSync({ "a.txt": strToU8("hello"), "dir/b.csv": strToU8("x,y") });
    const entries = listZip(z);
    expect(entries.map((e) => e.name).sort()).toEqual(["a.txt", "dir/b.csv"]);
    expect(new TextDecoder().decode(readEntry(z, entries.find((e) => e.name === "a.txt")!))).toBe("hello");
    const data = strToU8("stored content");
    const out = concat(storedZipParts("file.pdf", data).parts);
    expect(unzipSync(out)["file.pdf"]).toEqual(data);
    expect(crc32(strToU8("123456789"))).toBe(0xcbf43926);
  });
});

describe("inspect: type detection and safety rules", () => {
  it("detects types by content", () => {
    expect(detectKind(fixture("paper.pdf"), "x.bin")).toBe("pdf");
    expect(detectKind(jats("10.1/x"), "a.nxml")).toBe("xml");
    expect(detectKind(enc("<!doctype html><html></html>"), "a.html")).toBe("html");
    expect(detectKind(enc("a,b\n1,2"), "t.csv")).toBe("csv");
    expect(detectKind(docx("hi"), "t.docx")).toBe("docx");
    expect(detectKind(zipSync({ "a.csv": strToU8("1") }), "s.zip")).toBe("zip");
    expect(() => detectKind(new Uint8Array([0, 1, 2, 3]), "x.bin")).toThrow(/not accepted/);
    expect(() => detectKind(enc("plain"), "notes.txt")).toThrow(/\.txt text is not accepted/);
  });

  it.each([
    ["macro document", () => inspect(docx("x", { "word/vbaProject.bin": strToU8("VBA") }), "a.docx"), /macros/],
    ["macro-enabled type", () => inspect(zipSync({ "[Content_Types].xml": strToU8("application/vnd.ms-word.document.macroEnabled.main+xml"), "word/document.xml": strToU8("<w:t>x</w:t>") }), "a.docx"), /macro-enabled/],
    ["embedded program", () => inspect(docx("x", { "word/embeddings/oleObject1.bin": strToU8("x") }), "a.docx"), /embedded program/],
    ["DDE field", () => inspect(zipSync({ "[Content_Types].xml": strToU8("x"), "word/document.xml": strToU8('<w:instrText> DDEAUTO c:\\\\windows\\\\cmd.exe "/k calc"</w:instrText>') }), "a.docx"), /DDE/],
    ["program in zip", () => inspect(zipSync({ "data.csv": strToU8("1"), "run.exe": strToU8("MZ") }), "s.zip"), /program/],
    ["nested archive", () => inspect(zipSync({ "inner.zip": zipSync({ "a.txt": strToU8("x") }) }), "s.zip"), /another archive/],
    ["macro xlsm in zip", () => inspect(zipSync({ "t.xlsm": strToU8("x") }), "s.zip"), /macro/],
    ["XML entities", () => inspect(enc('<?xml version="1.0"?><!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><article/>'), "a.xml"), /entities/],
    ["CSV DDE", () => inspect(enc('a,b\n=cmd|" /C calc"!A0,2'), "t.csv"), /DDE/],
  ])("refuses: %s", (_name, run, re) => {
    expect(run).toThrow(Refused);
    expect(run).toThrow(re);
  });

  it("accepts a plain docx and extracts its text", () => {
    expect(inspect(docx("Supplementary Table S1 for doi 10.1234/example.5678"), "s1.docx").text).toContain("10.1234/example.5678");
  });

  it("strips scripts, frames, handlers and javascript: links from HTML", () => {
    const { html, removed } = sanitizeHtml(
      '<html><head><script>alert(1)</script><meta http-equiv="refresh" content="0;url=x"></head><body onload="x()"><a href="javascript:evil()">a</a><iframe src="x"></iframe><p>Text</p></body></html>',
    );
    expect(html).not.toMatch(/script|onload|iframe|refresh|javascript:/i);
    expect(html).toContain("<p>Text</p>");
    expect(removed).toBe(5);
  });
});

describe("verification", () => {
  it("full text XML: matches by the JATS article-id, ignoring cited references", () => {
    expect(verifyFulltext(inspect(jats("10.1234/EXAMPLE.5678"), "a.xml"), ITEM, ids)).toMatchObject({ ok: true, method: "JATS article-id 10.1234/example.5678" });
    const other = verifyFulltext(inspect(jats("10.9999/other"), "a.xml"), { ...ITEM, title: "Something unrelated entirely here" }, ids);
    expect(other.ok).toBe(false);
    expect(other.checks.join()).toMatch(/different article/);
  });

  it("full text HTML: matches by citation_doi", () => {
    const html = enc('<html><head><meta name="citation_doi" content="10.1234/example.5678"></head><body>x</body></html>');
    expect(verifyFulltext(inspect(html, "a.html"), ITEM, ids, new TextDecoder().decode(html)).ok).toBe(true);
  });

  it("supplements: (a) listed in the official JATS record", async () => {
    const record = new TextDecoder().decode(jats("10.1234/example.5678", '<supplementary-material><media xlink:href="Table_S1.xlsx"/></supplementary-material>'));
    expect(jatsSupplementNames(record)).toEqual(["table_s1.xlsx"]);
    const fetchImpl = (async (u: string) => (String(u).includes("PMC7654321/fullTextXML") ? new Response(record) : new Response("", { status: 404 }))) as unknown as typeof fetch;
    const v = await verifySupplement(inspect(enc("a,b\n1,2"), "x.csv"), "Table_S1.xlsx", ITEM, ids, { fetch: fetchImpl });
    expect(v).toMatchObject({ ok: true, method: "listed as a supplement in PMC7654321's official record" });
  });

  it("supplements: (b) identifier inside, (c) identifier in the filename, else refused with the checks", async () => {
    const noRecord = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    expect((await verifySupplement(inspect(docx("Data for doi:10.1234/example.5678"), "s.docx"), "s.docx", ITEM, ids, { fetch: noRecord })).method).toMatch(/DOI/);
    expect((await verifySupplement(inspect(enc("a,b\n1,2"), "x.csv"), "PMC7654321_S2.csv", ITEM, ids, { fetch: noRecord })).method).toMatch(/filename contains PMC7654321/);
    const fail = await verifySupplement(inspect(enc("a,b\n1,2"), "x.csv"), "table2.csv", ITEM, ids, { fetch: noRecord });
    expect(fail.ok).toBe(false);
    expect(fail.checks).toHaveLength(3);
  });
});

describe("upload links end to end", () => {
  function world() {
    const kv = memoryKV();
    const r2 = new Map<string, unknown>();
    const quarantine = new Map<string, unknown>();
    const bucket = (m: Map<string, unknown>) =>
      ({
        put: async (k: string, v: unknown, o?: { customMetadata?: Record<string, string> }) => void m.set(k, { v, meta: o?.customMetadata }),
        get: async (k: string) => (m.has(k) ? { text: async () => String((m.get(k) as { v: unknown }).v), json: async () => JSON.parse(String((m.get(k) as { v: unknown }).v)) } : null),
        head: async (k: string) => (m.has(k) ? { customMetadata: (m.get(k) as { meta?: Record<string, string> }).meta } : null),
        delete: async () => {},
        list: async () => ({ objects: [...m.keys()].map((key) => ({ key })), truncated: false }),
      }) as unknown as R2Bucket;
    let n = 0;
    const children: unknown[] = [];
    const { zot } = fakeZotero({
      "GET /items/ITEM0001": item("ITEM0001", ITEM),
      "GET /items": itemsByKey,
      "GET /items/ITEM0001/children": () => Response.json(children),
      "POST /items": (c: Call) => {
        const att = JSON.parse(c.body!)[0];
        const created = item(`ATT0000${++n}`, att);
        children.push(created);
        return Response.json({ successful: { "0": created } });
      },
      "PUT /items/ATT00001/fulltext": () => new Response(null, { status: 204 }),
      "PUT /items/ATT00002/fulltext": () => new Response(null, { status: 204 }),
    });
    const env = { CACHE: kv, ZOTERO_FILES: bucket(r2), UNVERIFIED_FILES: bucket(quarantine), MAX_UPLOAD_MB: "60" };
    const noRecord = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    const link = async (bytes: Uint8Array, filename: string, kind: "fulltext" | "supplement") => {
      const res = await createUploadLinks(zot, env, { files: [{ key: "ITEM0001", filename, size: bytes.length, sha256: sha(bytes), kind }] }, { origin: "https://mcp.example", requestedBy: "owner" });
      return (res.links[0] as { url: string }).url;
    };
    const send = async (url: string, bytes: Uint8Array) => {
      const res = await handleUpload(new Request(url, { method: "PUT", body: bytes }), { zot, env, fetch: noRecord });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    return { r2, quarantine, link, send, zot, env, noRecord };
  }

  it("attaches a verified full text, then refuses a reused link and dedupes a re-upload", async () => {
    const w = world();
    const xml = jats("10.1234/example.5678");
    const url = await w.link(xml, "article.xml", "fulltext");
    const first = await w.send(url, xml);
    expect(first).toMatchObject({ status: 201, body: { status: "attached", attachmentKey: "ATT00001", storedIn: "webdav-r2", fullTextIndexed: true } });
    expect(w.r2.has("zotero/ATT00001.zip")).toBe(true);
    expect((await w.send(url, xml)).status).toBe(404); // single use
    const again = await w.send(await w.link(xml, "article.xml", "fulltext"), xml);
    expect(again.body).toMatchObject({ status: "already-attached", attachmentKey: "ATT00001" });
  });

  it("refuses a file that does not match the link", async () => {
    const w = world();
    const url = await w.link(enc("a,b"), "t.csv", "supplement");
    expect((await w.send(url, enc("x,y"))).body).toMatchObject({ status: "refused", reason: expect.stringMatching(/SHA-256/) });
  });

  it("refuses unsafe files and keeps a permanent safety record (not the file)", async () => {
    const w = world();
    const bad = docx("x", { "word/vbaProject.bin": strToU8("VBA") });
    const res = await w.send(await w.link(bad, "s1.docx", "supplement"), bad);
    expect(res.body).toMatchObject({ status: "refused", safety: true });
    const logs = [...w.quarantine.keys()].filter((k) => k.startsWith("safety-log/"));
    expect(logs).toHaveLength(1);
    const rec = JSON.parse(String((w.quarantine.get(logs[0]!) as { v: unknown }).v));
    expect(rec).toMatchObject({ source: "upload", itemKey: "ITEM0001", filename: "s1.docx", requestedBy: "owner", reason: expect.stringMatching(/macros/) });
    expect([...w.quarantine.keys()].some((k) => k.startsWith("ITEM0001/"))).toBe(false);

    const risky = fixture("risky-openaction-js.pdf");
    const r2 = await w.send(await w.link(risky, "s2.pdf", "supplement"), risky);
    expect(r2.body).toMatchObject({ status: "refused", safety: true, reason: expect.stringMatching(/JavaScript/) });
  });

  it("sets aside safe but unverified supplements in the separate bucket", async () => {
    const w = world();
    const csv = enc("a,b\n1,2");
    const res = await w.send(await w.link(csv, "table2.csv", "supplement"), csv);
    expect(res.body).toMatchObject({ status: "set-aside-unverified", location: "ITEM0001/table2.csv" });
    expect(w.quarantine.has("ITEM0001/table2.csv")).toBe(true);
    expect(w.quarantine.has("ITEM0001/table2.csv.json")).toBe(true);
    expect([...w.r2.keys()]).toEqual([]); // never in the Zotero bucket
  });
});

describe("open-access sources", () => {
  it("picks the newest PDF in PMC's open-access dataset", async () => {
    const f = (async () => new Response("<ListBucketResult><Key>PMC1.1/PMC1.1.pdf</Key><Key>PMC1.2/PMC1.2.pdf</Key><Key>PMC1.2/PMC1.2.json</Key></ListBucketResult>")) as unknown as typeof fetch;
    expect(await pmcDatasetPdf(f, "PMC1")).toBe("https://pmc-oa-opendata.s3.amazonaws.com/PMC1.2/PMC1.2.pdf");
  });

  it("orders candidates: given, PMC, Europe PMC, Unpaywall, OpenAlex, Semantic Scholar; de-duplicated", async () => {
    const f = (async (u: string) => {
      const url = String(u);
      if (url.includes("europepmc")) return Response.json({ resultList: { result: [{ pmcid: "PMC7654321", fullTextUrlList: { fullTextUrl: [{ availability: "Open access", documentStyle: "pdf", url: "https://europepmc.org/a?pdf=render" }] } }] } });
      if (url.includes("pmc-oa-opendata")) return new Response("<Key>PMC7654321.1/PMC7654321.1.pdf</Key>");
      if (url.includes("unpaywall")) return Response.json({ best_oa_location: { url_for_pdf: "https://pub.example/p.pdf" }, oa_locations: [] });
      if (url.includes("openalex")) return Response.json({ best_oa_location: { pdf_url: "https://pub.example/p.pdf" }, locations: [{ pdf_url: "https://repo.example/r.pdf", version: "acceptedVersion" }] });
      if (url.includes("semanticscholar")) return Response.json({ openAccessPdf: { url: "https://s2.example/s.pdf" } });
      return new Response("", { status: 404 });
    }) as unknown as typeof fetch;
    const { candidates } = await findCandidates(item("ITEM0001", ITEM), { fetch: f, unpaywallEmail: "me@example.org" }, "https://given.example/g.pdf");
    expect(candidates.map((c) => c.source)).toEqual(["given URL", "PMC open-access dataset", "Europe PMC", "Unpaywall", "OpenAlex", "Semantic Scholar"]);
    const { notes } = await findCandidates(item("ITEM0001", ITEM), { fetch: f });
    expect(notes.join()).toMatch(/Unpaywall skipped/);
  });
});

describe("HTML pages without identifiers", () => {
  const page = (canonical: string) =>
    enc(`<html><head><title>Physical activity guidelines</title><link rel="canonical" href="${canonical}"></head><body><p>Guidance text.</p></body></html>`);
  const govItem = { key: "GOV00001", version: 1, itemType: "webpage", title: "UK Chief Medical Officers' physical activity guidelines", url: "https://www.gov.uk/government/publications/physical-activity-guidelines-uk-chief-medical-officers-report", creators: [] } as unknown as ItemData;

  it("verifies by the page's canonical address equal to the item's URL", () => {
    const v = verifyFulltext(inspect(page("https://gov.uk/government/publications/physical-activity-guidelines-uk-chief-medical-officers-report/"), "p.html"), govItem, itemIds(govItem), new TextDecoder().decode(page("https://gov.uk/government/publications/physical-activity-guidelines-uk-chief-medical-officers-report/")));
    expect(v).toMatchObject({ ok: true, method: "the page's canonical address equals the item's URL" });
  });

  it("does not verify a page from a different address", () => {
    const html = page("https://www.gov.uk/government/publications/something-else");
    const v = verifyFulltext(inspect(html, "p.html"), govItem, itemIds(govItem), new TextDecoder().decode(html));
    expect(v.ok).toBe(false);
    expect(v.checks.join()).toMatch(/stated address differs/);
  });
});

describe("extended types (owner approved 1 Dec 2026)", () => {
  const legacyDoc = fixture("legacy.doc"); // made by LibreOffice, contains the item's DOI
  const legacyXls = fixture("legacy.xls");

  /** Rename a directory entry in an OLE file (UTF-16LE name + its length field). */
  const renameEntry = (b: Uint8Array, from: string, to: string) => {
    const out = b.slice();
    const pat = new Uint8Array([...from].flatMap((c) => [c.charCodeAt(0), 0]));
    let at = -1;
    for (let i = 0; i < out.length - pat.length && at < 0; i++) if (pat.every((x, j) => out[i + j] === x)) at = i;
    if (at < 0) throw new Error(`entry ${JSON.stringify(from)} not found`);
    out.fill(0, at, at + 64);
    [...to].forEach((c, j) => {
      out[at + j * 2] = c.charCodeAt(0);
      out[at + j * 2 + 1] = 0;
    });
    out[at + 64] = (to.length + 1) * 2;
    out[at + 65] = 0;
    return out;
  };

  it("accepts PNG, JPEG and TIFF by signature, only as supplements", async () => {
    expect(detectKind(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), "f.png")).toBe("png");
    expect(detectKind(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]), "f.jpg")).toBe("jpeg");
    expect(detectKind(new Uint8Array([0x49, 0x49, 0x2a, 0x00, 8, 0]), "f.tif")).toBe("tiff");
    const png = inspect(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), "PMC7654321_fig1.png");
    expect(verifyFulltext(png, ITEM, ids).ok).toBe(false);
    const noRecord = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    expect((await verifySupplement(png, "PMC7654321_fig1.png", ITEM, ids, { fetch: noRecord })).ok).toBe(true);
  });

  it("refuses SVG (scripts) and Outlook .msg as not accepted, without a safety flag", () => {
    expect(() => detectKind(enc('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'), "f.svg")).toThrow(/SVG/);
    try {
      detectKind(legacyDoc, "mail.msg");
    } catch (err) {
      expect((err as Refused).safety).toBe(false);
    }
  });

  it("accepts a plain PPTX and refuses macro-enabled or macro-carrying ones", () => {
    const pptx = (extra: Record<string, Uint8Array> = {}, types = "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml") =>
      zipSync({
        "[Content_Types].xml": strToU8(`<Types><Override ContentType="${types}"/></Types>`),
        "ppt/presentation.xml": strToU8("<p:presentation/>"),
        "ppt/slides/slide1.xml": strToU8("<p:sld><a:t>Slides for doi 10.1234/example.5678</a:t></p:sld>"),
        ...extra,
      });
    expect(inspect(pptx(), "talk.pptx")).toMatchObject({ kind: "pptx" });
    expect(inspect(pptx(), "talk.pptx").text).toContain("10.1234/example.5678");
    expect(() => inspect(pptx({ "ppt/vbaProject.bin": strToU8("VBA") }), "talk.pptx")).toThrow(/macros/);
    expect(() => inspect(pptx({}, "application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml"), "talk.pptx")).toThrow(/macro-enabled/);
    expect(() => inspect(pptx(), "talk.pptm")).toThrow(/macro-enabled variants/);
  });

  it("accepts clean legacy DOC/XLS (real LibreOffice files) and reads their text", () => {
    expect(inspect(legacyDoc, "supp.doc")).toMatchObject({ kind: "doc", contentType: "application/msword" });
    expect(inspect(legacyDoc, "supp.doc").text).toContain("10.1234/example.5678");
    expect(inspect(legacyXls, "supp.xls").text).toContain("10.1234/example.5678");
  });

  it.each([
    ["VBA macros (Macros storage)", () => renameEntry(legacyDoc, "\u0001Ole", "Macros"), "supp.doc", /macros/],
    ["VBA project in a workbook", () => renameEntry(legacyXls, "\u0001Ole", "_VBA_PROJECT_CUR"), "supp.xls", /macros/],
    ["embedded file package", () => renameEntry(legacyDoc, "\u0001CompObj", "\u0001Ole10Native"), "supp.doc", /embedded file package/],
    ["Equation Editor object", () => renameEntry(legacyDoc, "\u0001CompObj", "Equation Native"), "supp.doc", /Equation Editor/],
  ])("refuses legacy files with %s, as a safety finding", (_n, make, name, re) => {
    try {
      inspect(make(), name);
      throw new Error("not refused");
    } catch (err) {
      expect(err).toBeInstanceOf(Refused);
      expect((err as Refused).message).toMatch(re);
      expect((err as Refused).safety).toBe(true);
    }
  });

  it("refuses an Excel 4.0 macro sheet (BOUNDSHEET of type macro)", () => {
    // Patch the real workbook's BOUNDSHEET record (type 0x0085) to sheet type 0x01 (macro).
    const b = legacyXls.slice();
    let patched = false;
    for (let i = 0; i < b.length - 12 && !patched; i++) {
      if (b[i] === 0x85 && b[i + 1] === 0x00 && b[i + 2]! >= 8 && b[i + 2]! < 64 && b[i + 3] === 0x00 && b[i + 4 + 5] === 0x00) {
        b[i + 4 + 5] = 0x01;
        patched = true;
      }
    }
    expect(patched).toBe(true);
    expect(() => inspect(b, "supp.xls")).toThrow(/Excel 4\.0 macro sheet/);
  });

  it("checks legacy Office files inside ZIPs too", () => {
    expect(() => inspect(zipSync({ "S1.doc": renameEntry(legacyDoc, "\u0001Ole", "Macros") }), "supps.zip")).toThrow(/S1\.doc inside the ZIP: .*macros/);
    expect(inspect(zipSync({ "S1.doc": legacyDoc }), "supps.zip").kind).toBe("zip");
  });
});

describe("persistent logging of every problem (owner: 'any error or issue should go into the persistent log')", () => {
  it("logs refused, set-aside and invalid-link uploads in issue-log/, safety ones only in safety-log/", async () => {
    const kv = memoryKV();
    const log = new Map<string, string>();
    const quarantine = {
      put: async (k: string, v: unknown) => void log.set(k, String(v instanceof Uint8Array ? "<bytes>" : v)),
      head: async () => null,
    } as unknown as R2Bucket;
    const children: unknown[] = [];
    const { zot } = fakeZotero({ "GET /items/ITEM0001": item("ITEM0001", ITEM), "GET /items": itemsByKey, "GET /items/ITEM0001/children": () => Response.json(children) });
    const env = { CACHE: kv, ZOTERO_FILES: undefined, UNVERIFIED_FILES: quarantine, MAX_UPLOAD_MB: "60" };
    const noRecord = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    const send = async (bytes: Uint8Array, filename: string) => {
      const r = await createUploadLinks(zot, env, { files: [{ key: "ITEM0001", filename, size: bytes.length, sha256: sha(bytes), kind: "supplement" }] }, { origin: "https://x", requestedBy: "owner" });
      return handleUpload(new Request((r.links[0] as { url: string }).url, { method: "PUT", body: bytes }), { zot, env, fetch: noRecord });
    };
    await send(enc("just text"), "notes.txt"); // not accepted
    await send(enc("a,b\n1,2"), "table9.csv"); // safe, unverified -> set aside
    await send(docx("x", { "word/vbaProject.bin": strToU8("VBA") }), "macro.docx"); // safety
    await handleUpload(new Request("https://x/upload/bogus", { method: "PUT", body: "x" }), { zot, env, fetch: noRecord });

    const issues = [...log.entries()].filter(([k]) => k.startsWith("issue-log/")).map(([, v]) => JSON.parse(v));
    const safety = [...log.keys()].filter((k) => k.startsWith("safety-log/"));
    expect(issues.map((i) => i.category).sort()).toEqual(["upload-link", "upload-refused", "upload-set-aside"]);
    expect(issues.find((i) => i.category === "upload-refused")).toMatchObject({ filename: "notes.txt", requestedBy: "owner", reason: expect.stringMatching(/not accepted/) });
    expect(issues.find((i) => i.category === "upload-set-aside").details.checks.length).toBeGreaterThan(0);
    expect(safety).toHaveLength(1); // the macro file, and not duplicated in issue-log
  });
});

describe("upload manifests (bulk links without per-file typing)", () => {
  function setup() {
    const kv = memoryKV();
    const log = new Map<string, string>();
    const quarantine = { put: async (k: string, v: unknown) => void log.set(k, String(v)), head: async () => null } as unknown as R2Bucket;
    const { zot, calls } = fakeZotero({ "GET /items": itemsByKey });
    const env = { CACHE: kv, ZOTERO_FILES: undefined, UNVERIFIED_FILES: quarantine, MAX_UPLOAD_MB: "60" };
    const issues = () => [...log.entries()].filter(([k]) => k.startsWith("issue-log/")).map(([, v]) => JSON.parse(v));
    const put = (url: string, body: string) => handleManifest(new Request(url, { method: "PUT", body }), { zot, env });
    return { kv, env, zot, calls, issues, put };
  }
  const hash = "a".repeat(64);

  it("turns a CSV manifest into upload links, one per row, with row problems reported and logged", async () => {
    const w = setup();
    const m = await createManifestLink(w.env, { origin: "https://mcp.example", requestedBy: "owner" });
    expect(m.url).toMatch(/^https:\/\/mcp\.example\/upload-manifest\/[\w-]{43}$/);
    const csv = [
      "key,filename,size,sha256,kind",
      `ITEM0001,"Smith, 2020.pdf",1000,${hash},fulltext`,
      `ITEM0001,table1.csv,20,${hash},supplement`,
      `NOPE0000,x.pdf,10,${hash},fulltext`, // no such item
      `ITEM0001,big.pdf,999999999,${hash},fulltext`, // over the size limit
      `ITEM0001,bad.pdf,10,not-a-hash,fulltext`, // invalid row
    ].join("\r\n");
    const res = await w.put(m.url, csv);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { summary: Record<string, number>; links: Record<string, unknown>[] };
    expect(body.summary).toEqual({ rows: 5, links: 2, problems: 3 });
    expect(body.links[0]).toMatchObject({ key: "ITEM0001", filename: "Smith, 2020.pdf", kind: "fulltext", url: expect.stringMatching(/^https:\/\/mcp\.example\/upload\//) });
    expect(body.links.filter((l) => l.error).map((l) => l.error)).toEqual([expect.stringMatching(/No such item/), expect.stringMatching(/limit/), expect.stringMatching(/sha256/)]);
    // One batched parent lookup, not one request per row.
    expect(w.calls.filter((c) => c.url.pathname.endsWith("/items"))).toHaveLength(1);
    // Every problem is in the permanent issue log, attributed to the signed-in user.
    const logged = w.issues();
    expect(logged).toHaveLength(3);
    expect(logged.every((i) => i.category === "upload-link" && i.tool === "upload manifest" && i.requestedBy === "owner")).toBe(true);
    // Single use.
    const again = await w.put(m.url, csv);
    expect(again.status).toBe(404);
  });

  it("issues links that work with the normal upload endpoint and its checks", async () => {
    const w = setup();
    const bytes = enc("just text");
    const m = await createManifestLink(w.env, { origin: "https://x" });
    const res = await w.put(m.url, JSON.stringify({ files: [{ key: "ITEM0001", filename: "notes.txt", size: bytes.length, sha256: sha(bytes), kind: "supplement" }] }));
    const url = ((await res.json()) as { links: { url: string }[] }).links[0]!.url;
    const up = await handleUpload(new Request(url, { method: "PUT", body: bytes }), { zot: w.zot, env: w.env });
    expect(up.status).toBe(422);
    expect(await up.json()).toMatchObject({ status: "refused", reason: expect.stringMatching(/not accepted/) });
  });

  it("refuses unreadable manifests without using up the address, and logs them", async () => {
    const w = setup();
    const m = await createManifestLink(w.env, { origin: "https://x", requestedBy: "owner" });
    for (const [body, reason] of [
      ["", /empty/],
      ["{not json", /could not be parsed/],
      ["key,filename,size\nITEM0001,a.pdf,1", /missing: sha256, kind/],
      [JSON.stringify(Array.from({ length: MANIFEST_MAX_FILES + 1 }, () => ({}))), /limit is 500/],
    ] as const) {
      const res = await w.put(m.url, body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { reason: string }).reason).toMatch(reason);
    }
    expect(w.issues()).toHaveLength(4);
    const ok = await w.put(m.url, `key,filename,size,sha256,kind\nITEM0001,a.pdf,1,${hash},fulltext`);
    expect(ok.status).toBe(200);
  });

  it("refuses unknown or expired manifest addresses and logs them", async () => {
    const w = setup();
    const res = await w.put("https://x/upload-manifest/bogus", "key");
    expect(res.status).toBe(404);
    expect(w.issues()[0]).toMatchObject({ category: "upload-link", tool: "upload manifest" });
  });

  it("parses quoted CSV fields", () => {
    expect(parseCsv('a,"b, c","d ""q"""\n\n1,2,3\n')).toEqual([["a", "b, c", 'd "q"'], ["1", "2", "3"]]);
  });
});
