/**
 * Does an uploaded file belong to its Zotero item?
 *
 * Full texts (PDF, XML, HTML): identifiers inside the file (JATS article-id, HTML
 * citation tags, DOI in the PDF), else title words plus first author.
 * Supplements, strongest first:
 *  (a) the filename is listed in the article's official JATS record (Europe PMC, by PMCID);
 *  (b) the item's DOI / PMID / PMCID, or most of its title, appears inside the file;
 *  (c) the filename contains the PMCID, PMID or DOI suffix.
 * Anything else fails, with the list of checks that ran.
 */
import { matchReference, titleWords, normalize } from "../pdf/match.js";
import { identifiersOf, normalizeDoi } from "../zotero/idindex.js";
import { decodeEntities } from "../zotero/identifiers.js";
import type { ItemData } from "../zotero/types.js";
import type { Inspected } from "./inspect.js";

export type UploadKind = "fulltext" | "supplement";

export interface Verification {
  ok: boolean;
  method?: string;
  checks: string[];
}

export interface ItemIds {
  doi: string[];
  pmid: string[];
  pmcid: string[];
}

export function itemIds(d: ItemData): ItemIds {
  const base = identifiersOf(d);
  const pmcid = new Set<string>();
  const add = (v: unknown) => {
    const m = String(v ?? "").match(/PMC\s*(\d+)/i);
    if (m) pmcid.add(`PMC${m[1]}`);
  };
  add(d.PMCID);
  for (const line of String(d.extra ?? "").split("\n")) if (/^\s*PMCID\s*:/i.test(line)) add(line);
  return { doi: base.doi, pmid: base.pmid, pmcid: [...pmcid] };
}

const compact = (s: string) => s.toLowerCase().replace(/\s+/g, "");
const alnum = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Does text mention any of the item's identifiers? */
function idsInText(text: string, ids: ItemIds): string | null {
  const c = compact(decodeEntities(text));
  for (const d of ids.doi) if (c.includes(d)) return `DOI ${d}`;
  for (const p of ids.pmcid) if (new RegExp(`\\bPMC\\s*${p.slice(3)}\\b`, "i").test(text)) return p;
  for (const p of ids.pmid) if (p.length >= 6 && new RegExp(`PMID[^0-9]{0,6}${p}\\b`, "i").test(text)) return `PMID ${p}`;
  return null;
}

function titleInText(text: string, item: ItemData): boolean {
  const words = titleWords(item.title ?? "");
  if (words.length < 4) return false;
  const have = new Set(normalize(text.slice(0, 50_000)).split(" "));
  return words.filter((w) => have.has(w)).length / words.length >= 0.9;
}

// ---------- full texts ----------

