import { unzipSync } from "fflate";
import type { ZoteroClient } from "../zotero/client.js";
import { ZoteroError } from "../zotero/client.js";
import type { ItemData } from "../zotero/types.js";

export class FileTooLargeError extends Error {
  constructor(public bytes: number, public limit: number) {
    super(`File is ${(bytes / 1e6).toFixed(1)} MB; the limit is ${(limit / 1e6).toFixed(0)} MB`);
  }
}

export class FileUnavailableError extends Error {}

export interface FileSource {
  bytes: Uint8Array;
  source: "webdav-r2" | "zotero-storage";
}

/** Read a response body into memory, refusing anything over `limit` bytes. */
export async function readCapped(res: Pick<Response, "headers" | "body" | "arrayBuffer">, limit: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("Content-Length") ?? "0");
  if (declared > limit) {
    await res.body?.cancel();
    throw new FileTooLargeError(declared, limit);
  }
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new FileTooLargeError(total, limit);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** Zotero's WebDAV layout: zotero/KEY.zip holding the attachment file. */
export async function readFromR2(bucket: R2Bucket, item: ItemData, limit: number): Promise<Uint8Array | null> {
  const obj = await bucket.get(`zotero/${item.key}.zip`);
  if (!obj) return null;
  if (obj.size > limit * 1.1) {
    await obj.body.cancel();
    throw new FileTooLargeError(obj.size, limit);
  }
  const zip = new Uint8Array(await obj.arrayBuffer());
  const wanted = item.filename?.toLowerCase();
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(zip, {
      filter: (f) => {
        if (f.originalSize > limit) throw new FileTooLargeError(f.originalSize, limit);
        const name = f.name.toLowerCase();
        return wanted ? name === wanted || name.endsWith(".pdf") : name.endsWith(".pdf");
      },
    });
  } catch (err) {
    if (err instanceof FileTooLargeError) throw err;
    throw new FileUnavailableError(`zotero/${item.key}.zip in R2 is not a valid zip file`);
  }
  const names = Object.keys(files);
  const exact = names.find((n) => n.toLowerCase() === wanted);
  const chosen = exact ?? names[0];
  return chosen ? files[chosen]! : null;
}

/** Zotero Storage: GET /items/KEY/file redirects to a signed download URL. */
export async function readFromZoteroStorage(zot: ZoteroClient, item: ItemData, limit: number): Promise<Uint8Array | null> {
  const res = await zot.raw("GET", `/items/${item.key}/file`, { redirect: "manual" });
  if (res.status === 404) return null;
  let download = res;
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("Location");
    if (!location) throw new FileUnavailableError("Zotero returned a redirect without a location");
    // Follow the redirect ourselves so the Zotero API key is not sent to the storage host.
    download = await fetch(location);
  }
  if (!download.ok) {
    if (download.status === 403) throw new ZoteroError(403, "The Zotero API key cannot download files (needs library read access)");
    throw new FileUnavailableError(`Download failed with status ${download.status}`);
  }
  return readCapped(download, limit);
}

/**
 * Get an attachment's file: R2 (WebDAV) first when bound, then Zotero Storage.
 */
export async function fetchAttachmentFile(
  zot: ZoteroClient,
  bucket: R2Bucket | undefined,
  item: ItemData,
  limit: number,
): Promise<FileSource> {
  if (item.linkMode === "linked_file") {
    throw new FileUnavailableError("This attachment is a linked file on a computer, not synced to Zotero or WebDAV, so the server cannot read it");
  }
  if (item.linkMode === "linked_url") throw new FileUnavailableError("This attachment is a web link, not a file");
  if (bucket) {
    const bytes = await readFromR2(bucket, item, limit);
    if (bytes) return { bytes, source: "webdav-r2" };
  }
  const bytes = await readFromZoteroStorage(zot, item, limit);
  if (bytes) return { bytes, source: "zotero-storage" };
  throw new FileUnavailableError(
    bucket
      ? "File not found in the WebDAV bucket or in Zotero Storage (has Zotero finished syncing it?)"
      : "File not found in Zotero Storage (has it synced? If you use WebDAV, bind the ZOTERO_FILES R2 bucket)",
  );
}
