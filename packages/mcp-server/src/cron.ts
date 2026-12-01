/**
 * Hourly job: find PDF attachments without full text and index them, so PDFs added
 * from any device become searchable (qmode=everything) without being asked.
 */
import { flag, type Env } from "./env.js";
import { describeError, getFullText, setStatus, statusKey, type IndexStatus, type PipelineDeps } from "./pdf/fulltext.js";
import { makeClient, pipelineDeps } from "./server.js";
import { logIssue } from "./files/setaside.js";
import { isPdfAttachment, isStoredFile } from "./zotero/format.js";
import type { Item, ItemData } from "./zotero/types.js";

/** Default PDFs processed per run; keeps each run well inside CPU and subrequest limits. */
export const DEFAULT_PER_RUN = 5;

export function perRun(env: Pick<Env, "INDEX_PER_RUN">): number {
  const n = Number(env.INDEX_PER_RUN ?? DEFAULT_PER_RUN);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 20) : DEFAULT_PER_RUN;
}

/** Attachments scanned per run, newest first (20 API pages). Older ones are reached via get_item_fulltext. */
export const MAX_SCAN = 2000;
const MAX_ATTEMPTS = 3;

export interface IndexReport {
  scanned: number;
  candidates: number;
  results: { key: string; state: string }[];
  skippedReason?: string;
}

async function shouldSkip(cache: KVNamespace, key: string): Promise<boolean> {
  const s = await cache.get<IndexStatus>(statusKey(key), "json");
  if (!s) return false;
  if (s.state === "error" || s.state === "stopped") return s.attempts >= MAX_ATTEMPTS;
  return true; // indexed, cached-only, no-text-layer, too-large, unavailable
}

export async function findCandidates(deps: PipelineDeps & { cache: KVNamespace }, limit: number) {
  const { data: indexed } = await deps.zot.get<Record<string, number>>("/fulltext", { since: 0 });
  const has = new Set(Object.keys(indexed ?? {}));
  const out: ItemData[] = [];
  let scanned = 0;
  for (let start = 0; start < MAX_SCAN && out.length < limit; start += 100) {
    const res = await deps.zot.get<Item[]>("/items", {
      itemType: "attachment",
      sort: "dateAdded",
      direction: "desc",
      limit: 100,
      start,
    });
    for (const { data } of res.data) {
      scanned++;
      if (!isPdfAttachment(data) || !isStoredFile(data) || has.has(data.key)) continue;
      if (await shouldSkip(deps.cache, data.key)) continue;
      out.push(data);
      if (out.length >= limit) break;
    }
    if (res.data.length < 100) break;
  }
  return { candidates: out, scanned };
}

export async function runIndexing(env: Env, deps?: PipelineDeps): Promise<IndexReport> {
  if (env.ENABLE_CRON_INDEXING !== undefined && !flag(env.ENABLE_CRON_INDEXING)) {
    return { scanned: 0, candidates: 0, results: [], skippedReason: "ENABLE_CRON_INDEXING is not true" };
  }
  const d = deps ?? pipelineDeps(env, makeClient(env));
  if (!d.cache) {
    // Without KV we cannot remember failures and would retry the same PDFs every hour.
    return { scanned: 0, candidates: 0, results: [], skippedReason: "CACHE KV binding is required for background indexing" };
  }
  const withCache = { ...d, cache: d.cache };
  const { candidates, scanned } = await findCandidates(withCache, perRun(env));
  const results: IndexReport["results"] = [];
  for (const att of candidates) {
    try {
      const ft = await getFullText(withCache, att);
      results.push({ key: att.key, state: ft.writeBack ?? ft.source });
    } catch (err) {
      const status = describeError(err);
      if (status.state === "error" || status.state === "stopped") {
        const prev = await withCache.cache.get<IndexStatus>(statusKey(att.key), "json");
        status.attempts = (prev && (prev.state === "error" || prev.state === "stopped") ? prev.attempts : 0) + 1;
      }
      if (status.state !== "no-text-layer") await setStatus(withCache.cache, att.key, status);
      results.push({ key: att.key, state: status.state });
      await logIssue(withCache.quarantine, {
        category: "indexing-failed",
        tool: "background indexing",
        itemKey: att.key,
        filename: att.filename,
        reason: `${status.state}${"detail" in status && status.detail ? `: ${status.detail}` : ""}`,
      });
    }
  }
  if (results.length) console.log("indexing:", JSON.stringify(results));
  return { scanned, candidates: candidates.length, results };
}
