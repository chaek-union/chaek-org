import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, before, after } from 'node:test';
import { createServer } from 'vite';

const project = process.cwd();
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'chaek-'));
const id = 'genome-textbook';
const chapter = 'chapters/chapter10.md';
const root = path.join(temp, 'books', id, 'text');
const author = path.join(root, 'translations/ko', chapter);
const cache = path.join(temp, 'data/book-translations', id, 'ko', chapter);
const source = 'Compare long-read sequencing and Genome with `sequencing` and [link](sequencing).';
const fake = {
	'./llm': 'export const callLLM = messages => globalThis.translateStub(messages), isLLMAvailable = () => true',
	'./db/translation-logs': 'export const createTranslationLog = () => ({id: 1}), updateTranslationLog = () => {}',
	'./translation-events': 'export const translationEvents = { emitLog() {}, emitStatus() {} }',
	'./db/book-settings': 'export const getTranslationMode = async () => globalThis.translationMode ?? "auto"'
};
let server, api, glossary, readAuthorPage;
before(async () => {
	server = await createServer({
		root: project, configFile: false, appType: 'custom', server: { middlewareMode: true, watch: null, hmr: false },
		plugins: [{
			name: 'offline-translation', enforce: 'pre',
			resolveId: id => Object.hasOwn(fake, id) ? '\0' + id : null,
			load: id => id.startsWith('\0') ? fake[id.slice(1)] : null
		}]
	});
	process.chdir(temp);
	await fs.symlink(path.join(project, 'chaek-org-translation-glossary'), 'chaek-org-translation-glossary');
	await fs.mkdir(path.dirname(author), { recursive: true });
	await fs.mkdir(path.dirname(cache), { recursive: true });
	await fs.mkdir(path.join(root, 'chapters'));
	await fs.writeFile(path.join(root, '../book.json'), JSON.stringify({ root: 'text', variables: { n: '10' } }));
	await fs.writeFile(path.join(root, 'SUMMARY.md'), '* [Genome](chapters/chapter10.md)\n');
	await fs.writeFile(path.join(root, chapter), source);
	await fs.writeFile(path.join(root, 'README.md'), 'Genome');
	api = await server.ssrLoadModule('/src/lib/server/translate.ts');
	glossary = await server.ssrLoadModule('/src/lib/server/glossary.ts');
	({ readAuthorPage } = await server.ssrLoadModule('/src/lib/server/author-translation.ts'));
});
after(async () => {
	process.chdir(project);
	delete globalThis.translateStub;
	await server?.close();
	await fs.rm(temp, { recursive: true, force: true });
});

test('English source → author override → automatic fallback → original', async () => {
	const view = (locale = 'ko') => api.translatePage(id, chapter, source, locale);
	await fs.writeFile(cache, '자동 번역');
	await fs.writeFile(author, '# 제{{ book.n }}장');
	assert.deepEqual(await view(), { markdown: '# 제10장', translated: true, author: true });
	assert.equal((await view('en')).markdown, source);
	globalThis.translateStub = () => assert.fail('Author page should not be sent to the LLM');
	await api.preTranslateBook(id, 'ko');
	assert.equal(await fs.readFile(cache, 'utf8'), '자동 번역');
	await fs.writeFile(author, '  \n');
	assert.equal((await view()).markdown, '자동 번역');
	await fs.unlink(author);
	assert.equal((await view()).markdown, '자동 번역');
	await fs.unlink(cache);
	assert.deepEqual(await view(), { markdown: source, translated: false });
});

test('Translation files cannot escape the directory or override English', async () => {
	await fs.rm(author, { force: true });
	await fs.symlink(path.join(root, chapter), author);
	assert.equal(await readAuthorPage(root, chapter, 'ko'), null);
	await fs.unlink(author);
	assert.equal(await readAuthorPage(root, '../../' + chapter, 'ko'), null);
	await fs.writeFile(author, '한국어');
	assert.equal(await readAuthorPage(root, chapter, 'en'), null);
	await fs.unlink(author);
});

test('English terms use longest matches, respect legacy phrases and leave Korean sources alone', async () => {
	const { match, prompt } = await glossary.translationGlossary(id, 'en', 'ko');
	assert.doesNotMatch(prompt, /genome →/i);
	const input = 'Genome project, Genome, ultra-rare variant, rare variant, metagenome, $sequencing$, https://example.org/sequencing';
	const terms = match(input);
	assert.equal(terms.restore(terms.masked), input.replace('ultra-rare variant', '극희귀변이'));
	assert.equal(terms.masked.match(/<x /g).length, 3);
	const reverse = await glossary.translationGlossary(id, 'ko', 'en');
	assert.equal(reverse.match, undefined);
	assert.match(reverse.prompt, /유전체;지놈 → genome/);
});

test('Dropped placeholders trigger a retry and Markdown tokens round-trip', async () => {
	await fs.rm(author, { force: true });
	let calls = 0;
	globalThis.translateStub = ([system, user]) => {
		calls++;
		assert.match(system.content, /롱리드 시퀀싱/);
		return calls === 1 ? '누락' : user.content.replace('Compare', '비교');
	};
	await api.preTranslateBook(id, 'ko');
	assert.equal(calls, 2);
	assert.equal(await fs.readFile(cache, 'utf8'), source.replace('Compare', '비교').replace('long-read sequencing', '롱리드 시퀀싱'));
});

