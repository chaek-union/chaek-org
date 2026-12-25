import fs from 'node:fs/promises';
import path from 'node:path';

// Keep the original page URL and relative assets. Never copy an author's
// text to the machine cache: removing the file must restore the fallback.
export async function readAuthorPage(
	bookRoot: string, pagePath: string, targetLocale: 'ko' | 'en'
): Promise<string | null> {
	// Callers already skip same-language pages.
	if (targetLocale !== 'ko' || !pagePath.endsWith('.md') || path.isAbsolute(pagePath)) return null;
	const relative = path.normalize(pagePath);
	if (relative.split(path.sep)[0] === 'translations' || relative.startsWith('..' + path.sep)) return null;
	try {
		const root = await fs.realpath(bookRoot);
		const file = path.join(root, 'translations', 'ko', relative);
		// Reject symlinks in the translation path, including parent directories.
		if (!(await fs.lstat(file)).isFile() || await fs.realpath(file) !== file) return null;
		const text = await fs.readFile(file, 'utf8');
		return text.trim() ? text : null;
	} catch {
		return null;
	}
}

// ── Title and table of contents from the author's pages ─────────────────
// Authors translate pages, not SUMMARY.md or book.json, but each page's first
// heading is the author's own translation of its table-of-contents entry
// (and README.md's of the book title). Where the original heading matches the
// entry, the author's heading replaces the machine translation.

interface NavLike {
	title: string;
	path?: string;
	children?: NavLike[];
	isHeader?: boolean;
}

function firstHeading(markdown: string): string | null {
	const match = markdown.match(/^ {0,3}#[ \t]+(.+?)[ \t#]*$/m);
	if (!match) return null;
	return match[1]
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/[*_`]/g, '')
		.trim() || null;
}

function sameTitle(a: string, b: string): boolean {
	const norm = (t: string) => t.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
	return norm(a) === norm(b);
}

/**
 * The author's translation of `title`, taken from the heading of the page at
 * pagePath: the whole heading when the original heading is the title, or the
 * part before the first colon when the original reads "title: subtitle".
 */
async function headingTranslation(
	bookRoot: string,
	pagePath: string,
	title: string,
	targetLocale: 'ko' | 'en'
): Promise<string | null> {
	const author = await readAuthorPage(bookRoot, pagePath, targetLocale);
	if (!author) return null;
	let original: string;
	try {
		original = await fs.readFile(path.join(bookRoot, pagePath), 'utf8');
	} catch {
		return null;
	}
	const source = firstHeading(original);
	const translated = firstHeading(author);
	if (!source || !translated) return null;
	if (sameTitle(source, title)) return translated;
	const colon = source.indexOf(':');
	const authorColon = translated.indexOf(':');
	if (colon > 0 && authorColon > 0 && sameTitle(source.slice(0, colon), title)) {
		return translated.slice(0, authorColon).trim() || null;
	}
	return null;
}

// Per book: page loads ask for these on every request
const AUTHOR_TITLES_TTL_MS = 60_000;
const authorTitlesCache = new Map<string, { expires: number; value: Promise<Map<string, string>> }>();

/** Author translations of navigation titles, keyed by "path" or "header:index" */
function authorNavTitles(
	bookRoot: string,
	original: NavLike[],
	targetLocale: 'ko' | 'en'
): Promise<Map<string, string>> {
	const key = `${bookRoot}\0${targetLocale}`;
	const cached = authorTitlesCache.get(key);
	if (cached && cached.expires > Date.now()) return cached.value;
	const value = (async () => {
		const titles = new Map<string, string>();
		let headerIndex = 0;
		async function walk(items: NavLike[]) {
			for (const item of items) {
				if (item.isHeader) {
					const id = `header:${headerIndex++}`;
					// A part header is translated by the heading of a page in it
					for (const child of item.children ?? []) {
						if (!child.path) continue;
						const translated = await headingTranslation(bookRoot, child.path, item.title, targetLocale);
						if (translated) {
							titles.set(id, translated);
							break;
						}
					}
				} else if (item.path && item.title !== '__INTRODUCTION__') {
					const translated = await headingTranslation(bookRoot, item.path, item.title, targetLocale);
					if (translated) titles.set(item.path, translated);
				}
				if (item.children) await walk(item.children);
			}
		}
		await walk(original);
		return titles;
	})();
	authorTitlesCache.set(key, { expires: Date.now() + AUTHOR_TITLES_TTL_MS, value });
	return value;
}

/**
 * `translated` (the machine translation of `original`, same shape, or the
 * original itself) with every title the author translated replaced.
 */
export async function applyAuthorNavigation<T extends NavLike>(
	bookRoot: string,
	original: T[],
	translated: T[],
	targetLocale: 'ko' | 'en'
): Promise<T[]> {
	const titles = await authorNavTitles(bookRoot, original, targetLocale);
	if (titles.size === 0) return translated;
	// Pages are matched by path; part headers by their order, as counted above
	let headerIndex = 0;
	function apply(items: NavLike[]): any[] {
		return items.map((item) => {
			const next: NavLike = { ...item };
			const id = item.isHeader ? `header:${headerIndex++}` : item.path;
			const title = id ? titles.get(id) : undefined;
			if (title) next.title = title;
			if (item.children) next.children = apply(item.children);
			return next;
		});
	}
	return apply(translated) as T[];
}

/** The author's translation of the book title (README.md's heading), if any */
export async function authorBookTitle(
	bookRoot: string,
	bookTitle: string,
	targetLocale: 'ko' | 'en'
): Promise<string | null> {
	return headingTranslation(bookRoot, 'README.md', bookTitle, targetLocale);
}
