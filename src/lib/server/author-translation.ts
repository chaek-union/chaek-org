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
