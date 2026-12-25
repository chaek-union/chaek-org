import fs from 'fs/promises';
import path from 'path';
import { createHash } from 'crypto';
import { simpleGit } from 'simple-git';
import { getBookRoot, parseSummary, getFilePaths } from './summary-parser';
import { processMarkdown } from './markdown-processor';
import { createTranslationLog, updateTranslationLog } from './db/translation-logs';
import { translationEvents } from './translation-events';
import { BOOKS_DIR, isValidBookId } from './books';
import { translationGlossary, type TranslationGlossary, invalidateGlossaryCache } from './glossary';
import { readAuthorPage, applyAuthorNavigation, authorBookTitle } from './author-translation';
import { callLLM, isLLMAvailable } from './llm';
import { getTranslationMode } from './db/book-settings';

const CACHE_DIR = path.join(process.cwd(), 'data', 'book-translations');

const bookLanguageCache = new Map<string, 'ko' | 'en'>();
const activeTranslations = new Map<string, AbortController>();

const LANG_NAMES: Record<string, string> = { ko: 'Korean', en: 'English' };

// ── Language detection ─────────────────────────────────────────────────────

export async function detectBookLanguage(bookId: string): Promise<'ko' | 'en'> {
	const cached = bookLanguageCache.get(bookId);
	if (cached) return cached;

	const langCachePath = path.join(CACHE_DIR, bookId, '.language');
	try {
		const lang = (await fs.readFile(langCachePath, 'utf-8')).trim();
		if (lang === 'ko' || lang === 'en') {
			bookLanguageCache.set(bookId, lang);
			return lang;
		}
	} catch { /* no cache */ }

	const bookRoot = await getBookRoot(bookId);
	const navigation = await parseSummary(bookId);
	const filePaths = getFilePaths(navigation);

	const samplesToRead = filePaths.slice(0, 5);
	let totalChars = 0;
	let hangulChars = 0;

	for (const filePath of samplesToRead) {
		try {
			const content = await fs.readFile(path.join(bookRoot, filePath), 'utf-8');
			const stripped = content
				.replace(/```[\s\S]*?```/g, '')
				.replace(/`[^`]+`/g, '')
				.replace(/https?:\/\/\S+/g, '')
				.replace(/[^a-zA-Z\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g, '');
			totalChars += stripped.length;
			hangulChars += (stripped.match(/[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g) || []).length;
		} catch { /* skip */ }
	}

	const lang: 'ko' | 'en' = totalChars > 0 && hangulChars / totalChars > 0.3 ? 'ko' : 'en';
	bookLanguageCache.set(bookId, lang);

	try {
		const dir = path.join(CACHE_DIR, bookId);
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(langCachePath, lang, 'utf-8');
	} catch { /* non-critical */ }

	return lang;
}

// ── Translation prompt ─────────────────────────────────────────────────────

// Korean textbook style, condensed from the chaek-union writing rules to what
// applies to translation. Kept short: it is sent with every chunk and the
// local model's context is small. Glossary terms take precedence.
const KOREAN_STYLE = `한국어 교재 문체 규칙 (뜻은 원문 그대로 두고 표현만 다듬는다. 용어집과 겹치면 용어집을 따른다):
- 문장은 평서형 해라체로 맺는다: ~다, ~했다, ~해 왔다, ~라 할 수 있다. 합니다체(~습니다)와 해요체(~요)는 쓰지 않는다. ~하였다 대신 ~했다를 쓴다.
- 번역체를 피한다: 무생물 주어 + 사역(…은 …을 가능하게 했다 → …하면서 …가 가능해졌다), 기관 주어의 능동 행위(HUPO가 마련한 → HUPO에서 마련된), 기계적인 "~중 하나이다", "~에 있어", "존재한다"(→ 있다), "역할을 수행하다", "~들" 남용.
- 낱말: 이용 → 활용, 견주다 → 비교하다, 명사+이어서/여서(이유) → ~이므로, 닮았다 → 닮아 있다.
- 관련된 짧은 문장이 끊겨 이어지면 ~며, ~고, ~으나, ~지만으로 자연스럽게 잇되, 원문의 내용을 빼거나 더하지 않는다.
- 영어 관용 비유(cornerstone, leap, fuel 등)는 직역하지 말고 사실대로 옮긴다(기반, 발전, 촉진).
- 표기: 효소 접미사 -ase는 -에이스(키네이스, 뉴클레이스, 프로테이스). 생명과학 용어는 2022 개정 교육과정 영어식 표기(마이토콘드리아, 라이보솜, 라이소좀, 라이보스, 뉴클레오타이드, 펩타이드, 사이토신).
- 괄호 영문 병기는 생명정보학·유전체학 전문 용어(방법, 도구, 데이터 유형, 모델, 분포)의 첫 등장에만 한다. 예: RNA 시퀀싱(RNA-seq). 일반 낱말(비편향적, 확률적 등)에는 병기하지 않는다.
- 문장 속 em 대시(—), --, 나열용 가운뎃점(·)을 쓰지 않는다(줄 전체가 ---인 마크다운 구분선은 그대로 둔다). 쉼표, 괄호, "즉", "와/과", "및"으로 바꾼다.
- ##, ### 제목에는 콜론을 쓰지 않고 하나의 명사구로 합친다(Hardy-Weinberg Equilibrium: Principles and Tests → Hardy-Weinberg 평형 원리와 검정). # 장 제목은 원문 형식을 유지한다.`;

// Bump when the translation prompt changes in a way that should not mix with
// earlier output on one page; part of every paragraph-cache key
const PROMPT_VERSION = 'ko-style-2026-12-25';

function buildTranslatePrompt(sourceLang: string, targetLang: string, isMarkdown: boolean, glossaryText = ''): string {
	const src = LANG_NAMES[sourceLang] || sourceLang;
	const tgt = LANG_NAMES[targetLang] || targetLang;

	const style = targetLang === 'ko'
		? '- Write natural, fluent academic Korean as found in a university textbook.\n- Write only in Hangul. Never use Chinese characters (漢字/汉字), not even for technical terms.\n- Quotations in languages other than English (e.g. German or Latin) may stay in the original language.\n' + KOREAN_STYLE
		: '- Write natural, fluent academic English as found in a university textbook. Do not leave any Korean words; romanize or translate Korean proper nouns.';

	if (isMarkdown) {
		return [
			`You are a professional translator of university textbooks. Translate the following Markdown from ${src} to ${tgt}.`,
			'Rules:',
			`- Translate EVERY sentence, heading, list item, table cell, blockquote, image caption and HTML text node into ${tgt}. Never leave a sentence in ${src}, never summarize, never skip a paragraph.`,
			'- Preserve ALL Markdown formatting exactly (headings, lists, bold, italic, tables, blockquotes, links, HTML tags and attributes)',
			'- Every <x id="N"/> tag is a placeholder for code, a URL, an image or a glossary term. Copy each one exactly once, unchanged, at the matching position. Do not add, drop, renumber or reformat them.',
			'- Keep code identifiers, gene/protein symbols, file names, commands, numbers and citations unchanged',
			'- Do not add, remove, or reorder any structural elements',
			style,
			'- Do not wrap the output in code fences, do not add notes or explanations',
			'- Output ONLY the translated Markdown, nothing else',
			glossaryText
		].join('\n');
	}

	return `You are a professional translator of university textbooks. Translate the following text from ${src} to ${tgt}. Translate it completely; do not leave any ${src} words except proper nouns, code or symbols. Do not add a trailing period/dot that was not in the original. Output ONLY the translation, nothing else.${glossaryText}`;
}

// ── Translation validation ─────────────────────────────────────────────────

const HANGUL_RE = /[가-힯ᄀ-ᇿ㄰-㆏]/g;
const LATIN_RE = /[A-Za-z]/g;
const HAN_RE = /[一-鿿]/g;
const PLACEHOLDER_RE = /<x id="\d+"\/>/g;
const ENGLISH_FUNCTION_WORDS_RE = /\b(the|and|of|to|is|are|was|were|in|that|with|for|this|by|as|it|be|from|which)\b/gi;
const QUOTED_RE = /"[^"\n]*"|“[^”\n]*”/g;
// Reference-list entries: "Smith et al.", "Ji, Y.", "Zhou & Troyanskaya", DOIs
const CITATION_RE = /et al\.|\bdoi\b|\b[A-Z][a-z]+,\s+[A-Z]\.|\b[A-Z][a-z]+ & [A-Z][a-z]+/;

function proseOnly(text: string): string {
	return text
		.replace(PLACEHOLDER_RE, ' ')
		// Only real tags: comparisons like "<40 kb ... >1 kb" are prose
		.replace(/<\/?[a-zA-Z][^<>\n]*>/g, ' ')
		.replace(/\$\$[\s\S]*?\$\$/g, ' ')
		.replace(/\$[^$\n]+\$/g, ' ')
		.replace(/https?:\/\/\S+/g, ' ')
		// Parenthesized terms are allowed to stay in the other language, e.g. 전사체(transcriptome)
		.replace(/\([^()\n]{0,80}\)/g, ' ');
}

/**
 * Check a translated chunk against its source. Returns a description of the
 * problem, or null if the translation looks complete.
 */
function validateTranslation(source: string, translated: string, sourceLang: string, targetLang: string): string | null {
	if (!translated.trim()) return 'the output was empty';

	const srcPlaceholders: string[] = (source.match(PLACEHOLDER_RE) || []).sort();
	const outPlaceholders: string[] = (translated.match(PLACEHOLDER_RE) || []).sort();
	// Mangled variants such as <x id="28"> or <x id="placeholder"/> would not be restored
	if ((translated.match(/<x\b[^>]*>/g) || []).length !== outPlaceholders.length) {
		return 'some placeholder tags were altered; copy each <x id="N"/> tag exactly as written';
	}
	if (srcPlaceholders.join() !== outPlaceholders.join()) {
		const missing = srcPlaceholders.filter(p => !outPlaceholders.includes(p));
		return missing.length > 0
			? `these placeholder tags are missing: ${missing.join(' ')}`
			: 'placeholder tags were duplicated or invented';
	}

	// Structure must match for every chunk, however short: a lone heading sent
	// by itself can come back as an invented section with hundreds of headings
	const srcParas = countParagraphs(source);
	const outParas = countParagraphs(translated);
	if (outParas !== srcParas) {
		return `the output has ${outParas} paragraphs but the source has ${srcParas}; keep exactly one translated paragraph per source paragraph and add nothing`;
	}
	const srcHeadings = countHeadings(source);
	const outHeadings = countHeadings(translated);
	if (outHeadings !== srcHeadings) {
		return `the output has ${outHeadings} Markdown headings but the source has ${srcHeadings}; translate only the given text and add nothing`;
	}

	const srcProse = proseOnly(source);
	const outProse = proseOnly(translated);
	const srcLetters = (srcProse.match(HANGUL_RE) || []).length + (srcProse.match(LATIN_RE) || []).length;

	// Upper length bound for every chunk. Short chunks (headings, captions) vary
	// a lot in ratio, so they get a fixed allowance on top of the ratio.
	const maxRatio = sourceLang === 'en' && targetLang === 'ko' ? 1.5 : 6;
	const srcLength = srcProse.trim().length;
	const outLength = outProse.trim().length;
	if (outLength > srcLength * maxRatio + (srcLetters < 200 ? SHORT_CHUNK_ALLOWANCE : 0)) {
		return 'the output is much longer than the source; content was added or repeated';
	}

	// Chunks that are almost all code/placeholders have nothing more to check
	if (srcLetters < 20) return null;

	// The chunk must be in the target language. Quoted examples and reference
	// entries legitimately stay in the original language, so only fail when a
	// large share of the chunk, or a whole long paragraph, was left as is.
	let totalLetters = 0;
	let untranslatedLetters = 0;
	for (const para of outProse.replace(QUOTED_RE, ' ').split(/\n\s*\n/)) {
		const hangul = (para.match(HANGUL_RE) || []).length;
		const latin = (para.match(LATIN_RE) || []).length;
		totalLetters += hangul + latin;
		if (hangul + latin < 30 || CITATION_RE.test(para)) continue;
		// Latin-script text only counts as untranslated if it reads as English
		// (quotes in German, Latin etc. may stay); a few Korean words can be
		// legitimate examples quoted in English text.
		const englishWords = (para.match(ENGLISH_FUNCTION_WORDS_RE) || []).length;
		const untranslated = targetLang === 'ko'
			? hangul < latin * 0.3 && englishWords >= 3
			: hangul > latin * 0.15;
		if (!untranslated) continue;
		if (hangul + latin >= 300) return `this paragraph was left untranslated: "${para.trim().slice(0, 120)}"`;
		untranslatedLetters += hangul + latin;
	}
	if (untranslatedLetters > totalLetters * 0.25) return 'a large part of the text was left untranslated';

	const srcHan = new Set(srcProse.match(HAN_RE) || []);
	const newHan = [...new Set(outProse.match(HAN_RE) || [])].filter(c => !srcHan.has(c));
	if (newHan.length > 0) {
		return `Chinese characters appeared in the output (${newHan.slice(0, 10).join('')}); write those words in ${targetLang === 'ko' ? 'Hangul' : 'English'}`;
	}

	// Lower length bound (Korean text is roughly 2-3x denser than English);
	// short chunks such as lone headings vary too much to judge
	if (srcLetters < 200) return null;
	const minRatio = sourceLang === 'en' && targetLang === 'ko' ? 0.2 : 1.0;
	if (outLength / Math.max(srcLength, 1) < minRatio) return 'the output is much shorter than the source; some content was dropped';

	return null;
}

// Extra characters a short chunk may grow by beyond the ratio, e.g. "## Summary" → "## 요약 및 핵심 정리"
const SHORT_CHUNK_ALLOWANCE = 60;
const HEADING_LINE_RE = /^ {0,3}#{1,6}[ \t]+\S/gm;
// A paragraph that is nothing but one ATX heading line
const HEADING_ONLY_RE = /^ {0,3}#{1,6}[ \t]+[^\n]*$/;

function countParagraphs(text: string): number {
	return text.split(/\n\s*\n/).filter(p => p.trim()).length;
}

function countHeadings(text: string): number {
	return (text.match(HEADING_LINE_RE) || []).length;
}

// Sampling temperature per attempt. The quantized model occasionally samples a
// token that is invalid UTF-8, which llama-server rejects with HTTP 500;
// another temperature usually avoids it.
const CHUNK_TEMPERATURES = [0.1, 0.4, 0.7, 0.4, 0.7];
// From this attempt on (or right after a Chinese-character leak), constrain
// sampling to valid characters other than CJK ideographs. Kept as a fallback
// because a blocked byte token is replaced by the next-best, possibly odd, syllable.
const GRAMMAR_FROM_ATTEMPT = 3;
const NO_HAN_GRAMMAR = 'root ::= [^\\u4E00-\\u9FFF]*';

async function translateSingle(text: string, sourceLang: string, targetLang: string, isMarkdown: boolean, glossary: TranslationGlossary, signal?: AbortSignal): Promise<string> {
	const terms = glossary.match?.(text);
	if (terms) {
		text = terms.masked;
		if (NO_PROSE_RE.test(text)) return terms.restore(text);
	}
	const prompt = buildTranslatePrompt(sourceLang, targetLang, isMarkdown, glossary.prompt) + (terms?.hint ?? '');
	const messages = [
		{ role: 'system' as const, content: prompt },
		{ role: 'user' as const, content: text }
	];
	// Reasoning eats the token budget and leaves the answer empty; translation
	// quality comes from the prompt and the validation loop instead.
	const options = { temperature: 0.1, maxTokens: 8192, thinking: 'off' as const, signal, background: true };

	if (!isMarkdown && !terms) return callLLM(messages, options);

	let lastProblem = '';
	let feedback = '';
	let hanLeaked = false;
	// The grammar would also forbid ideographs the source itself contains
	const grammarAllowed = !text.match(HAN_RE);
	for (const [attempt, temperature] of CHUNK_TEMPERATURES.entries()) {
		const grammar = grammarAllowed && (hanLeaked || attempt >= GRAMMAR_FROM_ATTEMPT) ? NO_HAN_GRAMMAR : undefined;
		let translated: string;
		try {
			translated = await callLLM(
				feedback
					? [...messages, { role: 'user' as const, content: `Your previous translation was rejected because ${feedback}. Translate the Markdown above again, completely and following every rule.` }]
					: messages,
				{ ...options, temperature, grammar }
			);
		} catch (err) {
			if (signal?.aborted || !(err instanceof Error) || !err.message.startsWith('LLM API error 5')) throw err;
			lastProblem = err.message;
			continue;
		}
		const problem = validateTranslation(text, translated, sourceLang, targetLang);
		if (!problem) return terms ? terms.restore(translated) : translated;
		lastProblem = feedback = problem;
		if (problem.startsWith('Chinese characters')) hanLeaked = true;
	}
	throw new Error(`Chunk failed after ${CHUNK_TEMPERATURES.length} attempts: ${lastProblem}`);
}

async function translateBatch(texts: string[], sourceLang: string, targetLang: string, glossary: TranslationGlossary, signal?: AbortSignal): Promise<string[]> {
	const results: string[] = [];
	for (let i = 0; i < texts.length; i++) {
		results.push(await translateSingle(texts[i], sourceLang, targetLang, false, glossary, signal));
	}
	return results;
}

// ── Markdown protection ────────────────────────────────────────────────────

function protectMarkdown(markdown: string): { text: string; restore: (translated: string) => string } {
	const protected_: string[] = [];

	function protect(content: string): string {
		const idx = protected_.length;
		protected_.push(content);
		// Use a single-line placeholder so chunking on \n\n never splits a protected block
		return `<x id="${idx}"/>`;
	}

	let result = markdown;
	result = result.replace(/(```[\s\S]*?```)/g, (_, block) => protect(block));
	result = result.replace(/(`[^`\n]+`)/g, (_, code) => protect(code));
	result = result.replace(/(!\[[^\]]*\]\([^)]+\))/g, (_, img) => protect(img));
	result = result.replace(/(\]\()([^)]+)(\))/g, (_, open, url, close) => `${open}${protect(url)}${close}`);
	// HTML whose content is not prose is protected whole; everywhere else only
	// the tags themselves are, so text inside <details>, tables etc. is translated
	result = result.replace(/<!--[\s\S]*?-->/g, (comment) => protect(comment));
	result = result.replace(/<(pre|script|style|code|svg|iframe|math)\b[\s\S]*?<\/\1>/gi, (block) => protect(block));
	// Skip <x .../> placeholders, which look like tags
	result = result.replace(/<\/?(?!x id=)[a-zA-Z][^<>]*>/g, (tag) => protect(tag));

	function restore(translated: string): string {
		// Protected blocks can contain earlier placeholders, so restore until stable
		let result = translated;
		for (let depth = 0; depth < 5 && /<x id="\d+"\/>/.test(result); depth++) {
			result = result.replace(/<x id="(\d+)"\/>/g, (_, idStr) => {
				const id = parseInt(idStr, 10);
				return id < protected_.length ? protected_[id] : '';
			});
		}
		return result;
	}

	return { text: result, restore };
}

function isHeadingOnly(paragraph: string): boolean {
	return HEADING_ONLY_RE.test(paragraph.trim());
}

/**
 * Group consecutive paragraphs (given by index) into chunks of at most
 * maxChunk characters. Headings at the end of a chunk move to the next one,
 * so a heading is always sent together with the paragraph it introduces
 * (a chunk may then exceed maxChunk, as a single long paragraph already can).
 */
function chunkParagraphs(paragraphs: string[], indices: number[], maxChunk: number): number[][] {
	const chunks: number[][] = [];
	let current: number[] = [];
	let length = 0;
	const lengthOf = (chunk: number[]) => chunk.reduce((sum, i, k) => sum + paragraphs[i].length + (k > 0 ? 2 : 0), 0);

	for (const i of indices) {
		const paraLength = paragraphs[i].length;
		if (current.length > 0 && length + paraLength + 2 > maxChunk) {
			let split = current.length;
			while (split > 0 && isHeadingOnly(paragraphs[current[split - 1]])) split--;
			// A chunk of nothing but headings stays whole and takes this paragraph too
			if (split > 0) {
				chunks.push(current.slice(0, split));
				current = current.slice(split);
				length = lengthOf(current);
			}
		}
		current.push(i);
		length += paraLength + (current.length > 1 ? 2 : 0);
	}
	if (current.length > 0) chunks.push(current);
	return chunks;
}

/**
 * Paragraph-level translation memory for one page: hash of a source paragraph
 * (as written, placeholders restored) → its translation. When a page changes,
 * only paragraphs without an entry go to the LLM.
 */
type ParagraphCache = Record<string, string>;

function paragraphKey(source: string, glossaryText: string): string {
	// The glossary steers wording, so a glossary change invalidates every entry
	return createHash('sha256').update(PROMPT_VERSION).update('\0').update(glossaryText).update('\0').update(source).digest('hex').slice(0, 32);
}

// Only placeholders or thematic breaks (---, ***): nothing for the model to translate
const NO_PROSE_RE = /^\s*(?:(?:<x id="\d+"\/>|(?:[-*_][ \t]*){3,})\s*)*$/;

async function translateMarkdownContent(
	markdown: string,
	sourceLang: string,
	targetLang: string,
	glossary: TranslationGlossary,
	signal?: AbortSignal,
	previous: ParagraphCache = {}
): Promise<{ markdown: string; paragraphs: ParagraphCache; reused: number; translated: number }> {
	const { text: protectedText, restore } = protectMarkdown(markdown);
	// Placeholders are single-line, so splitting on blank lines never cuts a code block
	const paragraphs = protectedText.split(/\n\n/);
	const output: (string | null)[] = new Array(paragraphs.length).fill(null);
	const next: ParagraphCache = {};
	const keys = paragraphs.map(p => paragraphKey(restore(p), glossary.cacheKey));
	const pending: number[] = [];
	let reused = 0;

	paragraphs.forEach((para, i) => {
		if (NO_PROSE_RE.test(para)) {
			// Only code, images or URLs: nothing to translate
			output[i] = restore(para);
		} else if (Object.prototype.hasOwnProperty.call(previous, keys[i])) {
			output[i] = next[keys[i]] = previous[keys[i]];
			reused++;
		} else {
			pending.push(i);
		}
	});

	// A changed heading whose following paragraph is cached would go out alone;
	// translate that paragraph again so the heading travels with it
	for (let k = 0; k < pending.length; k++) {
		const i = pending[k];
		const after = i + 1;
		if (!isHeadingOnly(paragraphs[i]) || after >= paragraphs.length || pending.includes(after)) continue;
		if (NO_PROSE_RE.test(paragraphs[after])) continue;
		output[after] = null;
		delete next[keys[after]];
		reused--;
		pending.splice(k + 1, 0, after);
	}

	// Translate the remaining paragraphs, keeping runs of neighbours together for context
	const runs: number[][] = [];
	for (const i of pending) {
		const run = runs[runs.length - 1];
		if (run && run[run.length - 1] === i - 1) run.push(i);
		else runs.push([i]);
	}
	for (const run of runs) {
		for (const chunk of chunkParagraphs(paragraphs, run, 1500)) {
			const source = chunk.map(i => paragraphs[i]).join('\n\n');
			const translated = await translateSingle(source, sourceLang, targetLang, true, glossary, signal);
			const outParas = translated.split(/\n\n/);
			const aligned = outParas.length === chunk.length && chunk.every((i, k) =>
				(paragraphs[i].match(PLACEHOLDER_RE) || []).join() === (outParas[k].match(PLACEHOLDER_RE) || []).join()
			);
			if (aligned) {
				chunk.forEach((i, k) => { output[i] = next[keys[i]] = restore(outParas[k]); });
			} else {
				// Paragraph boundaries moved; keep the chunk whole and don't remember it
				output[chunk[0]] = restore(translated);
			}
		}
	}

	return {
		markdown: output.filter((p): p is string => p !== null).join('\n\n'),
		paragraphs: next,
		reused,
		translated: pending.length
	};
}

// ── Cache helpers ──────────────────────────────────────────────────────────

function getTranslationCachePath(bookId: string, targetLang: string, pagePath: string): string {
	return path.join(CACHE_DIR, bookId, targetLang, pagePath);
}

function pageCacheExists(bookId: string, targetLang: string, pagePath: string): Promise<boolean> {
	return fs.access(getTranslationCachePath(bookId, targetLang, pagePath)).then(() => true).catch(() => false);
}

function getHashPath(bookId: string, targetLang: string, pagePath: string): string {
	return getTranslationCachePath(bookId, targetLang, pagePath) + '.hash';
}

async function getStoredHash(bookId: string, targetLang: string, pagePath: string): Promise<string | null> {
	try {
		return (await fs.readFile(getHashPath(bookId, targetLang, pagePath), 'utf-8')).trim();
	} catch {
		return null;
	}
}

async function saveHash(bookId: string, targetLang: string, pagePath: string, hash: string): Promise<void> {
	const hashPath = getHashPath(bookId, targetLang, pagePath);
	await fs.mkdir(path.dirname(hashPath), { recursive: true });
	await fs.writeFile(hashPath, hash, 'utf-8');
}

/**
 * Get git file hashes for all files in a book repo.
 * Returns a map of relative file path → git blob hash.
 */
async function getGitFileHashes(bookId: string): Promise<Map<string, string>> {
	const repoDir = path.join(BOOKS_DIR, bookId);
	const git = simpleGit(repoDir);
	const hashes = new Map<string, string>();

	try {
		// ls-tree -r HEAD gives: <mode> <type> <hash>\t<path>
		const result = await git.raw(['ls-tree', '-r', 'HEAD']);
		for (const line of result.trim().split('\n')) {
			if (!line) continue;
			const match = line.match(/^\d+\s+\w+\s+([a-f0-9]+)\t(.+)$/);
			if (match) {
				hashes.set(match[2], match[1]);
			}
		}
	} catch {
		// Not a git repo or no HEAD, return empty
	}

	return hashes;
}

/** Git blob hash of the book's SUMMARY.md, which lives under book.json's `root`. */
async function getSummaryHash(bookId: string, gitHashes: Map<string, string>): Promise<string | undefined> {
	const bookRootRelative = path.relative(path.join(BOOKS_DIR, bookId), await getBookRoot(bookId));
	return gitHashes.get(bookRootRelative ? path.join(bookRootRelative, 'SUMMARY.md') : 'SUMMARY.md');
}

/**
 * Check if a page needs re-translation by comparing git hashes.
 * Returns true if translation is needed (file changed or no cache).
 */
async function pageNeedsTranslation(
	bookId: string, targetLang: string, pagePath: string, currentHash: string | undefined
): Promise<boolean> {
	if (!currentHash) return true; // No git hash available, translate
	if (!await pageCacheExists(bookId, targetLang, pagePath)) return true; // No cache
	const storedHash = await getStoredHash(bookId, targetLang, pagePath);
	return storedHash !== currentHash; // Hash mismatch = content changed
}

// ── Public API (no live translation) ───────────────────────────────────────────

/**
 * Prefer an author page, then the existing machine cache, then the original.
 */
export async function translatePage(
	bookId: string,
	pagePath: string,
	markdown: string,
	targetLocale: 'ko' | 'en'
): Promise<{ markdown: string; translated: boolean; author?: boolean }> {
	const bookLang = await detectBookLanguage(bookId);
	if (bookLang === targetLocale) return { markdown, translated: false };
	const mode = await getTranslationMode(bookId);
	if (mode === 'original') return { markdown, translated: false };

	try {
		if (targetLocale === 'ko') {
			const bookRoot = await getBookRoot(bookId);
			const author = await readAuthorPage(bookRoot, pagePath, targetLocale);
			if (author) {
				const processed = await processMarkdown(bookId, author, { bookRoot });
				return { markdown: processed, translated: true, author: true };
			}
		}
	} catch {
		// A broken include in an author file must not hide the cached page.
	}
	if (mode === 'author') return { markdown, translated: false };
	try {
		const cached = await fs.readFile(getTranslationCachePath(bookId, targetLocale, pagePath), 'utf-8');
		return cached.trim() ? { markdown: cached, translated: true } : { markdown, translated: false };
	} catch {
		return { markdown, translated: false };
	}
}

/**
 * Read translated navigation from cache. Returns original if not cached.
 */
export async function translateNavigation(
	bookId: string,
	navigation: Array<{ title: string; path?: string; children?: any[]; isHeader?: boolean }>,
	targetLocale: 'ko' | 'en'
): Promise<typeof navigation> {
	const bookLang = await detectBookLanguage(bookId);
	if (bookLang === targetLocale) return navigation;
	if (await getTranslationMode(bookId) === 'original') return navigation;

	let translated = navigation;
	try {
		translated = JSON.parse(await fs.readFile(path.join(CACHE_DIR, bookId, targetLocale, '_nav.json'), 'utf-8'));
	} catch { /* no machine translation yet */ }
	// The author's own chapter headings win over the machine translation
	try {
		return await applyAuthorNavigation(await getBookRoot(bookId), navigation, translated, targetLocale);
	} catch {
		return translated;
	}
}

/**
 * Read translated text from cache. Returns original if not cached.
 */
export async function translateText(
	bookId: string,
	text: string,
	targetLocale: 'ko' | 'en',
	cacheKey: string
): Promise<string> {
	const bookLang = await detectBookLanguage(bookId);
	if (bookLang === targetLocale) return text;
	if (await getTranslationMode(bookId) === 'original') return text;

	if (cacheKey === 'title') {
		try {
			const author = await authorBookTitle(await getBookRoot(bookId), text, targetLocale);
			if (author) return author;
		} catch { /* fall back to the machine translation */ }
	}
	try {
		return await fs.readFile(path.join(CACHE_DIR, bookId, targetLocale, `_${cacheKey}.txt`), 'utf-8');
	} catch {
		return text;
	}
}

// ── Pre-translation (called during build or manual trigger only) ───────────

/**
 * Pre-translate an entire book: all pages, navigation titles, and book title.
 * Skips pages that are already cached. Logs progress to build_logs via SSE.
 * Returns the build log ID.
 */
export async function preTranslateBook(bookId: string, targetLocale: 'ko' | 'en', triggeredBy?: string): Promise<number | null> {
	const bookLang = await detectBookLanguage(bookId);
	if (bookLang === targetLocale) return null;
	// Original only: nothing is translated (existing caches are kept for a switch back)
	const mode = await getTranslationMode(bookId);
	if (mode === 'original') return null;

	const key = `${bookId}:${targetLocale}`;

	// Cancel any previous translation for this book (both locales)
	for (const [k, ctrl] of activeTranslations) {
		if (k.startsWith(`${bookId}:`)) {
			ctrl.abort();
		}
	}

	const abortController = new AbortController();
	activeTranslations.set(key, abortController);
	const signal = abortController.signal;

	const translationLog = await createTranslationLog(bookId, targetLocale, triggeredBy);
	const logId = translationLog.id;

	const log = (msg: string) => translationEvents.emitLog(logId, 'stdout', msg);
	const logErr = (msg: string) => translationEvents.emitLog(logId, 'stderr', msg);

	try {
		await log(`Pre-translating ${bookId}: ${bookLang} → ${targetLocale}`);
		await translationEvents.emitStatus(logId, 'running');

		const bookRoot = await getBookRoot(bookId);
		const navigation = await parseSummary(bookId);
		const filePaths = getFilePaths(navigation);

		// Load glossary for this book
		const glossary = await translationGlossary(bookId, bookLang, targetLocale);
		if (glossary.count > 0) {
			await log(`Loaded ${glossary.count} glossary term(s)`);
		}

		// Get git hashes for change detection
		const gitHashes = await getGitFileHashes(bookId);
		await log(`Found ${filePaths.length} pages, ${gitHashes.size} git-tracked files`);

		// 1. Navigation titles — always re-translate (SUMMARY.md may have changed)
		const navCachePath = path.join(CACHE_DIR, bookId, targetLocale, '_nav.json');
		const summaryHash = await getSummaryHash(bookId, gitHashes);
		// A matching hash alone is not enough: the cache file may have been deleted
		if (!await pageNeedsTranslation(bookId, targetLocale, '_nav.json', summaryHash)) {
			await log('Navigation titles: unchanged, skipping');
		} else {
			const titles: string[] = [];
			function collectTitles(items: typeof navigation) {
				for (const item of items) {
					if (item.title && item.title !== '__INTRODUCTION__') titles.push(item.title);
					if (item.children) collectTitles(item.children);
				}
			}
			collectTitles(navigation);

			// A navigation with no titles (e.g. only the introduction) is cached as is,
			// otherwise it would look missing on every check
			let translatedNav = navigation;
			if (titles.length > 0) {
				await log(`Translating ${titles.length} navigation titles...`);
				const translatedTitles = await translateBatch(titles, bookLang, targetLocale, glossary, signal);
				let idx = 0;
				function applyTitles(items: typeof navigation): typeof navigation {
					return items.map((item) => {
						const newItem = { ...item };
						if (item.title && item.title !== '__INTRODUCTION__' && idx < translatedTitles.length) {
							newItem.title = translatedTitles[idx].trim().replace(/\.$/, '');
							idx++;
						}
						if (item.children) newItem.children = applyTitles(item.children);
						return newItem;
					});
				}
				translatedNav = applyTitles(navigation);
			}
			await fs.mkdir(path.dirname(navCachePath), { recursive: true });
			await fs.writeFile(navCachePath, JSON.stringify(translatedNav), 'utf-8');
			if (summaryHash) await saveHash(bookId, targetLocale, '_nav.json', summaryHash);
			await log('Navigation titles: done');
		}

		// 2. Book title — re-translate if book.json changed
		const titleCachePath = path.join(CACHE_DIR, bookId, targetLocale, '_title.txt');
		const bookJsonHash = gitHashes.get('book.json');
		if (!await pageNeedsTranslation(bookId, targetLocale, '_title.txt', bookJsonHash)) {
			await log('Book title: unchanged, skipping');
		} else {
			try {
				const bookJsonPath = path.join(process.cwd(), 'books', bookId, 'book.json');
				const bookJson = JSON.parse(await fs.readFile(bookJsonPath, 'utf-8'));
				if (bookJson.title) {
					await log(`Translating book title: "${bookJson.title}"`);
					const translated = (await translateSingle(bookJson.title, bookLang, targetLocale, false, glossary, signal)).replace(/\.$/, '');
					await fs.mkdir(path.dirname(titleCachePath), { recursive: true });
					await fs.writeFile(titleCachePath, translated, 'utf-8');
					if (bookJsonHash) await saveHash(bookId, targetLocale, '_title.txt', bookJsonHash);
					await log(`Book title: "${translated}"`);
				}
			} catch { /* no book.json or no title */ }
		}

		// 3. All pages — only translate if git hash changed. Author-only books
		// show the original where there is no author translation.
		if (mode === 'author') {
			await log('Pages: author translations only, no machine translation');
			await updateTranslationLog(logId, 'success');
			await translationEvents.emitStatus(logId, 'success');
			return logId;
		}
		const MAX_RETRIES = 3;
		let pending = [...filePaths];
		const finalFailed: string[] = [];
		let completedCount = 0;
		let skippedCount = 0;

		// Resolve file paths relative to book root for git hash lookup
		const bookRootRelative = path.relative(path.join(BOOKS_DIR, bookId), bookRoot);

		for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
			const failedThisRound: string[] = [];

			for (const filePath of pending) {
				if (await readAuthorPage(bookRoot, filePath, targetLocale)) {
					skippedCount++;
					await log(`[${completedCount + skippedCount}/${filePaths.length}] ${filePath} (author translation)`);
					continue;
				}
				// Look up git hash for this file
				const gitPath = bookRootRelative ? path.join(bookRootRelative, filePath) : filePath;
				const currentHash = gitHashes.get(gitPath) || gitHashes.get(filePath);

				if (!await pageNeedsTranslation(bookId, targetLocale, filePath, currentHash)) {
					skippedCount++;
					await log(`[${completedCount + skippedCount}/${filePaths.length}] ${filePath} (unchanged)`);
					continue;
				}

				try {
					if (signal.aborted) throw new Error('Translation cancelled');
					const fullPath = path.join(bookRoot, filePath);
					let markdown = await fs.readFile(fullPath, 'utf-8');
					markdown = await processMarkdown(bookId, markdown, { bookRoot });
					const cachePath = getTranslationCachePath(bookId, targetLocale, filePath);
					const paragraphCachePath = cachePath + '.paragraphs.json';
					let previous: ParagraphCache = {};
					try {
						previous = JSON.parse(await fs.readFile(paragraphCachePath, 'utf-8'));
					} catch { /* first translation of this page */ }

					const result = await translateMarkdownContent(markdown, bookLang, targetLocale, glossary, signal, previous);

					await fs.mkdir(path.dirname(cachePath), { recursive: true });
					await fs.writeFile(cachePath, result.markdown, 'utf-8');
					await fs.writeFile(paragraphCachePath, JSON.stringify(result.paragraphs), 'utf-8');
					if (currentHash) await saveHash(bookId, targetLocale, filePath, currentHash);

					completedCount++;
					const detail = result.reused > 0 ? ` (${result.translated} paragraphs translated, ${result.reused} reused)` : '';
					await log(`[${completedCount + skippedCount}/${filePaths.length}] ${filePath}${detail}`);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					await logErr(`Attempt ${attempt}/${MAX_RETRIES} failed: ${filePath} — ${msg}`);
					failedThisRound.push(filePath);
				}
			}

			if (failedThisRound.length === 0) break;

			if (attempt < MAX_RETRIES) {
				const retryDelay = attempt * 2000;
				await log(`Retrying ${failedThisRound.length} failed pages in ${retryDelay / 1000}s...`);
				await new Promise(r => setTimeout(r, retryDelay));
				pending = failedThisRound;
			} else {
				finalFailed.push(...failedThisRound);
			}
		}

		if (finalFailed.length > 0) {
			await logErr(`${finalFailed.length} pages failed after ${MAX_RETRIES} retries: ${finalFailed.join(', ')}`);
			await updateTranslationLog(logId, 'failed');
			await translationEvents.emitStatus(logId, 'failed');
			throw new Error(`Translation incomplete: ${finalFailed.length} pages failed`);
		}

		await log(`Translation complete: ${completedCount} translated, ${skippedCount} unchanged`);
		await updateTranslationLog(logId, 'success');
		await translationEvents.emitStatus(logId, 'success');
		return logId;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		await logErr(`Translation failed: ${msg}`);
		try { await updateTranslationLog(logId, 'failed'); } catch { /* ignore */ }
		try { await translationEvents.emitStatus(logId, 'failed'); } catch { /* ignore */ }
		throw err;
	} finally {
		if (activeTranslations.get(key) === abortController) {
			activeTranslations.delete(key);
		}
	}
}

// ── Resuming interrupted translations ──────────────────────────────────────

/**
 * True if any part of the book's translation (navigation, title or a page) is
 * missing or stale. Uses the same checks as preTranslateBook, without the LLM.
 */
async function bookNeedsTranslation(bookId: string, targetLocale: 'ko' | 'en'): Promise<boolean> {
	const mode = await getTranslationMode(bookId);
	if (mode === 'original') return false;
	const gitHashes = await getGitFileHashes(bookId);

	if (await pageNeedsTranslation(bookId, targetLocale, '_nav.json', await getSummaryHash(bookId, gitHashes))) return true;

	try {
		const bookJson = JSON.parse(await fs.readFile(path.join(BOOKS_DIR, bookId, 'book.json'), 'utf-8'));
		if (bookJson.title && await pageNeedsTranslation(bookId, targetLocale, '_title.txt', gitHashes.get('book.json'))) {
			return true;
		}
	} catch { /* no book.json or no title */ }

	if (mode === 'author') return false;
	const bookRoot = await getBookRoot(bookId);
	const bookRootRelative = path.relative(path.join(BOOKS_DIR, bookId), bookRoot);
	for (const filePath of getFilePaths(await parseSummary(bookId))) {
		if (await readAuthorPage(bookRoot, filePath, targetLocale)) continue;
		const gitPath = bookRootRelative ? path.join(bookRootRelative, filePath) : filePath;
		const currentHash = gitHashes.get(gitPath) || gitHashes.get(filePath);
		if (await pageNeedsTranslation(bookId, targetLocale, filePath, currentHash)) return true;
	}
	return false;
}

/**
 * Translate whatever of one book is missing or stale, if anything (e.g.
 * after its translation mode changed). Returns the log ID, or null if the
 * book was already complete.
 */
export async function resumeBookTranslation(bookId: string): Promise<number | null> {
	const bookLang = await detectBookLanguage(bookId);
	const targetLocale = bookLang === 'ko' ? 'en' : 'ko';
	if (!await bookNeedsTranslation(bookId, targetLocale)) return null;
	return preTranslateBook(bookId, targetLocale);
}

let resumeRunning = false;

/**
 * Finish translations that were interrupted (server restart, LLM outage) or
 * never ran. Books are handled one at a time so the single-slot LLM is not
 * flooded; complete books are skipped without creating a translation log.
 */
export async function resumeIncompleteTranslations(): Promise<void> {
	if (resumeRunning) return;
	resumeRunning = true;
	try {
		let bookIds: string[];
		try {
			bookIds = (await fs.readdir(BOOKS_DIR, { withFileTypes: true }))
				.filter(entry => entry.isDirectory() && isValidBookId(entry.name))
				.map(entry => entry.name);
		} catch {
			return;
		}

		for (const bookId of bookIds) {
			// A translation already running for this book (e.g. from a webhook) wins
			if ([...activeTranslations.keys()].some(k => k.startsWith(`${bookId}:`))) continue;
			try {
				const bookLang = await detectBookLanguage(bookId);
				const targetLocale = bookLang === 'ko' ? 'en' : 'ko';
				if (!await bookNeedsTranslation(bookId, targetLocale)) continue;
				if (!await isLLMAvailable()) {
					console.log('[translate] LLM unavailable, postponing resume of incomplete translations');
					return;
				}
				console.log(`[translate] Resuming incomplete translation: ${bookId} → ${targetLocale}`);
				await preTranslateBook(bookId, targetLocale);
			} catch (err) {
				// Books without SUMMARY.md and failed runs end up here; the next pass retries
				console.error(`[translate] Resume failed for ${bookId}:`, err instanceof Error ? err.message : err);
			}
		}
	} finally {
		resumeRunning = false;
	}
}

/**
 * Cancel all active translations for a book.
 */
export function cancelBookTranslations(bookId: string): void {
	for (const [k, ctrl] of activeTranslations) {
		if (k.startsWith(`${bookId}:`)) {
			ctrl.abort();
		}
	}
}

/**
 * Re-translate a book in the background.
 * Git hash comparison ensures only changed pages are re-translated.
 */
export async function invalidateBookTranslations(bookId: string): Promise<void> {
	bookLanguageCache.delete(bookId);
	invalidateGlossaryCache(bookId);
	console.log(`[translate] Triggering re-translation for ${bookId} (git-based change detection)`);

	// Delete stale navigation and title caches so fresh (untranslated) data
	// is served until re-translation completes.
	// Their hash files go too, or the next run would see a matching hash and skip them.
	for (const lang of ['ko', 'en']) {
		for (const name of ['_nav.json', '_title.txt']) {
			const cachePath = path.join(CACHE_DIR, bookId, lang, name);
			await fs.unlink(cachePath).catch(() => {});
			await fs.unlink(cachePath + '.hash').catch(() => {});
		}
	}

	// Re-translate in background sequentially — unchanged pages will be skipped
	preTranslateBook(bookId, 'ko')
		.then(() => preTranslateBook(bookId, 'en'))
		.catch(console.error);
}
