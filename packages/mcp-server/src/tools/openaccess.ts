/**
 * Find and attach an open-access PDF for an item, trying sources in order:
 *  1. a URL given by the caller;
 *  2. PMC's open-access dataset (pmc-oa-opendata on AWS), by PMCID;
 *  3. Europe PMC (open-access PDF links);
 *  4. Unpaywall (only if UNPAYWALL_EMAIL is set);
 *  5. OpenAlex;
 *  6. Semantic Scholar.
 * Every candidate goes through attach_pdf_from_url's checks (real PDF, safety scan, matches
 * the item, not already attached). Only openly published copies are used; no bot checks are
 * bypassed. Each attempt is reported with its outcome.
 */
import { z } from "zod";
import type { PipelineDeps } from "../pdf/fulltext.js";
import { logIssue } from "../files/setaside.js";
import { itemIds } from "../files/verify.js";
import type { Item } from "../zotero/types.js";
import { AttachRefused, attachPdfFromUrl } from "./attach.js";

export const attachOpenAccessSchema = z.object({
  key: z.string().regex(/^[A-Z0-9]{8}$/).describe("Item to find a PDF for"),
  url: z.string().url().optional().describe("Optional link to try first"),
});

export interface Candidate {
  source: string;
  url: string;
}

export interface OaDeps {
  fetch?: typeof fetch;
  unpaywallEmail?: string;
}

const UA = { "User-Agent": "zotero-cloudflare-mcp (open-access PDF lookup)" };

