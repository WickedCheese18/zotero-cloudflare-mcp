import { ZoteroClient } from "../src/zotero/client.js";

export interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: string;
}

type Handler = (call: Call) => Response | Promise<Response> | undefined;

/** A fake fetch that routes by "METHOD /path" and records calls. */
export function fakeZotero(routes: Record<string, Handler | unknown>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}));
    const call: Call = { method, url, headers, body: init?.body as string | undefined };
    calls.push(call);
    const path = url.pathname.replace(/^\/users\/\d+/, "");
    const route = routes[`${method} ${path}`];
    if (route === undefined) return new Response("not found", { status: 404 });
    if (typeof route === "function") {
      const res = await (route as Handler)(call);
      return res ?? new Response("not found", { status: 404 });
    }
    return Response.json(route, { headers: { "Total-Results": String(Array.isArray(route) ? route.length : 1), "Last-Modified-Version": "42" } });
  }) as typeof fetch;
  const zot = new ZoteroClient({ apiKey: "test-key", libraryId: "123", fetch: fetchImpl, sleep: async () => {} });
  return { zot, calls, fetchImpl };
}

/** In-memory KVNamespace subset. */
export function memoryKV() {
  const store = new Map<string, string>();
  const kv = {
    store,
    async get(key: string, type?: "json" | "text") {
      const v = store.get(key);
      if (v === undefined) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
  return kv as unknown as KVNamespace & { store: Map<string, string> };
}

export function item(key: string, data: Record<string, unknown> = {}, meta: Record<string, unknown> = {}) {
  return { key, version: 5, meta, data: { key, version: 5, itemType: "journalArticle", ...data } };
}
