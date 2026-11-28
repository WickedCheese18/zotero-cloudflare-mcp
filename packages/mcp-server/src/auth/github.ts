/**
 * Sign-in for MCP clients: consent page -> GitHub OAuth -> allow-list check.
 * Follows workers-oauth-provider's consent and upstream sign-in guides
 * (per-client consent before the GitHub redirect; browser-bound state).
 */
import {
  AuthorizationError,
  authorizationErrorRedirect,
  CimdFetchError,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { isAllowed, type Env, type Props } from "../env.js";

const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
const GITHUB_USER = "https://api.github.com/user";

export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1b1b1b;background:#fff}
@media (prefers-color-scheme:dark){body{color:#eee;background:#161616}}
.warn{border-left:4px solid #c80;padding:.25rem .75rem}
button{font:inherit;padding:.5rem 1.1rem;margin-right:.5rem;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
</style>`;

/**
 * After the first tap: ignore further submits, grey out the buttons and say what's happening.
 * (A second tap used to arrive after the one-time consent handle was spent and showed an error.)
 * Buttons are disabled only after the submission has captured which button was pressed.
 */
export const CONSENT_SCRIPT =
  'var f=document.querySelector("form"),sent=false;if(f)f.addEventListener("submit",function(e){if(sent){e.preventDefault();return}sent=true;setTimeout(function(){document.querySelectorAll("button").forEach(function(b){b.disabled=true})},0);var s=document.getElementById("status");if(s)s.textContent="Working\u2026"});';

/** CSP hash of CONSENT_SCRIPT (base64 SHA-256). A unit test keeps it in sync with the script. */
export const CONSENT_SCRIPT_HASH = "sha256-tOW9uBlONubAPxCbu8NE0ijFGvl6TcNAroQYN+EKx0M=";

function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  // No form-action directive: browsers apply it to the redirect after the form is
  // submitted, which blocks Allow (redirect to GitHub) and Deny (redirect to the client).
  // The only script allowed is CONSENT_SCRIPT, by hash.
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; script-src '${CONSENT_SCRIPT_HASH}'; style-src 'unsafe-inline'; frame-ancestors 'none'`,
  );
  headers.set("X-Frame-Options", "DENY");
  headers.set("Cache-Control", "no-store");
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title>${STYLE}${body}`, {
    status,
    headers,
  });
}

export function consentPage(details: ConsentDescription, handle: string): string {
  const name = escapeHtml(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  return `<h1>Allow ${name} to use your Zotero library?</h1>
<p>${origin} Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? '<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>' : ""}
<p>You will sign in with GitHub next. Only allow-listed GitHub accounts can finish.</p>
<form method="post">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
<p><button name="decision" value="approve">Allow</button><button name="decision" value="deny">Deny</button></p>
<p id="status" role="status"></p>
</form>
<script>${CONSENT_SCRIPT}</script>`;
}

async function sha256base64url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function randomVerifier(): string {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function renderError(err: unknown): Response {
  if (err instanceof AuthorizationError && err.redirectTo) return Response.redirect(err.redirectTo, 302);
  if (err instanceof AuthorizationError || err instanceof CimdFetchError) {
    const msg = err instanceof AuthorizationError ? err.description : "This app could not be verified.";
    return page("Sign-in problem", `<h1>Sign-in problem</h1><p>${escapeHtml(msg)}</p><p>Start connecting again from your app.</p>`, 400);
  }
  throw err;
}

export const authHandler: ExportedHandler<Env> = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const oauth = env.OAUTH_PROVIDER;
    try {
      if (url.pathname === "/authorize" && request.method === "GET") {
        const authRequest = await oauth.parseAuthRequest(request);
        const details = await oauth.describeConsent(authRequest);
        const consent = await oauth.beginConsent(authRequest);
        return page(`Authorize ${details.clientName}`, consentPage(details, consent.handle), 200, consent.headers);
      }

      if (url.pathname === "/authorize" && request.method === "POST") {
        const form = await request.formData();
        const handle = String(form.get("handle") ?? "");
        if (form.get("decision") !== "approve") {
          const denied = await oauth.denyConsent(request, handle);
          return new Response(null, { status: 302, headers: denied.headers });
        }
        const approved = await oauth.approveConsent(request, handle);
        const verifier = randomVerifier();
        const { state, headers } = await oauth.beginUpstream(approved.request, {
          data: { verifier },
          headers: approved.headers,
        });
        const gh = new URL(GITHUB_AUTHORIZE);
        gh.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
        gh.searchParams.set("redirect_uri", `${url.origin}/callback`);
        gh.searchParams.set("state", state);
        gh.searchParams.set("allow_signup", "false");
        gh.searchParams.set("code_challenge", await sha256base64url(verifier));
        gh.searchParams.set("code_challenge_method", "S256");
        // No scope: we only read the public profile to learn the username.
        headers.set("Location", gh.toString());
        return new Response(null, { status: 302, headers });
      }

      if (url.pathname === "/callback" && request.method === "GET") {
        const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(request);
        const code = url.searchParams.get("code");
        if (url.searchParams.get("error") || !code) {
          headers.set("Location", authorizationErrorRedirect(original, "access_denied"));
          return new Response(null, { status: 302, headers });
        }
        const tokenRes = await fetch(GITHUB_TOKEN, {
          method: "POST",
          headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: env.GITHUB_CLIENT_ID,
            client_secret: env.GITHUB_CLIENT_SECRET,
            code,
            redirect_uri: `${url.origin}/callback`,
            code_verifier: data.verifier,
          }),
        });
        const token = (await tokenRes.json().catch(() => ({}))) as { access_token?: string };
        if (!token.access_token) {
          return page("Sign-in failed", "<h1>GitHub sign-in failed</h1><p>Check GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET and the callback URL of your GitHub OAuth App.</p>", 502);
        }
        const userRes = await fetch(GITHUB_USER, {
          headers: { Authorization: `Bearer ${token.access_token}`, "User-Agent": "zotero-cloudflare-mcp", Accept: "application/vnd.github+json" },
        });
        const user = (await userRes.json().catch(() => ({}))) as { login?: string; name?: string | null };
        if (!user.login || !isAllowed(env, user.login)) {
          return page(
            "Not allowed",
            `<h1>Not allowed</h1><p>The GitHub account <strong>${escapeHtml(user.login ?? "unknown")}</strong> is not on this server's allow-list (ALLOWED_GITHUB_USERS).</p>`,
            403,
          );
        }
        const props: Props = { login: user.login, name: user.name ?? null };
        const { redirectTo } = await oauth.completeAuthorization({
          request: original,
          userId: user.login.toLowerCase(),
          metadata: { label: user.login },
          scope: original.scope,
          props,
        });
        headers.set("Location", redirectTo);
        return new Response(null, { status: 302, headers });
      }

      if (url.pathname === "/" && request.method === "GET") {
        return page(
          "Zotero MCP server",
          `<h1>Zotero MCP server</h1><p>This is a private MCP server. Add <code>${escapeHtml(url.origin)}/mcp</code> as a custom connector in Claude.</p>`,
        );
      }
      return new Response("Not found", { status: 404 });
    } catch (err) {
      return renderError(err);
    }
  },
};
