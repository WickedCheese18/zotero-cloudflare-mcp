/**
 * Per-request facts the MCP tools need but the stateless handler does not pass to them.
 * The Worker serves one hostname, so the origin is the same for every request; it is
 * recorded from the incoming request (or MCP_RESOURCE) before the MCP handler runs.
 */
import { getMcpAuthContext } from "agents/mcp/server";

let origin = "";

export function setRequestOrigin(value: string): void {
  origin = value;
}

export function requestOrigin(): string {
  return origin;
}

/** GitHub login of the signed-in user (from the OAuth grant's props), if available. */
export function signedInLogin(): string | undefined {
  try {
    const login = (getMcpAuthContext()?.props as { login?: unknown } | undefined)?.login;
    return typeof login === "string" ? login : undefined;
  } catch {
    return undefined;
  }
}
