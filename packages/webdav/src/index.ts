/**
 * Security wrapper around the upstream r2-webdav handler (src/webdav.ts).
 *
 * Changes from upstream (abersheeran/r2-webdav), see NOTICE:
 *  1. Fail closed: if USERNAME or PASSWORD is missing or empty, every request is refused.
 *  2. Only the /zotero/ folder can be changed. Everything else is read-only, DELETE of
 *     / or /zotero itself is refused, and COPY/MOVE destinations must be inside /zotero/.
 *  3. PROPFIND with "Depth: infinity" is refused (RFC 4918 allows this); Zotero uses Depth 1.
 */
import upstream, { type Env } from './webdav';

export type { Env };

/** Zotero always uses <WebDAV URL>/zotero/. */
export const ZOTERO_PREFIX = 'zotero/';

const READ_METHODS = new Set(['OPTIONS', 'GET', 'HEAD', 'PROPFIND']);
const MIN_PASSWORD_LENGTH = 16;

function plain(status: number, body: string, headers: Record<string, string> = {}): Response {
	return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } });
}

/**
 * Decode a URL path the same way upstream does, but reject anything ambiguous:
 * encoded slashes, backslashes, "." / ".." segments, empty inner segments, NUL bytes.
 * Returns the bucket key ('' for the root), or null if the path is unsafe.
 */
export function safeKey(pathname: string): string | null {
	let raw = pathname.slice(1);
	if (raw.endsWith('/')) raw = raw.slice(0, -1);
	if (raw === '') return '';
	const segments: string[] = [];
	for (const seg of raw.split('/')) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(seg);
		} catch {
			return null;
		}
		if (decoded === '' || decoded === '.' || decoded === '..') return null;
		if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\u0000')) return null;
		segments.push(decoded);
	}
	return segments.join('/');
}

/** True for keys strictly inside the zotero folder (not the folder itself). */
export function insideZotero(key: string): boolean {
	return key.startsWith(ZOTERO_PREFIX) && key.length > ZOTERO_PREFIX.length;
}

export function checkRequest(request: Request): Response | null {
	const url = new URL(request.url);
	const key = safeKey(url.pathname);
	if (key === null) return plain(400, 'Invalid path');
	const method = request.method.toUpperCase();

	if (method === 'PROPFIND' && (request.headers.get('Depth') ?? 'infinity').toLowerCase() === 'infinity') {
		return new Response(
			'<?xml version="1.0" encoding="utf-8"?><error xmlns="DAV:"><propfind-finite-depth/></error>',
			{ status: 403, headers: { 'Content-Type': 'application/xml; charset=utf-8' } },
		);
	}
	if (READ_METHODS.has(method)) return null;

	// Zotero creates the folder once with MKCOL /zotero/.
	if (method === 'MKCOL' && key === 'zotero') return null;

	if (!insideZotero(key)) {
		return plain(403, 'Only files inside /zotero/ can be changed on this server');
	}
	if (method === 'COPY' || method === 'MOVE') {
		const destination = request.headers.get('Destination');
		if (!destination) return plain(400, 'Missing Destination header');
		let destUrl: URL;
		try {
			destUrl = new URL(destination, request.url);
		} catch {
			return plain(400, 'Invalid Destination header');
		}
		const destKey = destUrl.host === url.host ? safeKey(destUrl.pathname) : null;
		if (destKey === null || !insideZotero(destKey)) {
			return plain(403, 'Destination must be inside /zotero/ on this server');
		}
	}
	return null;
}

export function configProblem(env: Partial<Env>): string | null {
	if (!env.USERNAME || !env.PASSWORD) {
		return 'WebDAV is not configured: set the USERNAME and PASSWORD secrets (npx wrangler secret put PASSWORD).';
	}
	if (env.PASSWORD.length < MIN_PASSWORD_LENGTH) {
		return `WebDAV PASSWORD is too short; use a random password of at least ${MIN_PASSWORD_LENGTH} characters.`;
	}
	if (!env.bucket) return 'WebDAV is not configured: the "bucket" R2 binding is missing.';
	return null;
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const problem = configProblem(env);
		if (problem) return plain(503, problem);

		// Authenticate first (upstream does this, except for OPTIONS), then apply path rules.
		const blocked = request.method === 'OPTIONS' ? null : await authorizedThen(request, env, () => checkRequest(request));
		if (blocked) return blocked;
		return upstream.fetch(request, env, ctx);
	},
};

/** Run `check` only for authenticated requests, so unauthenticated callers learn nothing about path rules. */
async function authorizedThen(request: Request, env: Env, check: () => Response | null): Promise<Response | null> {
	const header = request.headers.get('Authorization') ?? '';
	const expected = `Basic ${btoa(`${env.USERNAME}:${env.PASSWORD}`)}`;
	const enc = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest('SHA-256', enc.encode(header)),
		crypto.subtle.digest('SHA-256', enc.encode(expected)),
	]);
	const x = new Uint8Array(a);
	const y = new Uint8Array(b);
	let diff = 0;
	for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
	if (diff !== 0) {
		return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="webdav"' } });
	}
	return check();
}
