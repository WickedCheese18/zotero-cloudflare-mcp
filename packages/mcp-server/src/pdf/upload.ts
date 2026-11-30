/**
 * Store a new PDF attachment: Zotero Storage (4-step upload) or Zotero's WebDAV layout
 * in R2 (zotero/KEY.zip + zotero/KEY.prop). Exactly one destination per file.
 * Docs: https://www.zotero.org/support/dev/web_api/v3/file_upload
 */
import { zipSync } from "fflate";
import { createHash } from "node:crypto";
import { concat, storedZipParts } from "../files/zip.js";
import type { ZoteroClient } from "../zotero/client.js";
import { ZoteroError } from "../zotero/client.js";
import type { Item } from "../zotero/types.js";

export function md5hex(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("hex");
}

export interface NewAttachment {
  parentKey: string;
  title: string;
  /** Source link (stored as an "imported_url" attachment); omit for uploaded files. */
  url?: string;
  filename: string;
  bytes: Uint8Array;
  /** Default application/pdf. */
  contentType?: string;
}

export interface StoredAttachment {
  key: string;
  storedIn: "zotero-storage" | "webdav-r2";
}

function writeToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function createAttachmentItem(zot: ZoteroClient, a: NewAttachment): Promise<Item> {
  const res = await zot.request<{ successful?: Record<string, Item>; failed?: Record<string, { code: number; message: string }> }>(
    "POST",
    "/items",
    {
      json: [
        {
          itemType: "attachment",
          parentItem: a.parentKey,
          linkMode: a.url ? "imported_url" : "imported_file",
          title: a.title,
          ...(a.url ? { url: a.url } : {}),
          contentType: a.contentType ?? "application/pdf",
          filename: a.filename,
          tags: [],
        },
      ],
      headers: { "Zotero-Write-Token": writeToken() },
    },
  );
  const failed = res.data.failed?.["0"];
  if (failed) throw new ZoteroError(failed.code, `Zotero rejected the attachment: ${failed.message}`);
  const created = res.data.successful?.["0"];
  if (!created) throw new Error("Zotero did not confirm the new attachment");
  return created;
}

/**
 * Remove the attachment item this same call just created, so a failed upload doesn't
 * leave an empty attachment behind. Only ever called with the key Zotero just returned.
 */
async function rollback(zot: ZoteroClient, item: Item): Promise<boolean> {
  try {
    const res = await zot.raw("DELETE", `/items/${item.key}`, { headers: { "If-Unmodified-Since-Version": String(item.version) } });
    return res.ok;
  } catch {
    return false;
  }
}

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

async function uploadToZoteroStorage(zot: ZoteroClient, key: string, a: NewAttachment, md5: string, mtime: number): Promise<void> {
  // 1. Ask for upload authorization.
  const auth = await zot.raw("POST", `/items/${key}/file`, {
    body: form({ md5, filename: a.filename, filesize: String(a.bytes.length), mtime: String(mtime) }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "If-None-Match": "*" },
  });
  if (auth.status === 413) throw new ZoteroError(413, "Your Zotero Storage is full (or the file exceeds your storage plan)");
  if (!auth.ok) throw new ZoteroError(auth.status, `Zotero refused the upload (status ${auth.status})`);
  const info = (await auth.json()) as { exists?: number; url?: string; contentType?: string; prefix?: string; suffix?: string; uploadKey?: string };
  if (info.exists) return; // Zotero already has this exact file.
  if (!info.url || !info.uploadKey) throw new Error("Zotero returned an incomplete upload authorization");

  // 2. Upload prefix + file + suffix to the storage URL (without the Zotero API key).
  const enc = new TextEncoder();
  const prefix = enc.encode(info.prefix ?? "");
  const suffix = enc.encode(info.suffix ?? "");
  const body = new Uint8Array(prefix.length + a.bytes.length + suffix.length);
  body.set(prefix, 0);
  body.set(a.bytes, prefix.length);
  body.set(suffix, prefix.length + a.bytes.length);
  const up = await fetch(info.url, { method: "POST", body, headers: { "Content-Type": info.contentType ?? "application/octet-stream" } });
  if (up.status !== 201 && up.status !== 204 && up.status !== 200) throw new Error(`Upload to Zotero Storage failed (status ${up.status})`);

  // 3. Register the upload.
  const reg = await zot.raw("POST", `/items/${key}/file`, {
    body: form({ upload: info.uploadKey }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", "If-None-Match": "*" },
  });
  if (reg.status !== 204 && !reg.ok) throw new ZoteroError(reg.status, `Zotero did not register the upload (status ${reg.status})`);
}

/** Zotero's WebDAV format: KEY.zip holding the file, KEY.prop with mtime and MD5. */
export function webdavFiles(a: NewAttachment, md5: string, mtime: number) {
  const zip = zipSync({ [a.filename]: a.bytes });
  const prop = `<properties version="1"><mtime>${mtime}</mtime><hash>${md5}</hash></properties>`;
  return { zip, prop };
}

async function uploadToR2(bucket: R2Bucket, key: string, a: NewAttachment, md5: string, mtime: number): Promise<void> {
  // A "stored" (uncompressed) zip written as a stream, so large files are not copied in memory.
  const { parts, length } = storedZipParts(a.filename, a.bytes);
  let body: ReadableStream | Uint8Array;
  if (typeof FixedLengthStream === "function") {
    const { readable, writable } = new FixedLengthStream(length);
    const writer = writable.getWriter();
    void (async () => {
      for (const p of parts) await writer.write(p);
      await writer.close();
    })();
    body = readable;
  } else {
    body = concat(parts); // outside Workers (tests)
  }
  await bucket.put(`zotero/${key}.zip`, body, { httpMetadata: { contentType: "application/zip" } });
  const prop = `<properties version="1"><mtime>${mtime}</mtime><hash>${md5}</hash></properties>`;
  await bucket.put(`zotero/${key}.prop`, prop, { httpMetadata: { contentType: "text/xml" } });
}

export async function storeAttachment(zot: ZoteroClient, bucket: R2Bucket | undefined, a: NewAttachment): Promise<StoredAttachment> {
  const md5 = md5hex(a.bytes);
  const mtime = Date.now();
  const item = await createAttachmentItem(zot, a);
  try {
    if (bucket) {
      await uploadToR2(bucket, item.key, a, md5, mtime);
      return { key: item.key, storedIn: "webdav-r2" };
    }
    await uploadToZoteroStorage(zot, item.key, a, md5, mtime);
    return { key: item.key, storedIn: "zotero-storage" };
  } catch (err) {
    if (bucket) await Promise.allSettled([bucket.delete(`zotero/${item.key}.zip`), bucket.delete(`zotero/${item.key}.prop`)]);
    const cleaned = await rollback(zot, item);
    const msg = err instanceof Error ? err.message : "unknown error";
    throw new Error(
      cleaned
        ? `Upload failed, nothing was attached: ${msg}`
        : `Upload failed: ${msg}. An empty attachment (key ${item.key}) may remain on the item; you can remove it in Zotero.`,
      { cause: err },
    );
  }
}
