import fs from 'node:fs/promises';
import path from 'node:path';

type Rule = { en: string; ko: string; mode: 'keep' | 'translate' };

// Load all subfields. A late chapter can cover a field absent from the
// book's opening pages. Only matched terms go into a translation request.
export async function loadKoreanTerms(root: string) {
	const terms = new Map<string, Rule>();
	for await (const file of fs.glob('*/*/*.tsv', { cwd: root })) {
		const content = await fs.readFile(path.join(root, file), 'utf8');
		for (const line of content.split(/\r?\n/)) {
			if (!line.trim() || line.startsWith('#')) continue;
			const [en, ko, mode, extra] = line.split('\t');
			if (!en || !ko || extra !== undefined || mode !== (en === ko ? 'keep' : 'translate')
				|| terms.has(en.toLowerCase())) {
				throw new Error(`Invalid or duplicate Korean glossary entry in ${file}: ${en}`);
			}
			terms.set(en.toLowerCase(), { en, ko, mode });
		}
	}
	return terms;
}

export function koreanMatcher(terms: Map<string, Rule>, legacy: string[]) {
	if (!terms.size) return undefined;
	// Let a longer legacy expression (e.g. "genome project") pass intact
	// to the existing prompt instead of protecting just its first word.
	const keys = [...new Set([...terms.keys(), ...legacy])].sort((a, b) => b.length - a.length);
	const escaped = keys.map(key => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
	const pattern = new RegExp(
		String.raw`https?://\S+|\$\$[\s\S]*?\$\$|\$[^$\n]+\$|(?<![\p{L}\p{N}_-])(?:${escaped.join('|')})(?![\p{L}\p{N}_-])`, 'giu'
	);
	return (text: string) => {
		// Existing Markdown placeholders are numbered per page, not per chunk.
		let next = 0;
		for (const match of text.matchAll(/<x id="(\d+)"\/>/g)) next = Math.max(next, Number(match[1]) + 1);
		const replacements = new Map<string, string>();
		const hints: string[] = [];
		const masked = text.replace(pattern, word => {
			const rule = terms.get(word.toLowerCase());
			if (!rule) return word;
			const token = `<x id="${next++}"/>`;
			const display = rule.mode === 'keep' ? word : rule.ko;
			replacements.set(token, display);
			hints.push(`${token} = ${word} → ${display}`);
			return token;
		});
		if (!replacements.size) return undefined;
		return {
			masked,
			hint: '\nCopy each term tag exactly once. Choose Korean particles for its final spelling. Do not repeat its text.\n' + hints.join('\n'),
			restore: (output: string) => output.replace(/<x id="\d+"\/>/g, tag => replacements.get(tag) ?? tag)
		};
	};
}
