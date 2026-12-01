import { z } from "zod";
import type { ZoteroClient } from "../zotero/client.js";
import { logIssue } from "../files/setaside.js";
import { IdIndex, normalizeDoi } from "../zotero/idindex.js";
import { convert, lookup, LookupError, parseIdentifier, typeInfo, zoteroType, type Identifier, type LookupDeps } from "../zotero/identifiers.js";
import type { Item } from "../zotero/types.js";

const key = z.string().regex(/^[A-Z0-9]{8}$/, "Zotero keys are 8 characters, A-Z and 0-9");

export const importByDoiSchema = z.object({
  identifiers: z
    .array(z.string().min(1))
    .min(1)
    .max(20)
    .describe('DOIs or PubMed IDs, e.g. ["10.1038/nature14539", "doi:10.48550/arXiv.1706.03762", "PMID: 37500311"]'),
  collections: z.array(key).default([]).describe("Collection keys to add the new items to"),
  tags: z.array(z.string()).default([]).describe("Tags to add to the new items"),
});

type Outcome =
  | { identifier: string; status: "created"; key: string; title?: string; itemType: string; notStored?: string[] }
  | { identifier: string; status: "already-in-library"; key: string; title?: string }
  | { identifier: string; status: "duplicate-in-request"; sameAs: string }
  | { identifier: string; status: "not-found" | "invalid" | "failed"; error: string };

function writeToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export interface ImportDeps extends LookupDeps {
  /** KV for the DOI/PMID index (optional; rebuilt per call without it). */
  cache?: KVNamespace;
  /** Bucket for the persistent issue log. */
  issues?: R2Bucket;
  requestedBy?: string;
}

export async function importByDoi(zot: ZoteroClient, args: z.infer<typeof importByDoiSchema>, deps: ImportDeps = {}) {
  const outcomes: Outcome[] = [];
  const pending: { index: number; identifier: string; item: Record<string, unknown>; notStored: string[] }[] = [];
  const index = await IdIndex.load(zot, deps.cache);
  const seen = new Map<string, string>(); // normalized id -> first identifier in this request

  for (const raw of args.identifiers) {
    const id: Identifier | null = parseIdentifier(raw);
    if (!id) {
      outcomes.push({ identifier: raw, status: "invalid", error: "Not a DOI (10.xxxx/...) or PubMed ID (digits)" });
      continue;
    }
    const norm = `${id.kind}:${id.kind === "doi" ? normalizeDoi(id.value) : id.value}`;
    if (seen.has(norm)) {
      outcomes.push({ identifier: raw, status: "duplicate-in-request", sameAs: seen.get(norm)! });
      continue;
    }
    seen.set(norm, raw);
    try {
      const dupe = await index.find(id.kind, id.value);
      if (dupe) {
        outcomes.push({ identifier: raw, status: "already-in-library", key: dupe.key, title: dupe.data.title });
        continue;
      }
      const { csl, source } = await lookup(id, deps);
      if (id.kind === "pmid" && csl.DOI) {
        const doiNorm = `doi:${normalizeDoi(csl.DOI)}`;
        const byDoi = await index.find("doi", csl.DOI);
        if (byDoi) {
          outcomes.push({ identifier: raw, status: "already-in-library", key: byDoi.key, title: byDoi.data.title });
          continue;
        }
        if (seen.has(doiNorm)) {
          outcomes.push({ identifier: raw, status: "duplicate-in-request", sameAs: seen.get(doiNorm)! });
          continue;
        }
        seen.set(doiNorm, raw);
      }
      const info = await typeInfo(zot, zoteroType(csl));
      const { item, notStored } = convert(csl, info, source);
      item.tags = args.tags.map((tag) => ({ tag }));
      item.collections = args.collections;
      outcomes.push({ identifier: raw, status: "failed", error: "not created" }); // replaced below
      pending.push({ index: outcomes.length - 1, identifier: raw, item, notStored });
    } catch (err) {
      const status = err instanceof LookupError && /not found/i.test(err.message) ? "not-found" : "failed";
      outcomes.push({ identifier: raw, status, error: err instanceof Error ? err.message : "unknown error" });
    }
  }

  if (pending.length) {
    const res = await zot.request<{ successful?: Record<string, Item>; failed?: Record<string, { code: number; message: string }> }>(
      "POST",
      "/items",
      { json: pending.map((p) => p.item), headers: { "Zotero-Write-Token": writeToken() } },
    );
    for (const [i, p] of pending.entries()) {
      const ok = res.data.successful?.[String(i)];
      const bad = res.data.failed?.[String(i)];
      if (ok) {
        await index.remember(ok.data);
        outcomes[p.index] = {
          identifier: p.identifier,
          status: "created",
          key: ok.key,
          title: ok.data.title,
          itemType: ok.data.itemType,
          notStored: p.notStored.length ? p.notStored : undefined,
        };
      } else {
        outcomes[p.index] = {
          identifier: p.identifier,
          status: "failed",
          error: bad ? `Zotero rejected the item: ${bad.message}` : "Zotero did not confirm the item",
        };
      }
    }
  }

  for (const o of outcomes) {
    if (o.status === "not-found" || o.status === "invalid" || o.status === "failed") {
      await logIssue(deps.issues, { category: "import-problem", tool: "import_by_doi", identifier: o.identifier, reason: `${o.status}: ${o.error}`, requestedBy: deps.requestedBy });
    }
  }
  const count = (s: Outcome["status"]) => outcomes.filter((o) => o.status === s).length;
  return {
    created: count("created"),
    alreadyInLibrary: count("already-in-library"),
    problems: outcomes.length - count("created") - count("already-in-library") - count("duplicate-in-request"),
    results: outcomes,
  };
}
