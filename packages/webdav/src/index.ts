/**
 * Worker entry point: the security wrapper (src/guard.ts) in front of the upstream
 * r2-webdav handler (src/webdav.ts). Only the default handler is exported here,
 * since the Workers runtime may reject other named exports from the entry module.
 */
import { checkLogin, checkRequest, configProblem, ensureZoteroFolder, INTERNAL_AUTH, INTERNAL_PASS, INTERNAL_USER, logRefusal, plain } from './guard';
import upstream, { type Env } from './webdav';

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const problem = configProblem(env);
		if (problem) return plain(503, problem);

		// OPTIONS needs no login (as upstream); everything else is authenticated here first,
		// so unauthenticated callers learn nothing about the path rules.
		if (request.method !== 'OPTIONS') {
			const auth = await checkLogin(request.headers.get('Authorization'), env);
			if (!auth.ok) {
				// (A first request without credentials is also the normal start of a login challenge.)
				logRefusal(request, 401, { reason: auth.reason, ...auth.detail });
				return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="webdav", charset="UTF-8"' } });
			}
			const blocked = checkRequest(request);
			if (blocked) {
				logRefusal(request, blocked.status, { reason: 'path-rule' });
				return blocked;
			}
			// Only for logged-in, allowed requests, so strangers and refused requests never write.
			if ((await ensureZoteroFolder(env.bucket)) === 'created') console.log(JSON.stringify({ event: 'webdav_created_zotero_folder' }));
		}
		const forwarded = new Request(request);
		forwarded.headers.set('Authorization', INTERNAL_AUTH);
		return upstream.fetch(forwarded, { ...env, USERNAME: INTERNAL_USER, PASSWORD: INTERNAL_PASS }, ctx);
	},
};
