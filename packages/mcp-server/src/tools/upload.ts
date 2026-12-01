/**
 * Upload links: a signed-in caller asks for single-use links (create_upload_links), then
 * sends each file with `curl -T file <link>`. File bytes never pass through the model.
 *
 * On upload each file is: size/sha256-checked against the link, typed and safety-checked
 * (files/inspect.ts, pdf/safety.ts), verified against its item (files/verify.ts), deduplicated,
 * then attached in the Zotero bucket. Safety refusals are logged permanently; files that are
 * safe but unverified are set aside in the separate bucket. Nothing else is kept.
 */
import { z } from "zod";
import type { Env } from "../env.js";
import { inspect, Refused, type Inspected } from "../files/inspect.js";
import { logIssue, logSafetyRefusal, setAside } from "../files/setaside.js";
import { itemIds, verifyFulltext, verifySupplement, type UploadKind } from "../files/verify.js";
import { readCapped, FileTooLargeError } from "../pdf/files.js";
import { saveExtractedText } from "../pdf/fulltext.js";
import { md5hex, storeAttachment } from "../pdf/upload.js";
import type { ZoteroClient } from "../zotero/client.js";
import { ZoteroError } from "../zotero/client.js";
import type { Item } from "../zotero/types.js";
import { analyzePdf, AttachRefused, findSameAttachment, PdfRisk, sha256hex } from "./attach.js";

const LINK_TTL_SECONDS = 60 * 60;
const tokenKey = (hash: string) => `upload:v1:${hash}`;

export function maxUploadBytes(env: Pick<Env, "MAX_UPLOAD_MB">): number {
  const mb = Number(env.MAX_UPLOAD_MB ?? "60");
  return (Number.isFinite(mb) && mb > 0 ? Math.min(mb, 95) : 60) * 1024 * 1024;
}

export const createUploadLinksSchema = z.object({
  files: z
    .array(
      z.object({
        key: z.string().regex(/^[A-Z0-9]{8}$/).describe("Zotero item the file belongs to"),
        filename: z.string().min(1).max(200),
        size: z.number().int().positive().describe("Size in bytes"),
        sha256: z.string().regex(/^[0-9a-fA-F]{64}$/).describe("SHA-256 of the file, hex"),
        kind: z.enum(["fulltext", "supplement"]),
      }),
    )
    .min(1)
    .max(50),
});

interface LinkRecord {
  itemKey: string;
  filename: string;
  size: number;
  sha256: string;
  kind: UploadKind;
  requestedBy?: string;
  expiresAt: string;
}

function randomToken(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hashToken(token: string): Promise<string> {
  return sha256hex(new TextEncoder().encode(token));
}

const cleanFilename = (s: string) =>
  [...s.split(/[\\/]/).pop()!]
    .map((c) => (c.charCodeAt(0) < 32 || ':*?"<>|'.includes(c) ? "_" : c))
    .join("")
    .trim() || "file";

export async function createUploadLinks(
  zot: ZoteroClient,
  env: Pick<Env, "CACHE" | "MAX_UPLOAD_MB" | "UNVERIFIED_FILES">,
  args: z.infer<typeof createUploadLinksSchema>,
  ctx: { origin: string; requestedBy?: string },
) {
  if (!env.CACHE) throw new Error("Upload links need the CACHE KV binding (see wrangler.jsonc)");
  const max = maxUploadBytes(env);
  const expiresAt = new Date(Date.now() + LINK_TTL_SECONDS * 1000).toISOString();
  const parents = new Map<string, Item | null>();
  const results = [];
  for (const f of args.files) {
    const filename = cleanFilename(f.filename);
    const problem = async (error: string) => {
      results.push({ key: f.key, filename, error });
      await logIssue(env.UNVERIFIED_FILES, { category: "upload-link", tool: "create_upload_links", itemKey: f.key, filename, size: f.size, sha256: f.sha256, reason: error, requestedBy: ctx.requestedBy });
    };
    if (f.size > max) {
      await problem(`File is ${(f.size / 1e6).toFixed(1)} MB; the limit is ${(max / 1e6).toFixed(0)} MB`);
      continue;
    }
    if (!parents.has(f.key)) {
      parents.set(f.key, await zot.get<Item>(`/items/${f.key}`).then((r) => r.data).catch(() => null));
    }
    const parent = parents.get(f.key);
    if (!parent) {
      await problem("No such item in the library");
      continue;
    }
    if (parent.data.itemType === "attachment" || parent.data.itemType === "note") {
      await problem("Files can only be attached to a regular item");
      continue;
    }
    const token = randomToken();
    const record: LinkRecord = { itemKey: f.key, filename, size: f.size, sha256: f.sha256.toLowerCase(), kind: f.kind, requestedBy: ctx.requestedBy, expiresAt };
    await env.CACHE.put(tokenKey(await hashToken(token)), JSON.stringify(record), { expirationTtl: LINK_TTL_SECONDS });
    results.push({ key: f.key, filename, kind: f.kind, url: `${ctx.origin}/upload/${token}`, expiresAt });
  }
  return {
    howToUpload: "For each file: curl --fail-with-body -T <local file> <url>   (single use; expires after 1 hour). The response is JSON with the outcome.",
    links: results,
  };
}

// ---------- the upload endpoint ----------

type UploadOutcome =
  | { status: "attached"; attachmentKey: string; storedIn: string; verifiedBy: string; fullTextIndexed: boolean; notes?: string[] }
  | { status: "already-attached"; attachmentKey: string; reason: string }
  | { status: "refused"; reason: string; safety: boolean }
  | { status: "set-aside-unverified"; reason: string; checks: string[]; location?: string };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body, null, 1), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

