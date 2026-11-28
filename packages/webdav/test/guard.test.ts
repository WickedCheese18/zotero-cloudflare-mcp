import { describe, expect, it } from 'vitest';
import worker, { checkRequest, configProblem, insideZotero, safeKey } from '../src/index';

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