async function getJson(f: typeof fetch, url: string): Promise<unknown | null> {
  const res = await f(url, { headers: { Accept: "application/json", ...UA }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!res || !res.ok) return null;
  return res.json().catch(() => null);
}

/** PMC open-access dataset: list s3://pmc-oa-opendata/<PMCID>.<version>/ and take the newest PDF. */
export async function pmcDatasetPdf(f: typeof fetch, pmcid: string): Promise<string | null> {
  const base = "https://pmc-oa-opendata.s3.amazonaws.com";
  const res = await f(`${base}/?list-type=2&prefix=${encodeURIComponent(pmcid)}.&max-keys=50`, { headers: UA, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!res || !res.ok) return null;
  const keys = [...(await res.text()).matchAll(/<Key>([^<]+\.pdf)<\/Key>/g)].map((m) => m[1]!);
  const version = (k: string) => Number(k.match(/\.(\d+)\//)?.[1] ?? 0);
  keys.sort((a, b) => version(b) - version(a));
  return keys[0] ? `${base}/${keys[0]}` : null;
}

export async function findCandidates(item: Item, deps: OaDeps, given?: string): Promise<{ candidates: Candidate[]; notes: string[] }> {
  const f = deps.fetch ?? ((i, init) => fetch(i, init));
  const ids = itemIds(item.data);
  const doi = ids.doi[0];
  const out: Candidate[] = [];
  const notes: string[] = [];
  if (given) out.push({ source: "given URL", url: given });

  // Europe PMC also tells us the PMCID when the item lacks one.
  let pmcid = ids.pmcid[0];
  let epmcPdfs: string[] = [];
  const epmcQuery = doi ? `DOI:"${doi}"` : ids.pmid[0] ? `EXT_ID:${ids.pmid[0]} AND SRC:MED` : pmcid ? `PMCID:${pmcid}` : null;
  if (epmcQuery) {
    const r = (await getJson(f, `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(epmcQuery)}&resultType=core&format=json`)) as {
      resultList?: { result?: { pmcid?: string; fullTextUrlList?: { fullTextUrl?: { availability?: string; documentStyle?: string; url?: string }[] } }[] };
    } | null;
    const hit = r?.resultList?.result?.[0];
    pmcid ??= hit?.pmcid;
    epmcPdfs = (hit?.fullTextUrlList?.fullTextUrl ?? [])
      .filter((u) => /open access|free/i.test(u.availability ?? "") && u.documentStyle === "pdf" && u.url)
      .map((u) => u.url!);
    if (!r) notes.push("Europe PMC did not answer");
  }

  if (pmcid) {
    const pmc = await pmcDatasetPdf(f, pmcid);
    if (pmc) out.push({ source: "PMC open-access dataset", url: pmc });
    else notes.push(`${pmcid} has no PDF in PMC's open-access dataset`);
  } else notes.push("no PMCID found, so PMC was skipped");

  for (const u of epmcPdfs) out.push({ source: "Europe PMC", url: u });

  if (doi && deps.unpaywallEmail) {
    const r = (await getJson(f, `https://api.unpaywall.org/v2/${encodeURIComponent(doi)}?email=${encodeURIComponent(deps.unpaywallEmail)}`)) as {
      best_oa_location?: { url_for_pdf?: string | null } | null;
      oa_locations?: { url_for_pdf?: string | null }[];
    } | null;
    const urls = [r?.best_oa_location?.url_for_pdf, ...(r?.oa_locations ?? []).map((l) => l.url_for_pdf)].filter((u): u is string => !!u);
    for (const u of urls) out.push({ source: "Unpaywall", url: u });
    if (!r) notes.push("Unpaywall did not answer");
  } else if (doi) notes.push("Unpaywall skipped (set UNPAYWALL_EMAIL to use it)");

  if (doi) {
    const r = (await getJson(f, `https://api.openalex.org/works/doi:${encodeURIComponent(doi)}`)) as {
      best_oa_location?: { pdf_url?: string | null } | null;
      locations?: { pdf_url?: string | null; version?: string }[];
    } | null;
    const locs = (r?.locations ?? []).filter((l) => l.pdf_url).sort((a, b) => (a.version === "publishedVersion" ? -1 : 0) - (b.version === "publishedVersion" ? -1 : 0));
    for (const u of [r?.best_oa_location?.pdf_url, ...locs.map((l) => l.pdf_url)]) if (u) out.push({ source: "OpenAlex", url: u });

    const s2 = (await getJson(f, `https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(doi)}?fields=openAccessPdf`)) as {
      openAccessPdf?: { url?: string | null } | null;
    } | null;
    if (s2?.openAccessPdf?.url) out.push({ source: "Semantic Scholar", url: s2.openAccessPdf.url });
  } else notes.push("no DOI, so Unpaywall, OpenAlex and Semantic Scholar were skipped");

  // De-duplicate, keeping the first (highest-priority) source for each URL.
  const seen = new Set<string>();
  return { candidates: out.filter((c) => (seen.has(c.url) ? false : (seen.add(c.url), true))), notes };
}

export async function attachOpenAccessPdf(deps: PipelineDeps, args: z.infer<typeof attachOpenAccessSchema>, oa: OaDeps = {}) {
  const { data: item } = await deps.zot.get<Item>(`/items/${args.key}`);
  const { candidates, notes } = await findCandidates(item, oa, args.url);
  const attempts: { source: string; url: string; outcome: string }[] = [];
  for (const c of candidates.slice(0, 10)) {
    try {
      const res = await attachPdfFromUrl(deps, { key: args.key, url: c.url, title: "Full Text PDF" });
      if (res.attached) {
        attempts.push({ ...c, outcome: "attached" });
        return { attached: true, attachmentKey: res.attachmentKey, source: c.source, url: c.url, attempts, notes };
      }
      attempts.push({ ...c, outcome: `already attached (${res.existingAttachment})` });
      return { attached: false, existingAttachment: res.existingAttachment, attempts, notes };
    } catch (err) {
      attempts.push({ ...c, outcome: err instanceof AttachRefused || err instanceof Error ? err.message.replace(/^Refused: /, "") : "failed" });
    }
  }
  const reason = candidates.length ? "No candidate PDF passed the checks" : "No open-access PDF found for this item";
  await logIssue(deps.quarantine, {
    category: "open-access-not-found",
    tool: "attach_open_access_pdf",
    itemKey: args.key,
    reason,
    details: { attempts, notes },
    requestedBy: deps.requestedBy,
  });
  return { attached: false, reason, attempts, notes };
}