export interface UploadDeps {
  zot: ZoteroClient;
  env: Pick<Env, "CACHE" | "ZOTERO_FILES" | "UNVERIFIED_FILES" | "MAX_UPLOAD_MB">;
  fetch?: typeof fetch;
}

async function indexText(deps: UploadDeps, key: string, file: Inspected, pdfPages?: { pages: string[]; totalPages: number }): Promise<boolean> {
  try {
    if (pdfPages) {
      const r = await saveExtractedText({ zot: deps.zot, cache: deps.env.CACHE }, { key, md5: null }, pdfPages.pages, pdfPages.totalPages);
      return r !== "not-saved";
    }
    if (!file.text || file.kind === "zip") return false;
    const content = file.text.slice(0, 2_000_000);
    await deps.zot.request("PUT", `/items/${key}/fulltext`, { json: { content, indexedChars: content.length, totalChars: file.text.length } });
    return true;
  } catch {
    return false;
  }
}

export async function handleUpload(request: Request, deps: UploadDeps): Promise<Response> {
  if (request.method !== "PUT" && request.method !== "POST") return json(405, { status: "refused", reason: "Use PUT (curl -T file <url>)" });
  const token = new URL(request.url).pathname.split("/")[2] ?? "";
  const kv = deps.env.CACHE;
  if (!kv || !token) return json(404, { status: "refused", reason: "This upload link is not valid" });
  const kKey = tokenKey(await hashToken(token));
  const rec = await kv.get<LinkRecord>(kKey, "json");
  if (!rec) {
    const reason = "This upload link is invalid, already used, or expired; ask for a new one";
    await logIssue(deps.env.UNVERIFIED_FILES, { category: "upload-link", reason, details: { tokenPrefix: token.slice(0, 6) } });
    return json(404, { status: "refused", reason });
  }
  await kv.delete(kKey); // single use

  let errored = false;
  const out = await processUpload(request, rec, deps).catch((err): UploadOutcome => {
    errored = true;
    console.error("upload failed:", err instanceof Error ? err.message : "unknown");
    return { status: "refused", reason: err instanceof Error ? err.message : "Upload failed", safety: false };
  });
  // Everything except a clean attach / known duplicate goes in the issue log (safety refusals
  // are already in the safety log).
  if (out.status === "set-aside-unverified" || (out.status === "refused" && !out.safety)) {
    await logIssue(deps.env.UNVERIFIED_FILES, {
      category: errored ? "upload-error" : out.status === "set-aside-unverified" ? "upload-set-aside" : "upload-refused",
      itemKey: rec.itemKey,
      filename: rec.filename,
      size: rec.size,
      sha256: rec.sha256,
      reason: out.reason,
      details: out.status === "set-aside-unverified" ? { checks: out.checks, location: out.location } : undefined,
      requestedBy: rec.requestedBy,
    });
  }
  const status = out.status === "attached" ? 201 : out.status === "already-attached" ? 200 : 422;
  return json(status, { item: rec.itemKey, filename: rec.filename, ...out });
}

