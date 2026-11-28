import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { authHandler, CONSENT_SCRIPT, CONSENT_SCRIPT_HASH } from "../src/auth/github.js";
import type { Env } from "../src/env.js";

const consent = {
  clientId: "c1",
  clientName: 'Evil <script>alert(1)</script>',
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
  redirectHost: "claude.ai",
  redirectIsLoopback: false,
  scope: [],
};

function env(): Env {
  return {
    OAUTH_PROVIDER: {
      parseAuthRequest: async () => ({}),
      describeConsent: async () => consent,
      beginConsent: async () => ({ handle: "h1", headers: new Headers({ "Set-Cookie": "__Host-oauth-consent-x=y; Path=/; Secure" }) }),
    },
  } as unknown as Env;
}

describe("consent page", () => {
  it("does not restrict form-action (it would block the redirect to GitHub after Allow)", async () => {
    const res = await authHandler.fetch!(new Request("https://mcp.example/authorize?x=1") as never, env(), {} as ExecutionContext);
    const csp = res.headers.get("Content-Security-Policy") ?? "";
    expect(csp).not.toMatch(/form-action/);
    expect(csp).toMatch(/frame-ancestors 'none'/);
    expect(csp).toMatch(/default-src 'none'/);
    expect(res.headers.get("Set-Cookie")).toMatch(/__Host-oauth-consent/);
  });

  it("escapes the client's self-chosen name", async () => {
    const res = await authHandler.fetch!(new Request("https://mcp.example/authorize") as never, env(), {} as ExecutionContext);
    const html = await res.text();
    expect(html).not.toContain("<script>alert(1)");
    expect(html).toContain("&#60;script&#62;");
  });

  it("allows only the consent script, by an up-to-date hash", async () => {
    const res = await authHandler.fetch!(new Request("https://mcp.example/authorize") as never, env(), {} as ExecutionContext);
    const html = await res.text();
    expect(CONSENT_SCRIPT_HASH).toBe(`sha256-${createHash("sha256").update(CONSENT_SCRIPT).digest("base64")}`);
    expect(res.headers.get("Content-Security-Policy")).toContain(`script-src '${CONSENT_SCRIPT_HASH}'`);
    expect(html).toContain(`<script>${CONSENT_SCRIPT}</script>`);
  });
});
