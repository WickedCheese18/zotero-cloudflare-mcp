import { OAuthProvider, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { env as workerEnv } from "cloudflare:workers";
import { authHandler } from "./auth/github.js";
import { runIndexing } from "./cron.js";
import { logIssue } from "./files/setaside.js";
import { isAllowed, type Env, type Props } from "./env.js";
import { createServer, makeClient } from "./server.js";
import { setRequestOrigin } from "./request-context.js";
import { handleManifest, handleUpload } from "./tools/upload.js";

const mcpHandler = createMcpHandler(() => createServer(workerEnv as unknown as Env), { route: "/mcp" });

function buildProvider(resource: string) {
  return new OAuthProvider<Env>({
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  apiRoute: "/mcp",
  apiHandler: {
    fetch(request: Request, env: Env, ctx: ExecutionContext) {
      // Re-check the allow-list on every request, so removing a user takes effect immediately.
      const props = (ctx as OAuthResourceContext<Props>).props;
      if (!isAllowed(env, props?.login)) {
        return new Response("This account is no longer allowed", { status: 403 });
      }
      return mcpHandler(request, env, ctx);
    },
  },
  defaultHandler: authHandler,
  // The URL MCP clients connect to; every token is bound to it.
  resourceMetadata: { resource },
  accessTokenTTL: 60 * 60,
  });
}

const providers = new Map<string, OAuthProvider<Env>>();

/**
 * The OAuth "resource" is the URL clients connect to; every token is bound to it.
 * MCP_RESOURCE overrides it; otherwise it is this request's origin + /mcp, so a fresh
 * deploy works without editing configuration.
 */
export function resourceFor(env: Pick<Env, "MCP_RESOURCE">, requestUrl: string): string {
  const configured = (env.MCP_RESOURCE ?? "").trim();
  return configured || `${new URL(requestUrl).origin}/mcp`;
}

function getProvider(resource: string): OAuthProvider<Env> {
  let p = providers.get(resource);
  if (!p) {
    p = buildProvider(resource);
    providers.set(resource, p);
  }
  return p;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Upload links carry their own single-use token; they are not OAuth-protected API calls.
    if (url.pathname.startsWith("/upload/")) {
      return handleUpload(request, { zot: makeClient(env), env });
    }
    if (url.pathname.startsWith("/upload-manifest/")) {
      return handleManifest(request, { zot: makeClient(env), env });
    }
    setRequestOrigin(url.origin);
    let p: OAuthProvider<Env>;
    try {
      p = getProvider(resourceFor(env, request.url));
    } catch (err) {
      return new Response(
        `Setup problem: MCP_RESOURCE must be this server's https address plus /mcp ` +
          `(for example ${new URL(request.url).origin}/mcp), or left unset.\n\nDetails: ${err instanceof Error ? err.message : String(err)}`,
        { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" } },
      );
    }
    return p.fetch(request, env, ctx);
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      Promise.all([
        runIndexing(env).catch((err) =>
          logIssue(env.UNVERIFIED_FILES, { category: "indexing-failed", tool: "background indexing", reason: `the hourly run failed: ${err instanceof Error ? err.message : "unknown"}` }),
        ),
        // Purging works on the KV store as a whole; any resource value will do.
        Promise.resolve()
          .then(() => (providers.values().next().value ?? buildProvider("https://purge.invalid/mcp")).purgeExpiredData(env))
          .catch(() => {}),
      ]),
    );
  },
} satisfies ExportedHandler<Env>;