test('Short chunks are checked for invented structure and headings travel with their paragraph', async () => {
	await fs.rm(author, { force: true });
	const body = 'Sequencing reads are aligned to the reference genome before variants are called. '.repeat(20).trim();
	const page = `# Chapter\n\n${body}\n\n## Key Takeaways\n\n${body}`;
	await fs.writeFile(path.join(root, chapter), page);
	await fs.rm(cache, { force: true });
	await fs.rm(cache + '.paragraphs.json', { force: true });
	const chunks = [];
	let invented = 0;
	globalThis.translateStub = ([, user]) => {
		const text = user.content;
		chunks.push(text);
		// The first time the heading is sent, answer with an invented section
		if (text.includes('Key Takeaways') && invented++ === 0) return '## 핵심 요약\n\n'.repeat(50).trim();
		return text.replace(/<x id="\d+"\/>|[A-Za-z]+/g, w => w.startsWith('<') ? w : '번역');
	};
	await api.preTranslateBook(id, 'ko');
	const headingChunks = chunks.filter(c => c.includes('Key Takeaways'));
	assert.ok(headingChunks.length >= 2, 'the invented answer should be rejected and retried');
	for (const c of chunks) assert.ok(!/^\s*#{1,6} [^\n]*\s*$/.test(c), `heading sent alone: ${c}`);
	assert.ok(headingChunks.every(c => c.split('\n\n').length === 2), 'the heading should go out with its paragraph');
	const out = await fs.readFile(cache, 'utf8');
	assert.equal((out.match(/^## /gm) || []).length, 1);
	assert.ok(!out.includes('핵심 요약'));
	assert.equal(out.split('\n\n').length, 4);
	await fs.writeFile(path.join(root, chapter), source);
});

test('Translation mode: author only and original only', async () => {
	await fs.writeFile(path.join(root, chapter), source);
	await fs.writeFile(cache, '자동 번역');
	const view = () => api.translatePage(id, chapter, source, 'ko');
	try {
		globalThis.translationMode = 'author';
		assert.deepEqual(await view(), { markdown: source, translated: false }, 'no author page: original, not the machine translation');
		await fs.writeFile(author, '# 저자 번역');
		assert.deepEqual(await view(), { markdown: '# 저자 번역', translated: true, author: true });
		await fs.rm(cache);
		await fs.rm(cache + '.hash', { force: true });
		await fs.rm(author);
		globalThis.translateStub = ([, user]) => {
			assert.ok(!user.content.includes('Compare'), 'pages must not be machine-translated in author mode');
			return user.content.replace(/[A-Za-z]+/g, '번역');
		};
		await api.preTranslateBook(id, 'ko');
		await assert.rejects(fs.access(cache), 'no page cache in author mode');

		globalThis.translationMode = 'original';
		await fs.writeFile(author, '# 저자 번역');
		await fs.writeFile(cache, '자동 번역');
		assert.deepEqual(await view(), { markdown: source, translated: false });
		globalThis.translateStub = () => assert.fail('nothing is translated in original mode');
		assert.equal(await api.preTranslateBook(id, 'ko'), null);
		assert.equal(await api.translateText(id, 'Genome', 'ko', 'title'), 'Genome');
	} finally {
		delete globalThis.translationMode;
		await fs.rm(author, { force: true });
	}
});

test("The author's headings translate the book title and table of contents", async () => {
	const intro = 'part1/intro.md';
	await fs.mkdir(path.join(root, 'part1'), { recursive: true });
	await fs.mkdir(path.join(root, 'translations/ko/part1'), { recursive: true });
	await fs.writeFile(path.join(root, 'README.md'), '# Genome Book\n\ntext');
	await fs.writeFile(path.join(root, 'translations/ko/README.md'), '# 유전체 책\n\n본문');
	await fs.writeFile(path.join(root, chapter), '# Chapter 10. Genome\n\ntext');
	await fs.writeFile(author, '# 10장. 유전체\n\n본문');
	await fs.writeFile(path.join(root, intro), '# Part 1. Basics: Where It Starts\n\ntext');
	await fs.writeFile(path.join(root, 'translations/ko', intro), '# 1부. 기초: 시작점\n\n본문');
	const nav = [
		{ title: 'Part 1. Basics', isHeader: true, children: [{ title: 'Introduction', path: intro }] },
		{ title: 'Chapter 10. Genome', path: chapter },
		{ title: 'Unmatched', path: 'README.md' }
	];
	const navCache = path.join(temp, 'data/book-translations', id, 'ko', '_nav.json');
	await fs.writeFile(navCache, JSON.stringify([
		{ title: '제1부. 기초', isHeader: true, children: [{ title: '소개', path: intro }] },
		{ title: '제10장. 지놈', path: chapter },
		{ title: '기계 번역', path: 'README.md' }
	]));
	try {
		const shown = await api.translateNavigation(id, nav, 'ko');
		assert.equal(shown[0].title, '1부. 기초', 'part header from the page heading before the colon');
		assert.equal(shown[0].children[0].title, '소개', 'heading does not match the entry: machine translation stays');
		assert.equal(shown[1].title, '10장. 유전체');
		assert.equal(shown[2].title, '기계 번역');
		assert.equal(await api.translateText(id, 'Genome Book', 'ko', 'title'), '유전체 책');
		globalThis.translationMode = 'original';
		assert.equal((await api.translateNavigation(id, nav, 'ko'))[1].title, 'Chapter 10. Genome');
		assert.equal(await api.translateText(id, 'Genome Book', 'ko', 'title'), 'Genome Book');
	} finally {
		delete globalThis.translationMode;
		await fs.rm(author, { force: true });
		await fs.rm(navCache, { force: true });
		await fs.writeFile(path.join(root, 'README.md'), 'Genome');
		await fs.writeFile(path.join(root, chapter), source);
	}
});
