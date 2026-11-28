import { z } from "zod";
import type { ZoteroClient } from "../zotero/client.js";
import { lookup, LookupError, parseIdentifier, toZoteroItem, typeInfo, zoteroType, type Identifier, type LookupDeps } from "../zotero/identifiers.js";
import type { Item } from "../zotero/types.js";

const key = z.string().regex(/^[A-Z0-9]{8}$/, "Zotero keys are 8 characters, A-Z and 0-9");

export const importByDoiSchema = z.object({
  identifiers: z
    .array(z.string().min(1))
    .min(1)
    .max(20)
    .describe('DOIs or PubMed IDs, e.g. ["10.1016/j.amjsurg.2023.07.016", "doi:10.48550/arXiv.1706.03762", "PMID: 37500311"]'),
  collections: z.array(key).default([]).describe("Collection keys to add the new items to"),
  tags: z.array(z.string()).default([]).describe("Tags to add to the new items"),
});

type Outcome =
  | { identifier: string; status: "created"; key: string; title?: string; itemType: string }
  | { identifier: string; status: "already-in-library"; key: string; title?: string }
  | { identifier: string; status: "not-found" | "invalid" | "failed"; error: string };

/** Find an existing item with this DOI or PMID (field or "extra" line). */
async function findExisting(zot: ZoteroClient, field: "DOI" | "PMID", value: string): Promise<Item | undefined> {
  const res = await zot.get<Item[]>("/items", { q: value, qmode: "everything", itemType: "-attachment", limit: 25 });
  const want = value.toLowerCase();
  return res.data.find((i) => {
    const direct = String(i.data[field] ?? "").toLowerCase() === want;
    const extra = String(i.data.extra ?? "")
      .toLowerCase()
      .split("\n")
      .some((l) => l.trim() === `${field.toLowerCase()}: ${want}`);
    return direct || extra;
  });
}

function writeToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export async function importByDoi(zot: ZoteroClient, args: z.infer<typeof importByDoiSchema>, deps: LookupDeps = {}) {
  const outcomes: Outcome[] = [];
  const pending: { index: number; identifier: string; item: Record<string, unknown> }[] = [];

  for (const raw of args.identifiers) {
    const id: Identifier | null = parseIdentifier(raw);
    if (!id) {
      outcomes.push({ identifier: raw, status: "invalid", error: "Not a DOI (10.xxxx/...) or PubMed ID (digits)" });
      continue;
    }
    try {
      const dupe = await findExisting(zot, id.kind === "doi" ? "DOI" : "PMID", id.value);
      if (dupe) {
        outcomes.push({ identifier: raw, status: "already-in-library", key: dupe.key, title: dupe.data.title });
        continue;
      }
      const { csl, source } = await lookup(id, deps);
      if (id.kind === "pmid" && csl.DOI) {
        const byDoi = await findExisting(zot, "DOI", csl.DOI);
        if (byDoi) {
          outcomes.push({ identifier: raw, status: "already-in-library", key: byDoi.key, title: byDoi.data.title });
          continue;
        }
      }
      const info = await typeInfo(zot, zoteroType(csl));
      const item = toZoteroItem(csl, info, source);
      item.tags = args.tags.map((tag) => ({ tag }));
      item.collections = args.collections;
      outcomes.push({ identifier: raw, status: "failed", error: "not created" }); // replaced below
      pending.push({ index: outcomes.length - 1, identifier: raw, item });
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
    pending.forEach((p, i) => {
      const ok = res.data.successful?.[String(i)];
      const bad = res.data.failed?.[String(i)];
      outcomes[p.index] = ok
        ? { identifier: p.identifier, status: "created", key: ok.key, title: ok.data.title, itemType: ok.data.itemType }
        : { identifier: p.identifier, status: "failed", error: bad ? `Zotero rejected the item: ${bad.message}` : "Zotero did not confirm the item" };
    });
  }

  const count = (s: Outcome["status"]) => outcomes.filter((o) => o.status === s).length;
  return {
    created: count("created"),
    alreadyInLibrary: count("already-in-library"),
    problems: outcomes.length - count("created") - count("already-in-library"),
    results: outcomes,
  };
}
