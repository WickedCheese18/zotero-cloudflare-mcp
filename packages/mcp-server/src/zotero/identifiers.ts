/**
 * Look up DOIs and PubMed IDs and turn the records into Zotero items.
 *
 * - DOI: doi.org content negotiation (CSL JSON from Crossref, DataCite, ...).
 * - PMID: NCBI Literature Citation Exporter (CSL JSON).
 *
 * Zotero rejects fields that don't belong to an item type, so each item is filled
 * only with fields present in Zotero's own template for that type (fetched from the
 * API). Identifiers that have no field of their own go into "extra", as Zotero does.
 */
import type { ZoteroClient } from "./client.js";

export type Identifier = { kind: "doi"; value: string } | { kind: "pmid"; value: string };

/** Accepts "10.1000/x", "doi:10.1000/x", "https://doi.org/10.1000/x", "PMID: 123", "123". */
export function parseIdentifier(raw: string): Identifier | null {
  let s = raw.trim();
  try {
    s = decodeURIComponent(s); // links sometimes encode the DOI's slash as %2F
  } catch {
    /* keep as typed */
  }
  const doi = s.match(/(?:^|doi\.org\/|doi:\s*)(10\.\d{4,9}\/\S+)$/i);
  if (doi) return { kind: "doi", value: doi[1]!.replace(/[.,;]+$/, "") };
  const pmid = s.match(/^(?:pmid:?\s*)?(\d{1,9})$/i);
  if (pmid) return { kind: "pmid", value: pmid[1]! };
  return null;
}

export interface Csl {
  type?: string;
  title?: string | string[];
  subtitle?: string[];
  author?: CslName[];
  editor?: CslName[];
  translator?: CslName[];
  issued?: { "date-parts"?: (number | string)[][]; raw?: string };
  "container-title"?: string | string[];
  "container-title-short"?: string | string[];
  "collection-title"?: string | string[];
  "event-title"?: string;
  event?: string | { name?: string };
  volume?: string | number;
  issue?: string | number;
  page?: string;
  ISSN?: string | string[];
  ISBN?: string | string[];
  DOI?: string;
  PMID?: string;
  PMCID?: string;
  URL?: string;
  resource?: { primary?: { URL?: string } };
  publisher?: string;
  "publisher-place"?: string;
  language?: string;
  abstract?: string;
  edition?: string | number;
  number?: string | number;
}

interface CslName {
  family?: string;
  given?: string;
  literal?: string;
  name?: string;
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** Strip JATS/HTML markup (Crossref abstracts and some titles carry it). */
export function stripMarkup(s: string): string {
  return s
    .replace(/<jats:title>[^<]*<\/jats:title>/gi, "")
    .replace(/<\/(jats:)?p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** CSL and Crossref type names -> Zotero item types. */
const TYPE_MAP: Record<string, string> = {
  "journal-article": "journalArticle",
  "article-journal": "journalArticle",
  "proceedings-article": "conferencePaper",
  "paper-conference": "conferencePaper",
  book: "book",
  monograph: "book",
  "edited-book": "book",
  "reference-book": "book",
  "book-chapter": "bookSection",
  chapter: "bookSection",
  "book-section": "bookSection",
  "book-part": "bookSection",
  "reference-entry": "bookSection",
  "posted-content": "preprint",
  article: "preprint", // DataCite (arXiv, Zenodo preprints)
  report: "report",
  "report-component": "report",
  dissertation: "thesis",
  thesis: "thesis",
  dataset: "dataset",
  standard: "standard",
  "article-magazine": "magazineArticle",
  "article-newspaper": "newspaperArticle",
  webpage: "webpage",
};

export function zoteroType(csl: Csl): string {
  return TYPE_MAP[(csl.type ?? "").toLowerCase()] ?? "document";
}

function cslDate(csl: Csl): string | undefined {
  const parts = csl.issued?.["date-parts"]?.[0];
  if (parts?.length && parts[0] !== undefined && parts[0] !== null && `${parts[0]}` !== "") {
    return parts
      .filter((p) => p !== null && p !== undefined && `${p}` !== "")
      .map((p, i) => (i === 0 ? String(p) : String(p).padStart(2, "0")))
      .join("-");
  }
  return csl.issued?.raw;
}

function toCreator(n: CslName, creatorType: string) {
  if (n.family) return { creatorType, firstName: n.given ?? "", lastName: n.family };
  const name = n.literal ?? n.name ?? n.given;
  return name ? { creatorType, name } : null;
}

/** Candidate values by Zotero field name; filtered by the item type's template later. */
export function candidateFields(csl: Csl, itemType: string): Record<string, string> {
  const title = [stripMarkup(first(csl.title) ?? ""), ...(csl.subtitle ?? []).map(stripMarkup)].filter(Boolean).join(": ");
  const container = first(csl["container-title"]);
  const event = typeof csl.event === "string" ? csl.event : csl.event?.name;
  const f: Record<string, string | undefined> = {
    title,
    abstractNote: csl.abstract ? stripMarkup(csl.abstract) : undefined,
    date: cslDate(csl),
    url: csl.resource?.primary?.URL ?? csl.URL,
    language: csl.language,
    DOI: csl.DOI,
    PMID: csl.PMID,
    PMCID: csl.PMCID,
    ISSN: Array.isArray(csl.ISSN) ? csl.ISSN.join(", ") : csl.ISSN,
    ISBN: Array.isArray(csl.ISBN) ? csl.ISBN.join(", ") : csl.ISBN,
    volume: csl.volume !== undefined ? String(csl.volume) : undefined,
    issue: csl.issue !== undefined ? String(csl.issue) : undefined,
    pages: csl.page,
    publisher: csl.publisher,
    place: csl["publisher-place"],
    edition: csl.edition !== undefined ? String(csl.edition) : undefined,
    series: first(csl["collection-title"]),
    journalAbbreviation: first(csl["container-title-short"]),
    conferenceName: csl["event-title"] ?? event,
    publicationTitle: container,
    bookTitle: container,
    proceedingsTitle: container,
    websiteTitle: container,
    // Type-specific names for the "publisher" role
    repository: itemType === "preprint" || itemType === "dataset" ? csl.publisher : undefined,
    university: itemType === "thesis" ? csl.publisher : undefined,
    institution: itemType === "report" ? csl.publisher : undefined,
    reportNumber: itemType === "report" && csl.number !== undefined ? String(csl.number) : undefined,
  };
  return Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined && v !== "")) as Record<string, string>;
}

export interface TypeInfo {
  fields: Set<string>;
  creatorTypes: Set<string>;
}

/** Fill a Zotero item using only fields valid for its type; leftovers go to "extra". */
export function toZoteroItem(csl: Csl, info: TypeInfo, source: string): Record<string, unknown> {
  const itemType = zoteroType(csl);
  const fields = candidateFields(csl, itemType);
  const item: Record<string, unknown> = { itemType };
  const extra: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (info.fields.has(k)) item[k] = v;
    else if (k === "DOI" || k === "PMID" || k === "PMCID") extra.push(`${k}: ${v}`);
  }
  if (extra.length) item.extra = extra.join("\n");
  if (info.fields.has("libraryCatalog")) item.libraryCatalog = source;
  if (info.fields.has("accessDate")) item.accessDate = new Date().toISOString().slice(0, 19).replace("T", " ");
  const creators = [
    ...(csl.author ?? []).map((n) => toCreator(n, "author")),
    ...(csl.editor ?? []).map((n) => toCreator(n, info.creatorTypes.has("editor") ? "editor" : "contributor")),
    ...(csl.translator ?? []).map((n) => toCreator(n, info.creatorTypes.has("translator") ? "translator" : "contributor")),
  ].filter((c): c is NonNullable<typeof c> => !!c && info.creatorTypes.has(c.creatorType));
  item.creators = creators;
  return item;
}

