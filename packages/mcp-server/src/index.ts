import { OAuthProvider, type OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { env as workerEnv } from "cloudflare:workers";
import { authHandler } from "./auth/github.js";
import { runIndexing } from "./cron.js";
import { isAllowed, type Env, type Props } from "./env.js";
import { createServer } from "./server.js";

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

let provider: OAuthProvider<Env> | undefined;
let providerError: string | undefined;

/** Built on first use so a missing MCP_RESOURCE gives a readable error instead of a crash at startup. */
function getProvider(env: Env): OAuthProvider<Env> | undefined {
  if (provider || providerError) return provider;
  try {
    provider = buildProvider((env.MCP_RESOURCE ?? "").trim());
  } catch (err) {
    providerError = err instanceof Error ? err.message : String(err);
  }
  return provider;
}

export default {
  fetch(request, env, ctx) {
    const p = getProvider(env);
    if (!p) {
      return new Response(
        `Setup needed: set MCP_RESOURCE in wrangler.jsonc to this server's URL plus /mcp ` +
          `(for example ${new URL(request.url).origin}/mcp), then deploy again.\n\nDetails: ${providerError}`,
        { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" } },
      );
    }
    return p.fetch(request, env, ctx);
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      Promise.all([
        runIndexing(env).catch((err) => console.error("indexing failed:", err instanceof Error ? err.message : "unknown")),
        getProvider(env)?.purgeExpiredData(env).catch(() => {}),
      ]),
    );
  },
} satisfies ExportedHandler<Env>;