async function processUpload(request: Request, rec: LinkRecord, deps: UploadDeps): Promise<UploadOutcome> {
  const max = Math.min(maxUploadBytes(deps.env), rec.size);
  let bytes: Uint8Array;
  try {
    bytes = await readCapped(request, max);
  } catch (err) {
    if (err instanceof FileTooLargeError) return { status: "refused", reason: `The upload is larger than the ${rec.size} bytes this link was made for`, safety: false };
    throw err;
  }
  if (bytes.length !== rec.size) return { status: "refused", reason: `Received ${bytes.length} bytes, expected ${rec.size}`, safety: false };
  const sha256 = await sha256hex(bytes);
  if (sha256 !== rec.sha256) return { status: "refused", reason: "The file's SHA-256 does not match the one this link was made for", safety: false };

  const quarantine = deps.env.UNVERIFIED_FILES;
  const logSafety = (reason: string, detectedType?: string) =>
    logSafetyRefusal(quarantine, {
      at: new Date().toISOString(),
      source: "upload",
      itemKey: rec.itemKey,
      filename: rec.filename,
      size: bytes.length,
      sha256,
      detectedType,
      reason,
      requestedBy: rec.requestedBy,
    });

  // Type and safety
  let file: Inspected;
  try {
    file = inspect(bytes, rec.filename);
  } catch (err) {
    if (err instanceof Refused) {
      const safety = err.safety;
      if (safety) await logSafety(err.message);
      return { status: "refused", reason: err.message, safety };
    }
    throw err;
  }
  let pdf: { pages: string[]; totalPages: number } | undefined;
  if (file.kind === "pdf") {
    try {
      pdf = await analyzePdf(bytes);
      file.text = pdf.pages.join("\n");
    } catch (err) {
      if (err instanceof PdfRisk) {
        await logSafety(err.message, "pdf");
        return { status: "refused", reason: err.message, safety: true };
      }
      if (err instanceof AttachRefused) return { status: "refused", reason: err.message.replace(/^Refused: /, ""), safety: false };
      throw err;
    }
  }

  // Does it belong to the item?
  let parent: Item;
  try {
    parent = (await deps.zot.get<Item>(`/items/${rec.itemKey}`)).data;
  } catch (err) {
    if (err instanceof ZoteroError && err.status === 404) return { status: "refused", reason: "The item no longer exists", safety: false };
    throw err;
  }
  const ids = itemIds(parent.data);
  const verification =
    rec.kind === "fulltext"
      ? verifyFulltext(file, parent.data, ids, file.kind === "html" ? new TextDecoder().decode(bytes) : undefined)
      : await verifySupplement(file, rec.filename, parent.data, ids, { fetch: deps.fetch, cache: deps.env.CACHE });
  if (!verification.ok) {
    const reason = "The file could not be verified as belonging to this item, so it was not attached";
    if (!quarantine) return { status: "set-aside-unverified", reason: `${reason} (no separate bucket configured, so it was not kept)`, checks: verification.checks };
    const location = await setAside(quarantine, file.bytes, file.contentType, {
      at: new Date().toISOString(),
      itemKey: rec.itemKey,
      itemTitle: parent.data.title,
      filename: rec.filename,
      kind: rec.kind,
      detectedType: file.kind,
      size: bytes.length,
      sha256,
      checks: verification.checks,
      requestedBy: rec.requestedBy,
    });
    return { status: "set-aside-unverified", reason: `${reason}; kept for review in the separate bucket`, checks: verification.checks, location };
  }

  // Already attached?
  const md5 = md5hex(file.bytes);
  const { data: children } = await deps.zot.get<Item[]>(`/items/${rec.itemKey}/children`, { itemType: "attachment", limit: 100 });
  const dup = await findSameAttachment(
    children.map((c) => c.data),
    md5,
    "",
    deps.env.ZOTERO_FILES,
  );
  if (dup) return { status: "already-attached", attachmentKey: dup.key, reason: dup.reason };

  const label = file.kind.toUpperCase();
  const stored = await storeAttachment(deps.zot, deps.env.ZOTERO_FILES, {
    parentKey: rec.itemKey,
    title: rec.kind === "fulltext" ? `Full Text (${label})` : `Supplement: ${rec.filename}`,
    filename: rec.filename,
    bytes: file.bytes,
    contentType: file.contentType,
  });
  const indexed = await indexText(deps, stored.key, file, pdf);
  return {
    status: "attached",
    attachmentKey: stored.key,
    storedIn: stored.storedIn,
    verifiedBy: verification.method!,
    fullTextIndexed: indexed,
    notes: file.notes.length ? file.notes : undefined,
  };
}
