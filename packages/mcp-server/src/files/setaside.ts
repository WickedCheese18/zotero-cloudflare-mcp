/**
 * The separate bucket (binding UNVERIFIED_FILES, bucket "zotero-unverified"), never the
 * Zotero WebDAV bucket:
 *  - <itemKey>/<filename> (+ .json note): files that passed the safety checks but could not
 *    be matched to their item. Kept for the owner to review; never attached or served.
 *  - safety-log/<yyyy-mm-dd>/<time>-<sha256 prefix>.json: a permanent record of every file
 *    refused for safety reasons (upload or URL). Only the record is kept, not the file.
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

export async function logSafetyRefusal(bucket: R2Bucket | undefined, rec: SafetyRecord): Promise<void> {
  // Always also in Workers Logs, so nothing is lost if the bucket is not bound.
  console.log(JSON.stringify({ event: "safety_refusal", ...rec }));
  if (!bucket) return;
  const day = rec.at.slice(0, 10);
  const time = rec.at.slice(11, 19).replace(/:/g, "");
  const id = (rec.sha256 ?? crypto.randomUUID()).slice(0, 12);
  await bucket
    .put(`safety-log/${day}/${time}-${id}.json`, JSON.stringify(rec, null, 2), { httpMetadata: { contentType: "application/json" } })
    .catch((err) => console.error("safety log write failed:", err instanceof Error ? err.message : "unknown"));
}

export async function listSafetyRefusals(bucket: R2Bucket | undefined, opts: { limit: number; since?: string }): Promise<SafetyRecord[]> {
  if (!bucket) throw new Error("The UNVERIFIED_FILES bucket is not configured, so there is no persistent safety log (see wrangler.jsonc)");
  const out: SafetyRecord[] = [];
  let cursor: string | undefined;
  const keys: string[] = [];
  do {
    const page = await bucket.list({ prefix: "safety-log/", cursor, startAfter: opts.since ? `safety-log/${opts.since}` : undefined });
    keys.push(...page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor && keys.length < 5000);
  for (const k of keys.sort().reverse().slice(0, opts.limit)) {
    const obj = await bucket.get(k);
    if (obj) out.push((await obj.json()) as SafetyRecord);
  }
  return out;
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
