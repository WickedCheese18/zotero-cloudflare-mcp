/**
 * DOI/PMID -> item key index for duplicate detection.
 *
 * Zotero's search API does not search the DOI field (q=<doi> with qmode=everything finds
 * nothing), so duplicates are found from an index of the library instead: built once by
 * paging through all regular items, then kept current with `since=<libraryVersion>`.
 * Stored in KV when the CACHE binding exists, otherwise rebuilt per request.
 * Every hit is re-checked against the live item, so a stale entry (item trashed,
 * deleted or edited) never blocks an import.
 */
import type { ZoteroClient } from "./client.js";
import { ZoteroError } from "./client.js";
import type { Item, ItemData } from "./types.js";

export type IdKind = "doi" | "pmid";

interface IndexData {
  v: 1;
  version: number;
  doi: Record<string, string>;
  pmid: Record<string, string>;
}

const KV_KEY = "idindex:v1";
const PAGE = 100;
const MAX_PAGES = 200; // 20,000 items

export function normalizeDoi(doi: string): string {
  return doi
    .trim()
    .replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:\s*)/i, "")
    .toLowerCase();
}

/** DOIs and PMIDs an item carries, in its own fields or as "DOI: …" / "PMID: …" lines in extra. */
export function identifiersOf(d: ItemData): { doi: string[]; pmid: string[] } {
  const doi = new Set<string>();
  const pmid = new Set<string>();
  if (typeof d.DOI === "string" && d.DOI.trim()) doi.add(normalizeDoi(d.DOI));
  if (typeof d.PMID === "string" && d.PMID.trim()) pmid.add(d.PMID.trim());
  for (const line of String(d.extra ?? "").split("\n")) {
    const m = line.match(/^\s*(DOI|PMID)\s*:\s*(\S+)\s*$/i);
    if (!m) continue;
    if (m[1]!.toUpperCase() === "DOI") doi.add(normalizeDoi(m[2]!));
    else if (/^\d+$/.test(m[2]!)) pmid.add(m[2]!);
  }
  return { doi: [...doi], pmid: [...pmid] };
}

function add(index: IndexData, d: ItemData) {
  const ids = identifiersOf(d);
  for (const x of ids.doi) index.doi[x] = d.key;
  for (const x of ids.pmid) index.pmid[x] = d.key;
}

async function pageAll(zot: ZoteroClient, query: Record<string, string | number>, onItem: (d: ItemData) => void): Promise<number | undefined> {
  let version: number | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await zot.get<Item[]>("/items", { ...query, limit: PAGE, start: page * PAGE });
    version ??= res.libraryVersion;
    for (const it of res.data) onItem(it.data);
    if (res.data.length < PAGE) break;
  }
  return version;
}

export class IdIndex {
  private constructor(
    private data: IndexData,
    private readonly zot: ZoteroClient,
    private readonly kv?: KVNamespace,
  ) {}

  static async load(zot: ZoteroClient, kv?: KVNamespace): Promise<IdIndex> {
    const stored = kv ? await kv.get<IndexData>(KV_KEY, "json").catch(() => null) : null;
    if (stored?.v === 1) {
      const idx = new IdIndex(stored, zot, kv);
      await idx.refresh();
      return idx;
    }
    const data: IndexData = { v: 1, version: 0, doi: {}, pmid: {} };
    const version = await pageAll(zot, { itemType: "-attachment" }, (d) => add(data, d));
    data.version = version ?? 0;
    const idx = new IdIndex(data, zot, kv);
    await idx.save();
    return idx;
  }

  /** Pick up items changed since the stored library version. */
  private async refresh(): Promise<void> {
    let changed = false;
    const version = await pageAll(this.zot, { itemType: "-attachment", since: this.data.version }, (d) => {
      add(this.data, d);
      changed = true;
    });
    if (version && version !== this.data.version) {
      this.data.version = version;
      changed = true;
    }
    if (changed) await this.save();
  }

  private async save(): Promise<void> {
    await this.kv?.put(KV_KEY, JSON.stringify(this.data)).catch(() => {});
  }

  /** Key of a live, non-trashed item that really carries this identifier, if any. */
  async find(kind: IdKind, value: string): Promise<Item | undefined> {
    const norm = kind === "doi" ? normalizeDoi(value) : value.trim();
    const key = this.data[kind][norm];
    if (!key) return undefined;
    try {
      const { data: item } = await this.zot.get<Item>(`/items/${key}`);
      const ids = identifiersOf(item.data);
      if (!item.data.deleted && ids[kind].includes(norm)) return item;
    } catch (err) {
      if (!(err instanceof ZoteroError && err.status === 404)) throw err;
    }
    delete this.data[kind][norm]; // stale
    await this.save();
    return undefined;
  }

  /** Record an item created in this call, so a repeat within minutes is caught. */
  async remember(d: ItemData): Promise<void> {
    add(this.data, d);
    await this.save();
  }
}
