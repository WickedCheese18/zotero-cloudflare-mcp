/**
 * The separate bucket (binding UNVERIFIED_FILES, bucket "zotero-unverified"), never the
 * Zotero WebDAV bucket:
 *  - <itemKey>/<filename> (+ .json note): files that passed the safety checks but could not
 *    be matched to their item. Kept for the owner to review; never attached or served.
 *  - safety-log/<yyyy-mm-dd>/<time>-<sha256 prefix>.json: a permanent record of every file
 *    refused for safety reasons (upload or URL). Only the record is kept, not the file.
 *  - issue-log/<yyyy-mm-dd>/<time>-<id>.json: a permanent record of every other error or
 *    problem (refused or set-aside uploads, failed links and lookups, tool errors, indexing
 *    failures), as the owner asked: everything is logged.
 */

export interface SafetyRecord {
  at: string;
  source: "upload" | "url";
  itemKey: string;
  filename?: string;
  url?: string;
  size?: number;
  sha256?: string;
  detectedType?: string;
  reason: string;
  requestedBy?: string;
}

const safeName = (s: string) => [...s].map((c) => (c.charCodeAt(0) < 32 || "\\/:*?\"<>|".includes(c) ? "_" : c)).join("").slice(0, 200) || "file";

async function writeRecord(bucket: R2Bucket | undefined, prefix: string, at: string, id: string, rec: object, event: string): Promise<void> {
  // Always also in Workers Logs, so nothing is lost if the bucket is not bound or the write fails.
  console.log(JSON.stringify({ event, ...rec }));
  if (!bucket) return;
  const day = at.slice(0, 10);
  const time = at.slice(11, 23).replace(/[:.]/g, "");
  await bucket
    .put(`${prefix}/${day}/${time}-${id}.json`, JSON.stringify(rec, null, 2), { httpMetadata: { contentType: "application/json" } })
    .catch((err) => console.error(`${prefix} write failed:`, err instanceof Error ? err.message : "unknown"));
}

export async function logSafetyRefusal(bucket: R2Bucket | undefined, rec: SafetyRecord): Promise<void> {
  await writeRecord(bucket, "safety-log", rec.at, (rec.sha256 ?? crypto.randomUUID()).slice(0, 12), rec, "safety_refusal");
}

export interface IssueRecord {
  at: string;
  /** e.g. upload-refused, upload-set-aside, upload-error, upload-link, tool-error, import-problem, open-access-not-found, indexing-failed */
  category: string;
  tool?: string;
  itemKey?: string;
  filename?: string;
  url?: string;
  identifier?: string;
  size?: number;
  sha256?: string;
  reason: string;
  details?: unknown;
  requestedBy?: string;
}

export async function logIssue(bucket: R2Bucket | undefined, rec: Omit<IssueRecord, "at"> & { at?: string }): Promise<void> {
  const full: IssueRecord = { at: rec.at ?? new Date().toISOString(), ...rec } as IssueRecord;
  await writeRecord(bucket, "issue-log", full.at, crypto.randomUUID().slice(0, 8), full, "issue");
}

async function listLog<T>(bucket: R2Bucket | undefined, prefix: string, opts: { limit: number; since?: string }, keep: (r: T) => boolean = () => true): Promise<T[]> {
  if (!bucket) throw new Error("The UNVERIFIED_FILES bucket is not configured, so there is no persistent log (see wrangler.jsonc)");
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: `${prefix}/`, cursor, startAfter: opts.since && !cursor ? `${prefix}/${opts.since}` : undefined });
    keys.push(...page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor && keys.length < 20000);
  const out: T[] = [];
  for (const k of keys.sort().reverse()) {
    if (out.length >= opts.limit) break;
    const obj = await bucket.get(k);
    if (!obj) continue;
    const rec = (await obj.json()) as T;
    if (keep(rec)) out.push(rec);
  }
  return out;
}

export function listSafetyRefusals(bucket: R2Bucket | undefined, opts: { limit: number; since?: string }): Promise<SafetyRecord[]> {
  return listLog<SafetyRecord>(bucket, "safety-log", opts);
}

export function listIssues(
  bucket: R2Bucket | undefined,
  opts: { limit: number; since?: string; category?: string; source?: "mcp" | "webdav" },
): Promise<IssueRecord[]> {
  if (opts.source === "webdav") return listLog<IssueRecord>(bucket, "webdav-log", opts);
  return listLog<IssueRecord>(bucket, "issue-log", opts, (r) => !opts.category || r.category === opts.category);
}

export interface SetAsideNote {
  at: string;
  itemKey: string;
  itemTitle?: string;
  filename: string;
  kind: string;
  detectedType: string;
  size: number;
  sha256: string;
  checks: string[];
  requestedBy?: string;
}

/** Store an unverified file for review. Returns its location in the bucket. */
export async function setAside(bucket: R2Bucket, bytes: Uint8Array, contentType: string, note: SetAsideNote): Promise<string> {
  const path = `${note.itemKey}/${safeName(note.filename)}`;
  const existing = await bucket.head(path);
  const key = existing && existing.customMetadata?.sha256 !== note.sha256 ? `${path}.${note.sha256.slice(0, 8)}` : path;
  await bucket.put(key, bytes, { httpMetadata: { contentType }, customMetadata: { sha256: note.sha256 } });
  await bucket.put(`${key}.json`, JSON.stringify(note, null, 2), { httpMetadata: { contentType: "application/json" } });
  return key;
}
