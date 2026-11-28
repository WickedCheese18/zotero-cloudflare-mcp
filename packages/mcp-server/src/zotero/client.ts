/**
 * Minimal Zotero Web API v3 client for a single user library.
 * Docs: https://www.zotero.org/support/dev/web_api/v3/basics
 *
 * Never logs the API key or response bodies.
 */

export const ZOTERO_API = "https://api.zotero.org";

export class ZoteroError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "ZoteroError";
  }
}

export type Query = Record<string, string | number | boolean | undefined | null | string[]>;

export interface ZoteroResponse<T> {
  data: T;
  totalResults?: number;
  libraryVersion?: number;
  headers: Headers;
}

export interface ZoteroClientOptions {
  apiKey: string;
  libraryId: string;
  fetch?: typeof fetch;
  /** Max retries on 429/503 with Retry-After/Backoff. */
  maxRetries?: number;
  /** Override for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export class ZoteroClient {
  readonly prefix: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: ZoteroClientOptions) {
    if (!opts.apiKey) throw new Error("ZOTERO_API_KEY is not set");
    if (!/^\d+$/.test(opts.libraryId ?? "")) throw new Error("ZOTERO_LIBRARY_ID must be your numeric Zotero user ID");
    this.apiKey = opts.apiKey;
    this.prefix = `/users/${opts.libraryId}`;
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.maxRetries = opts.maxRetries ?? 2;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  url(path: string, query?: Query): string {
    const global = /^\/(users\/|keys|items\/new\b|itemTypes\b|itemTypeFields\b|itemTypeCreatorTypes\b|itemFields\b|creatorFields\b)/.test(path);
    const u = new URL(ZOTERO_API + (global ? path : this.prefix + path));
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) for (const item of v) u.searchParams.append(k, item);
      else u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  async raw(method: string, path: string, init: { query?: Query; body?: BodyInit; headers?: Record<string, string>; redirect?: "follow" | "manual" } = {}): Promise<Response> {
    const headers: Record<string, string> = {
      "Zotero-API-Version": "3",
      "Zotero-API-Key": this.apiKey,
      ...init.headers,
    };
    const url = this.url(path, init.query);
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(url, { method, headers, body: init.body, redirect: init.redirect ?? "follow" });
      if ((res.status === 429 || res.status === 503) && attempt < this.maxRetries) {
        const wait = Number(res.headers.get("Retry-After") ?? res.headers.get("Backoff") ?? "2");
        await this.sleep(Math.min(Math.max(wait, 1), 10) * 1000);
        continue;
      }
      return res;
    }
  }

  async request<T>(method: string, path: string, init: { query?: Query; json?: unknown; headers?: Record<string, string> } = {}): Promise<ZoteroResponse<T>> {
    const headers = { ...init.headers };
    let body: string | undefined;
    if (init.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.json);
    }
    const res = await this.raw(method, path, { query: init.query, body, headers });
    if (!res.ok) throw await toError(res);
    const text = res.status === 204 ? "" : await res.text();
    const total = res.headers.get("Total-Results");
    const version = res.headers.get("Last-Modified-Version");
    return {
      data: (text ? JSON.parse(text) : undefined) as T,
      totalResults: total ? Number(total) : undefined,
      libraryVersion: version ? Number(version) : undefined,
      headers: res.headers,
    };
  }

  get<T>(path: string, query?: Query) {
    return this.request<T>("GET", path, { query });
  }
}

async function toError(res: Response): Promise<ZoteroError> {
  let detail = "";
  try {
    detail = (await res.text()).slice(0, 300);
  } catch {
    /* ignore */
  }
  const hints: Record<number, string> = {
    400: "Bad request",
    403: "Forbidden: the Zotero API key lacks permission for this action",
    404: "Not found",
    409: "Library locked; try again shortly",
    412: "Item changed since it was read (version conflict); fetch it again and retry",
    413: "Request too large",
    428: "Precondition required",
    429: "Rate limited by Zotero",
  };
  const base = hints[res.status] ?? `Zotero API error ${res.status}`;
  return new ZoteroError(res.status, detail && res.status !== 403 ? `${base}: ${detail}` : base);
}
