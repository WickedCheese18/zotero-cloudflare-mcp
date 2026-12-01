/**
 * Security wrapper around the upstream r2-webdav handler (src/webdav.ts).
 *
 * Changes from upstream (abersheeran/r2-webdav), see NOTICE:
 *  1. Fail closed: if USERNAME or PASSWORD is missing or empty, every request is refused.
 *  2. Only the /zotero/ folder can be changed. Everything else is read-only, DELETE of
 *     / or /zotero itself is refused, and COPY/MOVE destinations must be inside /zotero/.
 *  3. PROPFIND with "Depth: infinity" is refused (RFC 4918 allows this); Zotero uses Depth 1.
 *  4. Login check done here, tolerant of surrounding whitespace and of UTF-8 vs Latin-1
 *     encoding, with the reason for each refusal logged (never the password itself).
 *     Upstream then receives fixed internal credentials, since it compares headers exactly.
 */
import type { Env } from './webdav';

export type { Env };

/** Zotero always uses <WebDAV URL>/zotero/. */
export const ZOTERO_PREFIX = 'zotero/';

const READ_METHODS = new Set(['OPTIONS', 'GET', 'HEAD', 'PROPFIND']);
const MIN_PASSWORD_LENGTH = 16;

export function plain(status: number, body: string, headers: Record<string, string> = {}): Response {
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

/** Secrets pasted into the dashboard often carry a trailing newline or space. */
function clean(value: string | undefined): string {
	return (value ?? '').trim();
}

export function configProblem(env: Partial<Env>): string | null {
	if (!clean(env.USERNAME) || !clean(env.PASSWORD)) {
		return 'WebDAV is not configured: add USERNAME and PASSWORD as secrets in the Worker settings (Variables and Secrets).';
	}
	if (clean(env.PASSWORD).length < MIN_PASSWORD_LENGTH) {
		return `WebDAV PASSWORD is too short; use a random password of at least ${MIN_PASSWORD_LENGTH} characters.`;
	}
	if (!env.bucket) return 'WebDAV is not configured: the "bucket" R2 binding is missing.';
	return null;
}

/** Credentials upstream sees once this wrapper has authenticated the request. */
export const INTERNAL_USER = 'wrapper-authenticated';
export const INTERNAL_PASS = 'checked-in-src-index-ts';
export const INTERNAL_AUTH = `Basic ${btoa(`${INTERNAL_USER}:${INTERNAL_PASS}`)}`;

export interface AuthResult {
	ok: boolean;
	/** Why the login was refused (logged; never contains the password). */
	reason?: 'no-authorization-header' | 'not-basic-auth' | 'malformed-credentials' | 'username-mismatch' | 'password-mismatch';
	detail?: Record<string, unknown>;
}

async function sameText(a: string, b: string): Promise<boolean> {
	const enc = new TextEncoder();
	const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
	const u = new Uint8Array(x);
	const v = new Uint8Array(y);
	let diff = 0;
	for (let i = 0; i < u.length; i++) diff |= u[i]! ^ v[i]!;
	return diff === 0;
}

/** Decode Basic credentials; clients differ on UTF-8 vs Latin-1, so return both readings. */
function decodeBasic(token: string): string[] | null {
	let binary: string;
	try {
		binary = atob(token.trim());
	} catch {
		return null;
	}
	const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
	const readings = [binary]; // Latin-1
	try {
		readings.unshift(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
	} catch {
		/* not valid UTF-8 */
	}
	return [...new Set(readings)];
}

export async function checkLogin(header: string | null, env: Pick<Env, 'USERNAME' | 'PASSWORD'>): Promise<AuthResult> {
	if (!header) return { ok: false, reason: 'no-authorization-header' };
	const m = header.match(/^\s*basic\s+(\S+)\s*$/i);
	if (!m) return { ok: false, reason: 'not-basic-auth', detail: { scheme: header.trim().split(/\s+/)[0]?.slice(0, 20) } };
	const readings = decodeBasic(m[1]!);
	if (!readings) return { ok: false, reason: 'malformed-credentials' };
	const user = clean(env.USERNAME);
	const pass = clean(env.PASSWORD);
	let best: AuthResult = { ok: false, reason: 'malformed-credentials' };
	for (const text of readings) {
		const i = text.indexOf(':');
		if (i < 0) continue;
		const givenUser = text.slice(0, i).trim();
		const givenPass = text.slice(i + 1).trim();
		const userOk = await sameText(givenUser, user);
		const passOk = await sameText(givenPass, pass);
		if (userOk && passOk) return { ok: true };
		const result: AuthResult = userOk
			? {
					ok: false,
					reason: 'password-mismatch',
					detail: {
						givenLength: givenPass.length,
						expectedLength: pass.length,
						givenHasNonAscii: /[^\x20-\x7e]/.test(givenPass),
						rawHadSurroundingWhitespace: text.slice(i + 1) !== givenPass,
					},
				}
			: {
					ok: false,
					reason: 'username-mismatch',
					detail: {
						givenLength: givenUser.length,
						expectedLength: user.length,
						differsOnlyByCase: givenUser.toLowerCase() === user.toLowerCase(),
					},
				};
		if (best.reason === 'malformed-credentials' || result.reason === 'password-mismatch') best = result;
	}
	return best;
}

/**
 * Make sure the zotero/ folder exists, in the same form upstream's MKCOL creates it.
 * Zotero for iOS clears its saved login when Verify finds the folder missing, then sends
 * the MKCOL to create it without credentials, which any protected server refuses.
 * Creating the folder up front lets Verify pass on the first try. Checked once per isolate.
 */
let zoteroFolderKnown = false;

export async function ensureZoteroFolder(bucket: R2Bucket): Promise<'existed' | 'created'> {
	if (zoteroFolderKnown) return 'existed';
	const existing = await bucket.head('zotero');
	if (!existing) {
		await bucket.put('zotero', new Uint8Array(), { customMetadata: { resourcetype: '<collection />' } });
	}
	zoteroFolderKnown = true;
	return existing ? 'existed' : 'created';
}

/** For tests. */
export function resetZoteroFolderCache(): void {
	zoteroFolderKnown = false;
}

/** The wrapper's bindings beyond upstream's: the separate log bucket (zotero-unverified). */
export interface WrapperEnv extends Env {
	LOG_BUCKET?: R2Bucket;
}

/**
 * Record a refused or failed request: always in Workers Logs, and permanently in the separate
 * log bucket (webdav-log/<day>/<time>-<id>.json), except the routine first request of a login
 * challenge (no credentials sent yet), which every Zotero connection makes.
 * Returns the promise of the permanent write, for ctx.waitUntil.
 */
export function logRefusal(request: Request, status: number, info: Record<string, unknown>, bucket?: R2Bucket): Promise<void> {
	const url = new URL(request.url);
	const at = new Date().toISOString();
	const record = {
		at,
		source: 'webdav',
		status,
		method: request.method,
		path: url.pathname,
		client: (request.headers.get('User-Agent') ?? '').slice(0, 60),
		...info,
	};
	console.log(JSON.stringify({ event: 'webdav_refused', ...record }));
	if (!bucket || info.reason === 'no-authorization-header') return Promise.resolve();
	const key = `webdav-log/${at.slice(0, 10)}/${at.slice(11, 23).replace(/[:.]/g, '')}-${crypto.randomUUID().slice(0, 8)}.json`;
	return bucket
		.put(key, JSON.stringify(record, null, 2), { httpMetadata: { contentType: 'application/json' } })
		.then(() => undefined)
		.catch((err) => console.error('webdav log write failed:', err instanceof Error ? err.message : 'unknown'));
}
