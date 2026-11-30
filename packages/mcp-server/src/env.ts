import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

/** Bindings, variables and secrets this Worker uses. See wrangler.jsonc and README. */
export interface Env {
  // --- Secrets (set with `npx wrangler secret put NAME`) ---
  /** Zotero API key (zotero.org/settings/keys). Needs library read; write too if ENABLE_WRITES or full-text write-back. */
  ZOTERO_API_KEY: string;
  /** GitHub OAuth App client ID and secret, used for sign-in. */
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;

  // --- Plain variables: set in the Cloudflare dashboard (Settings > Variables and Secrets).
  // wrangler.jsonc sets keep_vars so deploys from GitHub don't wipe them. ---
  /** Numeric Zotero user ID ("Your userID for use in API calls" on zotero.org/settings/keys). */
  ZOTERO_LIBRARY_ID: string;
  /** Comma-separated GitHub usernames allowed to sign in. Empty = nobody. */
  ALLOWED_GITHUB_USERS: string;
  /** Optional override for the URL MCP clients connect to. Default: this server's address + /mcp. */
  MCP_RESOURCE?: string;
  /** "true" to register write tools. Anything else = read-only. */
  ENABLE_WRITES?: string;
  /** "true" to let the hourly cron index new PDFs. Default on when the cron trigger is configured. */
  ENABLE_CRON_INDEXING?: string;
  /** PDFs the hourly job indexes per run (default 5, max 20). */
  INDEX_PER_RUN?: string;
  /** Max size in MB of files sent through upload links (default 60, max 95). */
  MAX_UPLOAD_MB?: string;
  /** Contact email Unpaywall requires on API requests; Unpaywall is skipped without it. */
  UNPAYWALL_EMAIL?: string;
  /** Max PDF size in MB to download and extract. Default 30. */
  MAX_PDF_MB?: string;

  // --- Bindings ---
  /** KV namespace used by the OAuth provider (required). */
  OAUTH_KV: KVNamespace;
  /** KV namespace for extracted full text and indexing status (recommended). */
  CACHE?: KVNamespace;
  /** R2 bucket used by the WebDAV server (optional). Files are read from zotero/KEY.zip. */
  ZOTERO_FILES?: R2Bucket;
  /** Separate bucket ("zotero-unverified"): files set aside as unverified, and the permanent
   *  safety-refusal log. Never the Zotero bucket. */
  UNVERIFIED_FILES?: R2Bucket;
  /** Workers AI (optional): fallback text extraction via toMarkdown(). */
  AI?: Ai;

  /** Injected by OAuthProvider. */
  OAUTH_PROVIDER: OAuthHelpers;
}

/** Props stored with each OAuth grant (set at sign-in). */
export type Props = {
  login: string;
  name: string | null;
};

export function flag(value: string | undefined): boolean {
  return (value ?? "").trim().toLowerCase() === "true";
}

export function allowedUsers(env: Pick<Env, "ALLOWED_GITHUB_USERS">): Set<string> {
  return new Set(
    (env.ALLOWED_GITHUB_USERS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isAllowed(env: Pick<Env, "ALLOWED_GITHUB_USERS">, login: string | undefined): boolean {
  return !!login && allowedUsers(env).has(login.toLowerCase());
}
