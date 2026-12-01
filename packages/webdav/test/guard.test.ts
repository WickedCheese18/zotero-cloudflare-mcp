import { describe, expect, it } from 'vitest';
import { checkLogin, checkRequest, configProblem, ensureZoteroFolder, insideZotero, resetZoteroFolderCache, safeKey } from '../src/guard';
import worker from '../src/index';

const PASSWORD = 'correct-horse-battery-staple';
const auth = (u = 'zotero', p = PASSWORD) => ({ Authorization: `Basic ${btoa(`${u}:${p}`)}` });

/** A bucket that fails the test if anything touches it. */
const untouchable = new Proxy(
	{},
	{
		get() {
			throw new Error('bucket must not be used for refused requests');
		},
	},
) as R2Bucket;

const env = (over: Record<string, unknown> = {}) => ({ USERNAME: 'zotero', PASSWORD, bucket: untouchable, ...over }) as never;
const ctx = {} as ExecutionContext;
const req = (method: string, path: string, headers: Record<string, string> = {}) =>
	new Request(`https://dav.example${path}`, { method, headers });

describe('fail closed', () => {
	it.each([
		['missing username', { USERNAME: undefined }],
		['missing password', { PASSWORD: undefined }],
		['empty password', { PASSWORD: '' }],
		['short password', { PASSWORD: 'short' }],
	])('refuses every request when %s', async (_name, over) => {
		// "undefined:undefined" must not authenticate.
		const res = await worker.fetch(req('DELETE', '/', { Authorization: `Basic ${btoa('undefined:undefined')}` }), env(over), ctx);
		expect(res.status).toBe(503);
		const opts = await worker.fetch(req('OPTIONS', '/'), env(over), ctx);
		expect(opts.status).toBe(503);
	});

	it('reports a missing bucket binding', () => {
		expect(configProblem({ USERNAME: 'a', PASSWORD }) ?? '').toMatch(/bucket/);
	});
});

describe('authentication', () => {
	it('rejects wrong credentials before path rules are revealed', async () => {
		const res = await worker.fetch(req('DELETE', '/', auth('zotero', 'wrong')), env(), ctx);
		expect(res.status).toBe(401);
	});
});

describe('path rules', () => {
	it.each([
		['DELETE', '/'],
		['DELETE', '/zotero'],
		['DELETE', '/zotero/'],
		['PUT', '/notes.txt'],
		['PUT', '/zotero'],
		['MKCOL', '/other/'],
		['PROPPATCH', '/'],
		['LOCK', '/x'],
	])('refuses %s %s', async (method, path) => {
		const res = await worker.fetch(req(method, path, auth()), env(), ctx);
		expect(res.status).toBe(403);
	});

	it('refuses PROPFIND with infinite depth (explicit or default)', () => {
		expect(checkRequest(req('PROPFIND', '/'))?.status).toBe(403);
		expect(checkRequest(req('PROPFIND', '/zotero/', { Depth: 'infinity' }))?.status).toBe(403);
		expect(checkRequest(req('PROPFIND', '/zotero/', { Depth: '1' }))).toBeNull();
	});

	it('allows Zotero operations inside /zotero/', () => {
		expect(checkRequest(req('PUT', '/zotero/ABCD1234.zip'))).toBeNull();
		expect(checkRequest(req('DELETE', '/zotero/ABCD1234.prop'))).toBeNull();
		expect(checkRequest(req('MKCOL', '/zotero/'))).toBeNull();
		expect(checkRequest(req('GET', '/zotero/ABCD1234.zip'))).toBeNull();
	});

	it('checks COPY/MOVE destinations', () => {
		const move = (dest?: string) => checkRequest(req('MOVE', '/zotero/A.zip', dest ? { Destination: dest } : {}));
		expect(move('https://dav.example/zotero/B.zip')).toBeNull();
		expect(move('/zotero/B.zip')).toBeNull();
		expect(move('https://dav.example/B.zip')?.status).toBe(403);
		expect(move('https://dav.example/zotero/')?.status).toBe(403);
		expect(move('https://other.example/zotero/B.zip')?.status).toBe(403);
		expect(move()?.status).toBe(400);
	});
});

describe('safeKey', () => {
	it('decodes normal paths like upstream', () => {
		expect(safeKey('/')).toBe('');
		expect(safeKey('/zotero/')).toBe('zotero');
		expect(safeKey('/zotero/My%20File.zip')).toBe('zotero/My File.zip');
	});

	it.each(['/zotero/..%2Fx', '/zotero/%2E%2E/x', '/zotero/./x', '/zotero//x', '/zotero/a%5Cb', '/zotero/%00', '/zotero/%E0%A4%A'])(
		'rejects %s',
		(p) => {
			expect(safeKey(p)).toBeNull();
		},
	);

	it('knows what is inside the zotero folder', () => {
		expect(insideZotero('zotero/A.zip')).toBe(true);
		expect(insideZotero('zotero')).toBe(false);
		expect(insideZotero('zoterox/A.zip')).toBe(false);
	});
});

