import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { importByDoi, importByDoiSchema } from "../src/tools/import.js";
import { parseIdentifier, stripMarkup, toZoteroItem, zoteroType, type Csl, type TypeInfo } from "../src/zotero/identifiers.js";
import { fakeZotero, item, type Call } from "./helpers.js";

const fixture = <T>(name: string): T => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url).href), "utf8"));

function info(type: string): TypeInfo {
  return {
    fields: new Set(Object.keys(fixture<Record<string, unknown>>(`tpl-${type}.json`))),
    creatorTypes: new Set(fixture<{ creatorType: string }[]>(`ctypes-${type}.json`).map((c) => c.creatorType)),
  };
}

const traylor = fixture<Csl>("csl-traylor.json");
const arxiv = fixture<Csl>("csl-arxiv.json");
const pubmed = fixture<Csl>("csl-pubmed.json");

describe("parseIdentifier", () => {
  it.each([
    ["10.1016/j.amjsurg.2023.07.016", { kind: "doi", value: "10.1016/j.amjsurg.2023.07.016" }],
    ["doi:10.48550/arXiv.1706.03762", { kind: "doi", value: "10.48550/arXiv.1706.03762" }],
    ["https://doi.org/10.1000/xyz123.", { kind: "doi", value: "10.1000/xyz123" }],
    ["https://doi.org/10.1002%2F(SICI)1097", { kind: "doi", value: "10.1002/(SICI)1097" }],
    ["PMID: 37500311", { kind: "pmid", value: "37500311" }],
    ["37500311", { kind: "pmid", value: "37500311" }],
  ])("parses %s", (raw, expected) => {
    expect(parseIdentifier(raw)).toEqual(expected);
  });
  it("rejects other text", () => {
    expect(parseIdentifier("not an id")).toBeNull();
    expect(parseIdentifier("ISBN 978-0")).toBeNull();
  });
});

describe("CSL -> Zotero (real records, real Zotero templates)", () => {
  it("maps a Crossref journal article", () => {
    expect(zoteroType(traylor)).toBe("journalArticle");
    const z = toZoteroItem(traylor, info("journalArticle"), "DOI.org (Crossref)");
    expect(z).toMatchObject({
      itemType: "journalArticle",
      title: "Efficacy of incisional negative pressure therapy in preventing post-sternotomy wound complications",
      publicationTitle: "The American Journal of Surgery",
      volume: "226",
      issue: "6",
      pages: "762-767",
      date: "2023-12",
      DOI: "10.1016/j.amjsurg.2023.07.016",
      ISSN: "0002-9610",
      language: "en",
      libraryCatalog: "DOI.org (Crossref)",
    });
    expect(z.creators).toHaveLength(7);
    expect((z.creators as unknown[])[0]).toEqual({ creatorType: "author", firstName: "L.B.", lastName: "Traylor" });
    // Only fields Zotero accepts for the type
    for (const k of Object.keys(z)) if (!["itemType", "creators"].includes(k)) expect(info("journalArticle").fields.has(k)).toBe(true);
  });

  it("maps an arXiv DataCite record to a preprint", () => {
    expect(zoteroType(arxiv)).toBe("preprint");
    const z = toZoteroItem(arxiv, info("preprint"), "DOI.org (DataCite)");
    expect(z).toMatchObject({ itemType: "preprint", title: "Attention Is All You Need", repository: "arXiv", date: "2017" });
    expect(z.DOI).toMatch(/1706\.03762/i);
    expect(String(z.abstractNote)).toMatch(/^The dominant sequence transduction/);
    expect(z).not.toHaveProperty("publicationTitle"); // not a preprint field
  });

  it("maps a PubMed record and keeps the PMID", () => {
    const z = toZoteroItem(pubmed, info("journalArticle"), "PubMed");
    expect(z).toMatchObject({ itemType: "journalArticle", PMID: "37500311", DOI: "10.1016/j.ejso.2023.106988", journalAbbreviation: "Eur J Surg Oncol" });
  });

  it("puts identifiers without their own field into extra", () => {
    const z = toZoteroItem({ ...traylor, PMID: "123" }, { fields: new Set(["title", "DOI"]), creatorTypes: new Set(["author"]) }, "x");
    expect(z.extra).toBe("PMID: 123");
  });

  it("strips JATS markup from abstracts", () => {
    expect(stripMarkup("<jats:title>Abstract</jats:title><jats:p>A &amp; B <jats:italic>in vivo</jats:italic></jats:p>")).toBe("A & B in vivo");
  });
});