function jatsIds(xml: string): { doi: string[]; pmid: string[]; pmcid: string[] } {
  const out = { doi: [] as string[], pmid: [] as string[], pmcid: [] as string[] };
  // Only the article's own front matter, not cited references.
  const front = xml.match(/<front[\s>][\s\S]*?<\/front>/i)?.[0] ?? xml.split(/<ref-list[\s>]/i)[0]!;
  for (const m of front.matchAll(/<article-id[^>]*pub-id-type\s*=\s*["']([a-z-]+)["'][^>]*>([^<]+)<\/article-id>/gi)) {
    const type = m[1]!.toLowerCase();
    const v = decodeEntities(m[2]!.trim());
    if (type === "doi") out.doi.push(normalizeDoi(v));
    else if (type === "pmid") out.pmid.push(v);
    else if (type === "pmc" || type === "pmcid" || type === "pmcaid") out.pmcid.push(v.toUpperCase().startsWith("PMC") ? v.toUpperCase() : `PMC${v}`);
  }
  return out;
}

function htmlIds(html: string): { doi: string[]; pmid: string[] } {
  const metas = [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => m[0]);
  const get = (names: string[]) =>
    metas
      .filter((m) => names.some((n) => new RegExp(`name\\s*=\\s*["']${n}["']`, "i").test(m)))
      .map((m) => decodeEntities(m.match(/content\s*=\s*["']([^"']+)["']/i)?.[1] ?? "").trim())
      .filter(Boolean);
  return {
    doi: get(["citation_doi", "dc.identifier", "prism.doi"]).map((v) => normalizeDoi(v.replace(/^doi:\s*/i, ""))),
    pmid: get(["citation_pmid"]),
  };
}

/** Addresses a page states for itself: <link rel="canonical">, og:url, citation URL tags. */
export function pageAddresses(html: string): string[] {
  const out: string[] = [];
  for (const tag of html.match(/<(link|meta)\b[^>]*>/gi) ?? []) {
    const isCanonical = /<link\b/i.test(tag) && /rel\s*=\s*["']?canonical["'\s>]/i.test(tag);
    const isMeta = /<meta\b/i.test(tag) && /(property|name)\s*=\s*["'](og:url|citation_public_url|citation_abstract_html_url|citation_fulltext_html_url|dc\.identifier)["']/i.test(tag);
    if (!isCanonical && !isMeta) continue;
    const v = tag.match(isCanonical ? /href\s*=\s*["']([^"']+)["']/i : /content\s*=\s*["']([^"']+)["']/i)?.[1];
    if (v && /^https?:\/\//i.test(decodeEntities(v))) out.push(decodeEntities(v));
  }
  return out;
}

/** Compare URLs ignoring scheme, "www.", case of the host, trailing slash, query and fragment. */
export function normalizeUrl(u: string): string {
  try {
    const url = new URL(u.trim());
    return `${url.hostname.toLowerCase().replace(/^www\./, "")}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return "";
  }
}

function overlap(a: string[], b: string[]) {
  return a.find((x) => b.includes(x));
}

export function verifyFulltext(file: Inspected, item: ItemData, ids: ItemIds, originalHtml?: string): Verification {
  const checks: string[] = [];
  if (file.kind === "xml") {
    const raw = new TextDecoder().decode(file.bytes);
    const found = jatsIds(raw);
    const hit = overlap(found.doi, ids.doi) ?? overlap(found.pmid, ids.pmid) ?? overlap(found.pmcid, ids.pmcid);
    if (hit) return { ok: true, method: `JATS article-id ${hit}`, checks };
    checks.push(
      found.doi.length || found.pmid.length || found.pmcid.length
        ? `the XML identifies a different article (${[...found.doi, ...found.pmid, ...found.pmcid].join(", ")})`
        : "the XML has no DOI/PMID/PMCID article-id",
    );
  } else if (file.kind === "html") {
    const html = originalHtml ?? new TextDecoder().decode(file.bytes);
    const found = htmlIds(html);
    const hit = overlap(found.doi, ids.doi) ?? overlap(found.pmid, ids.pmid);
    if (hit) return { ok: true, method: `HTML citation tag ${hit}`, checks };
    checks.push(found.doi.length ? `the page's citation tags name a different article (${found.doi.join(", ")})` : "the page has no citation_doi/citation_pmid tags");
    // Web pages without identifiers (e.g. government guidance): the page's own stated address
    // (canonical link, og:url, citation URL tags) must equal the item's URL field.
    const itemUrl = normalizeUrl(String(item.url ?? ""));
    const pageUrls = pageAddresses(html);
    if (itemUrl && pageUrls.some((u) => normalizeUrl(u) === itemUrl)) return { ok: true, method: "the page's canonical address equals the item's URL", checks };
    checks.push(
      !itemUrl ? "the item has no URL to compare with the page's address" : pageUrls.length ? "the page's stated address differs from the item's URL" : "the page does not state its own address (canonical/og:url)",
    );
  } else if (file.kind !== "pdf") {
    return { ok: false, checks: [`full texts must be PDF, XML or HTML, not ${file.kind.toUpperCase()}`] };
  }
  const m = matchReference(file.text.slice(0, 20_000), item);
  if (m.ok) return { ok: true, method: m.matchedBy === "doi" ? "DOI in the text" : "title words and first author", checks };
  checks.push(m.reason ?? "title and author not found");
  return { ok: false, checks };
}

// ---------- supplements ----------

export interface SupplementDeps {
  fetch?: typeof fetch;
  cache?: KVNamespace;
}

const basename = (s: string) => decodeURIComponent(s.split(/[\\/]/).pop() ?? s).toLowerCase();

/** Supplement filenames listed in the article's JATS (<supplementary-material>/<media xlink:href>). */
export function jatsSupplementNames(xml: string): string[] {
  const names = new Set<string>();
  for (const block of xml.match(/<supplementary-material\b[\s\S]*?(<\/supplementary-material>|\/>)/gi) ?? []) {
    for (const m of block.matchAll(/xlink:href\s*=\s*["']([^"']+)["']/gi)) names.add(basename(m[1]!));
  }
  return [...names];
}

async function officialSupplementNames(pmcid: string, deps: SupplementDeps): Promise<string[] | null> {
  const key = `jats-supp:v1:${pmcid}`;
  const cached = await deps.cache?.get<string[]>(key, "json").catch(() => null);
  if (cached) return cached;
  const f = deps.fetch ?? ((i, init) => fetch(i, init));
  const res = await f(`https://www.ebi.ac.uk/europepmc/webservices/rest/${pmcid}/fullTextXML`, {
    headers: { "User-Agent": "zotero-cloudflare-mcp (supplement check)" },
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!res || !res.ok) return null;
  const names = jatsSupplementNames(await res.text());
  await deps.cache?.put(key, JSON.stringify(names), { expirationTtl: 60 * 60 * 24 * 30 }).catch(() => {});
  return names;
}

export async function verifySupplement(file: Inspected, filename: string, item: ItemData, ids: ItemIds, deps: SupplementDeps = {}): Promise<Verification> {
  const checks: string[] = [];
  const name = basename(filename);

  // (a) listed in the official JATS record
  if (ids.pmcid.length) {
    for (const pmcid of ids.pmcid) {
      const names = await officialSupplementNames(pmcid, deps);
      if (names === null) {
        checks.push(`could not read the official article record for ${pmcid} from Europe PMC`);
        continue;
      }
      const norm = (s: string) => alnum(s.replace(/\.[a-z0-9]+$/, ""));
      if (names.includes(name) || names.some((n) => norm(n) === norm(name))) {
        return { ok: true, method: `listed as a supplement in ${pmcid}'s official record`, checks };
      }
      checks.push(names.length ? `${pmcid}'s official record lists ${names.length} supplement(s), not this filename` : `${pmcid}'s official record lists no supplements`);
    }
  } else {
    checks.push("the item has no PMCID, so the official supplement list could not be checked");
  }

  // (b) identifiers or title inside the file
  const inside = idsInText(file.text, ids);
  if (inside) return { ok: true, method: `${inside} appears inside the file`, checks };
  if (titleInText(file.text, item)) return { ok: true, method: "the item's title appears inside the file", checks };
  checks.push(file.text ? "neither the item's identifiers nor its title appear inside the file" : "no readable text inside the file to check");

  // (c) identifiers in the filename
  const fn = alnum(name);
  for (const p of ids.pmcid) if (fn.includes(p.toLowerCase()) || new RegExp(`(^|[^0-9])${p.slice(3)}([^0-9]|$)`).test(name)) return { ok: true, method: `filename contains ${p}`, checks };
  for (const p of ids.pmid) if (p.length >= 6 && new RegExp(`(^|[^0-9])${p}([^0-9]|$)`).test(name)) return { ok: true, method: `filename contains PMID ${p}`, checks };
  for (const d of ids.doi) {
    const suffix = alnum(d.split("/").slice(1).join("/"));
    if (suffix.length >= 6 && fn.includes(suffix)) return { ok: true, method: `filename contains the DOI suffix`, checks };
  }
  checks.push("the filename does not contain the item's PMCID, PMID or DOI suffix");
  return { ok: false, checks };
}
