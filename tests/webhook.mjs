import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test, before, after } from 'node:test';
import { createServer } from 'vite';

// The handler with its SvelteKit-only imports stubbed: known books, builds and GitHub are fakes
const SECRET = 'test-secret';
const fake = {
	'$env/dynamic/private': `export const env = { GITHUB_WEBHOOK_SECRET: ${JSON.stringify(SECRET)} }`,
	'$lib/server/compiler': 'export const processBook = async (name) => { globalThis.built.push(name); return { success: true, message: "ok" }; }',
	'$lib/server/books': `export const isValidBookId = (id) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(id);
		export const bookExists = async (id) => globalThis.knownBooks.includes(id);`
};
let server, POST;
before(async () => {
	server = await createServer({
		root: process.cwd(), configFile: false, appType: 'custom', server: { middlewareMode: true, watch: null, hmr: false },
		plugins: [{
			name: 'offline-webhook', enforce: 'pre',
			resolveId: (id) => (Object.hasOwn(fake, id) ? '\0' + id : null),
			load: (id) => (id.startsWith('\0') ? fake[id.slice(1)] : null)
		}]
	});
	({ POST } = await server.ssrLoadModule('/src/routes/api/webhook/+server.ts'));
});
after(() => server?.close());

const SHA = 'a'.repeat(40);
async function push(repo, { ref = 'refs/heads/main', after = SHA, owner = 'chaek-union', event = 'push', sign = SECRET } = {}) {
	const body = JSON.stringify({ ref, after, repository: { name: repo, default_branch: 'main', owner: { login: owner } } });
	const request = new Request('http://local/api/webhook', {
		method: 'POST',
		body,
		headers: {
			'x-github-event': event,
			'x-hub-signature-256': 'sha256=' + createHmac('sha256', sign).update(body).digest('hex')
		}
	});
	const response = await POST({ request });
	return { status: response.status, body: await response.json() };
}

test('Only books are built: known books, or new repositories with book.json', async () => {
	globalThis.knownBooks = ['human-genetics'];
	const asked = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (url) => {
		asked.push(String(url));
		if (String(url).includes('/new-book/')) return new Response(null, { status: 200 });
		if (String(url).includes('/flaky/')) return new Response(null, { status: 503 });
		return new Response(null, { status: 404 });
	};
	try {
		globalThis.built = [];
		assert.equal((await push('human-genetics')).status, 200);
		assert.equal(asked.length, 0, 'a known book is not looked up');

		assert.equal((await push('new-book')).status, 200);
		assert.match(asked.at(-1), new RegExp(`/chaek-union/new-book/${SHA}/book\\.json$`));

		const tool = await push('chaek-org');
		assert.equal(tool.status, 200);
		assert.match(tool.body.message, /Not a book/);

		assert.equal((await push('flaky')).status, 502, 'GitHub trouble fails the delivery so it can be redelivered');

		assert.match((await push('human-genetics', { ref: 'refs/heads/draft' })).body.message, /default branch/);
		assert.match((await push('human-genetics', { after: '0'.repeat(40) })).body.message, /default branch/);
		assert.equal((await push('human-genetics', { event: 'ping' })).body.message, 'Event ignored');
		assert.equal((await push('human-genetics', { sign: 'wrong' })).status, 401);
		assert.equal((await push('elsewhere', { owner: 'someone' })).status, 200);

		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(globalThis.built, ['human-genetics', 'new-book']);
	} finally {
		globalThis.fetch = realFetch;
	}
});