describe("import_by_doi", () => {
  function setup(existing: unknown[] = [], lookupStatus = 200) {
    const posted: Record<string, unknown>[] = [];
    const { zot, calls } = fakeZotero({
      "GET /items": existing,
      "GET /items/new": fixture("tpl-journalArticle.json"),
      "GET /itemTypeCreatorTypes": fixture("ctypes-journalArticle.json"),
      "POST /items": (c: Call) => {
        const items = JSON.parse(c.body!) as Record<string, unknown>[];
        posted.push(...items);
        return Response.json({
          successful: Object.fromEntries(items.map((it, i) => [String(i), item(`NEW0000${i}`, { title: it.title as string })])),
        });
      },
    });
    const lookups: string[] = [];
    const fetchImpl = (async (url: string) => {
      lookups.push(String(url));
      if (lookupStatus !== 200) return new Response("", { status: lookupStatus });
      return Response.json(String(url).includes("ncbi") ? pubmed : traylor);
    }) as unknown as typeof fetch;
    return { zot, calls, posted, lookups, fetchImpl };
  }

  it("creates items with tags and collections in one write", async () => {
    const { zot, posted, lookups, fetchImpl } = setup();
    const res = await importByDoi(
      zot,
      importByDoiSchema.parse({ identifiers: ["10.1016/j.amjsurg.2023.07.016", "PMID: 37500311"], tags: ["imported"], collections: ["COLL0001"] }),
      { fetch: fetchImpl },
    );
    expect(res).toMatchObject({ created: 2, alreadyInLibrary: 0, problems: 0 });
    expect(lookups[0]).toBe("https://doi.org/10.1016/j.amjsurg.2023.07.016");
    expect(lookups[1]).toContain("api.ncbi.nlm.nih.gov");
    expect(posted[0]).toMatchObject({ itemType: "journalArticle", tags: [{ tag: "imported" }], collections: ["COLL0001"] });
  });

  it("returns the existing item instead of a duplicate", async () => {
    const existing = item("OLD00001", { title: "Efficacy…", DOI: "10.1016/J.AMJSURG.2023.07.016" });
    const { zot, posted, lookups, fetchImpl } = setup([existing]);
    const res = await importByDoi(zot, importByDoiSchema.parse({ identifiers: ["10.1016/j.amjsurg.2023.07.016"] }), { fetch: fetchImpl });
    expect(res.results[0]).toMatchObject({ status: "already-in-library", key: "OLD00001" });
    expect(lookups).toEqual([]);
    expect(posted).toEqual([]);
  });

  it("reports invalid and unknown identifiers without stopping the rest", async () => {
    const { zot, fetchImpl } = setup([], 404);
    const res = await importByDoi(zot, importByDoiSchema.parse({ identifiers: ["hello", "10.9999/does-not-exist"] }), { fetch: fetchImpl });
    expect(res.results.map((r) => r.status)).toEqual(["invalid", "not-found"]);
    expect(res.problems).toBe(2);
  });

  it("surfaces Zotero's per-item rejection", async () => {
    const { zot: base } = setup();
    const { zot } = fakeZotero({
      "GET /items": [],
      "GET /items/new": fixture("tpl-journalArticle.json"),
      "GET /itemTypeCreatorTypes": fixture("ctypes-journalArticle.json"),
      "POST /items": { failed: { "0": { code: 400, message: "Invalid field" } } },
    });
    void base;
    const res = await importByDoi(zot, importByDoiSchema.parse({ identifiers: ["10.1016/j.amjsurg.2023.07.016"] }), {
      fetch: (async () => Response.json(traylor)) as unknown as typeof fetch,
    });
    expect(res.results[0]).toMatchObject({ status: "failed", error: "Zotero rejected the item: Invalid field" });
  });
});