describe('login check', () => {
	const basic = (u: string, p: string) => `Basic ${Buffer.from(`${u}:${p}`, 'utf8').toString('base64')}`;
	const env2 = (over: Record<string, string> = {}) => ({ USERNAME: 'zotero', PASSWORD, ...over });

	it('accepts the right credentials', async () => {
		expect((await checkLogin(basic('zotero', PASSWORD), env2())).ok).toBe(true);
	});

	it('ignores whitespace and line breaks pasted around stored or entered values', async () => {
		expect((await checkLogin(basic('zotero', PASSWORD), env2({ USERNAME: 'zotero\n', PASSWORD: ` ${PASSWORD}\n` }))).ok).toBe(true);
		expect((await checkLogin(basic(' zotero', `${PASSWORD} `), env2())).ok).toBe(true);
	});

	it('accepts non-ASCII passwords sent as UTF-8 or Latin-1', async () => {
		const pw = 'pässwörd-with-ümlauts-123';
		expect((await checkLogin(basic('zotero', pw), env2({ PASSWORD: pw }))).ok).toBe(true);
		const latin1 = `Basic ${Buffer.from(`zotero:${pw}`, 'latin1').toString('base64')}`;
		expect((await checkLogin(latin1, env2({ PASSWORD: pw }))).ok).toBe(true);
	});

	it('explains refusals without revealing the password', async () => {
		const r1 = await checkLogin(basic('Zotero', PASSWORD), env2());
		expect(r1).toMatchObject({ reason: 'username-mismatch', detail: { differsOnlyByCase: true } });
		const r2 = await checkLogin(basic('zotero', 'wrong'), env2());
		expect(r2).toMatchObject({ reason: 'password-mismatch', detail: { givenLength: 5, expectedLength: PASSWORD.length } });
		expect(JSON.stringify(r2)).not.toContain(PASSWORD);
		expect((await checkLogin(null, env2())).reason).toBe('no-authorization-header');
		expect((await checkLogin('Bearer abc', env2())).reason).toBe('not-basic-auth');
		expect((await checkLogin('basic %%%', env2())).reason).toBe('malformed-credentials');
	});

	it('passes authenticated requests to upstream, which accepts them', async () => {
		const bucket = { get: async () => null, head: async () => null, put: async () => {} } as unknown as R2Bucket;
		const res = await worker.fetch(
			req('GET', '/zotero/MISSING1.zip', { Authorization: basic('zotero', PASSWORD) }),
			env({ bucket, USERNAME: 'zotero\n' }),
			ctx,
		);
		expect(res.status).toBe(404); // reached upstream (not 401)
	});
});

describe('zotero folder', () => {
	const basicOk = { Authorization: `Basic ${btoa(`zotero:${PASSWORD}`)}` };

	function memoryBucket() {
		const objects = new Map<string, { customMetadata?: Record<string, string> }>();
		const puts: string[] = [];
		const bucket = {
			async head(key: string) {
				if (!objects.has(key)) return null;
				return {
					key,
					size: 0,
					etag: 'e',
					httpEtag: '"e"',
					uploaded: new Date(0),
					httpMetadata: {},
					customMetadata: objects.get(key)!.customMetadata,
				};
			},
			async put(key: string, _v: unknown, opts?: { customMetadata?: Record<string, string> }) {
				puts.push(key);
				objects.set(key, { customMetadata: opts?.customMetadata });
			},
			async get() {
				return null;
			},
			async list() {
				return { objects: [], truncated: false };
			},
		} as unknown as R2Bucket;
		return { bucket, objects, puts };
	}

	it('is created after the first successful login, never for strangers', async () => {
		resetZoteroFolderCache();
		const { bucket, objects, puts } = memoryBucket();
		await worker.fetch(req('PROPFIND', '/zotero/', { Depth: '0' }), env({ bucket }), ctx); // no login
		expect(puts).toEqual([]);
		const res = await worker.fetch(req('PROPFIND', '/zotero/', { Depth: '0', ...basicOk }), env({ bucket }), ctx);
		expect(res.status).toBe(207); // Verify sees the folder straight away
		expect(objects.get('zotero')?.customMetadata).toEqual({ resourcetype: '<collection />' });
		await worker.fetch(req('PROPFIND', '/zotero/', { Depth: '0', ...basicOk }), env({ bucket }), ctx);
		expect(puts).toEqual(['zotero']); // only once
	});

	it('leaves an existing folder alone', async () => {
		resetZoteroFolderCache();
		const { bucket, objects, puts } = memoryBucket();
		objects.set('zotero', { customMetadata: { resourcetype: '<collection />' } });
		expect(await ensureZoteroFolder(bucket)).toBe('existed');
		expect(puts).toEqual([]);
	});
});

describe('permanent WebDAV log (webdav-log/ in the separate bucket)', () => {
	function logCtx() {
		const pending: Promise<unknown>[] = [];
		const written = new Map<string, string>();
		const bucket = { put: async (k: string, v: string) => void written.set(k, v) } as unknown as R2Bucket;
		const c = { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext;
		return { c, bucket, written, settle: () => Promise.all(pending) };
	}

	it('records wrong passwords and blocked actions, not the routine first request', async () => {
		const { c, bucket, written, settle } = logCtx();
		const e = env({ LOG_BUCKET: bucket });
		await worker.fetch(req('PROPFIND', '/zotero/', { Depth: '1' }), e, c); // no credentials yet: routine
		await worker.fetch(req('PROPFIND', '/zotero/', { Depth: '1', ...auth('zotero', 'wrong-password') }), e, c);
		await worker.fetch(req('DELETE', '/', auth()), e, c);
		await settle();
		const recs = [...written.entries()].map(([k, v]) => ({ k, ...JSON.parse(v) }));
		expect(recs.map((r) => r.reason).sort()).toEqual(['password-mismatch', 'path-rule']);
		expect(recs.every((r) => r.k.startsWith('webdav-log/') && r.source === 'webdav')).toBe(true);
		expect(JSON.stringify(recs)).not.toContain(PASSWORD);
		expect(JSON.stringify(recs)).not.toContain('wrong-password');
	});

	it('records a missing configuration', async () => {
		const { c, bucket, written, settle } = logCtx();
		await worker.fetch(req('GET', '/zotero/x'), env({ PASSWORD: undefined, LOG_BUCKET: bucket }), c);
		await settle();
		expect(JSON.parse([...written.values()][0]!)).toMatchObject({ status: 503, reason: 'not-configured' });
	});
});