// ---------- network ----------

export class LookupError extends Error {}

export interface LookupDeps {
  fetch?: typeof fetch;
}

export async function lookup(id: Identifier, deps: LookupDeps = {}): Promise<{ csl: Csl; source: string }> {
  const f = deps.fetch ?? ((i, init) => fetch(i, init));
  if (id.kind === "doi") {
    const res = await f(`https://doi.org/${encodeURIComponent(id.value).replace(/%2F/g, "/")}`, {
      headers: { Accept: "application/vnd.citationstyles.csl+json", "User-Agent": "zotero-cloudflare-mcp (import_by_doi)" },
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (!res) throw new LookupError("doi.org did not answer in time");
    if (res.status === 404) throw new LookupError("DOI not found");
    if (!res.ok) throw new LookupError(`doi.org answered HTTP ${res.status}`);
    const csl = (await res.json().catch(() => null)) as Csl | null;
    if (!csl || typeof csl !== "object") throw new LookupError("doi.org returned no citation data for this DOI");
    const agency = /datacite/i.test(res.url) || (csl.type ?? "") === "article" ? "DataCite" : "Crossref";
    return { csl, source: `DOI.org (${agency})` };
  }
  const res = await f(`https://api.ncbi.nlm.nih.gov/lit/ctxp/v1/pubmed/?format=csl&id=${id.value}`, {
    headers: { "User-Agent": "zotero-cloudflare-mcp (import_by_doi)" },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!res) throw new LookupError("PubMed did not answer in time");
  if (!res.ok) throw new LookupError(res.status === 404 ? "PMID not found" : `PubMed answered HTTP ${res.status}`);
  const csl = (await res.json().catch(() => null)) as (Csl & { status?: string }) | null;
  if (!csl || csl.status === "error" || !csl.title) throw new LookupError("PMID not found");
  csl.PMID ??= id.value;
  return { csl, source: "PubMed" };
}

const typeCache = new Map<string, TypeInfo>();

export async function typeInfo(zot: ZoteroClient, itemType: string): Promise<TypeInfo> {
  const cached = typeCache.get(itemType);
  if (cached) return cached;
  const [tpl, ctypes] = await Promise.all([
    zot.get<Record<string, unknown>>("/items/new", { itemType }),
    zot.get<{ creatorType: string }[]>("/itemTypeCreatorTypes", { itemType }),
  ]);
  const info = { fields: new Set(Object.keys(tpl.data)), creatorTypes: new Set(ctypes.data.map((c) => c.creatorType)) };
  typeCache.set(itemType, info);
  return info;
}
