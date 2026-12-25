import { error } from "@sveltejs/kit";
import { getBookMetadata, safeJoin } from "$lib/server/books";
import { getBookAccess } from "$lib/server/book-access";
import { parseSummary, getBookRoot } from "$lib/server/summary-parser";
import { processMarkdown } from "$lib/server/markdown-processor";
import { translatePage, translateNavigation, translateText } from "$lib/server/translate";
import type { PageServerLoad } from "./$types";
import fs from "fs/promises";
import path from "path";
import { compile } from "mdsvex";
import hljs from "highlight.js";
import remarkGfm from "remark-gfm";
import remarkFootnotes from "remark-footnotes";
import rehypeSlug from "rehype-slug";
import rehypeAutolinkHeadings from "rehype-autolink-headings";

type CompileOptions = NonNullable<Parameters<typeof compile>[1]>;

// mdsvex 0.12 types plugins against an older unified API than the plugins we
// use; they are compatible at runtime, so cast at this boundary.
const remarkPlugins = [
    remarkGfm,
    [remarkFootnotes, { inlineNotes: true }],
] as unknown as CompileOptions["remarkPlugins"];
const rehypePlugins = [
    rehypeSlug,
    [rehypeAutolinkHeadings, { behavior: "wrap" }],
] as unknown as CompileOptions["rehypePlugins"];

export const load: PageServerLoad = async ({ params, cookies, locals }) => {
    const book = await getBookMetadata(params.bookId);

    if (!book) {
        throw error(404, "교재를 찾을 수 없습니다");
    }

    // Hidden books are only readable by signed-in members
    if ((await getBookAccess(params.bookId, locals)) === "denied") {
        throw error(401, "로그인한 멤버만 볼 수 있는 교재입니다");
    }

    // Parse SUMMARY.md to get navigation
    let navigation = await parseSummary(params.bookId);

    // Get book root directory
    const bookRoot = await getBookRoot(params.bookId);

    // Get the page path from URL path parameter, default to README.md
    let pagePath = params.path || "README.md";

    // Add .md extension if not present
    if (!pagePath.endsWith(".md")) {
        pagePath = pagePath + ".md";
    }

    const filePath = safeJoin(bookRoot, pagePath);
    if (!filePath) {
        throw error(404, "Page not found");
    }

    let htmlContent = "";
    let isTranslated = false;
    let authorTranslated = false;

    try {
        // Read the markdown file
        let markdown = await fs.readFile(filePath, "utf-8");

        // Process markdown: replace variables, anchors, and includes
        markdown = await processMarkdown(params.bookId, markdown, { bookRoot });
        const userLocale = cookies.get('locale') as 'ko' | 'en' | undefined;
        if (userLocale === 'ko' || userLocale === 'en') {
            const [translated, translatedNav, translatedTitle] = await Promise.all([
                translatePage(params.bookId, pagePath, markdown, userLocale),
                translateNavigation(params.bookId, navigation, userLocale),
                translateText(params.bookId, book.name, userLocale, 'title')
            ]);
            markdown = translated.markdown;
            isTranslated = translated.translated;
            authorTranslated = !!translated.author;
            navigation = translatedNav;
            book.name = translatedTitle;
        }

        // Compile markdown to HTML using mdsvex
        const result = await compile(markdown, {
            remarkPlugins,
            rehypePlugins,
            highlight: {
                highlighter: (code: string, lang: string | null | undefined) => {
                    if (lang && hljs.getLanguage(lang)) {
                        const highlighted = hljs.highlight(code, { language: lang }).value;
                        return `<pre class="code-block"><code class="hljs language-${lang}">${highlighted}</code></pre>`;
                    }
                    const escaped = code
                        .replace(/&/g, '&amp;')
                        .replace(/</g, '&lt;')
                        .replace(/>/g, '&gt;');
                    return `<pre class="code-block"><code>${escaped}</code></pre>`;
                }
            },
        });

        if (result && result.code) {
            // Extract the HTML content from the compiled Svelte component
            // mdsvex compiles to Svelte component code with {@html `...`} blocks
            // We need to replace these with actual HTML content

            htmlContent = result.code;

            // Replace {@html `...`} blocks with the actual HTML content
            htmlContent = htmlContent.replace(
                /\{@html `([^`]*(?:\\.[^`]*)*)`\}/g,
                (match, content) => {
                    // Unescape template literal escapes
                    return content
                        .replace(/\\`/g, "`")
                        .replace(/\\\$/g, "$")
                        .replace(/\\n/g, "\n")
                        .replace(/\\r/g, "\r")
                        .replace(/\\t/g, "\t")
                        .replace(/\\\\/g, "\\");
                },
            );

            // Rewrite relative paths to be absolute URLs with /books/{bookId}/ prefix
            // Get the directory of the current page
            const pageDir = path.dirname(pagePath);

            // Replace relative image paths
            htmlContent = htmlContent.replace(
                /(<img[^>]+src=["'])([^"']+)(["'][^>]*>)/g,
                (match, prefix, src, suffix) => {
                    // Skip absolute URLs and data URIs
                    if (
                        src.startsWith("http") ||
                        src.startsWith("//") ||
                        src.startsWith("data:") ||
                        src.startsWith("/")
                    ) {
                        return match;
                    }

                    // Resolve relative path from page directory and make it an absolute URL
                    const relativePath = path
                        .join(pageDir, src)
                        .replace(/\\/g, "/");
                    const absoluteUrl = `/books/${params.bookId}/${relativePath}`;
                    return `${prefix}${absoluteUrl}${suffix}`;
                },
            );

            // Replace relative link paths (for CSS, JS, etc.)
            htmlContent = htmlContent.replace(
                /(<link[^>]+href=["'])([^"']+)(["'][^>]*>)/g,
                (match, prefix, href, suffix) => {
                    if (
                        href.startsWith("http") ||
                        href.startsWith("//") ||
                        href.startsWith("/")
                    ) {
                        return match;
                    }
                    const relativePath = path
                        .join(pageDir, href)
                        .replace(/\\/g, "/");
                    const absoluteUrl = `/books/${params.bookId}/${relativePath}`;
                    return `${prefix}${absoluteUrl}${suffix}`;
                },
            );

            // Wrap tables in a div for horizontal scrolling
            htmlContent = htmlContent.replace(
                /(<table[^>]*>[\s\S]*?<\/table>)/g,
                '<div class="table-wrapper">$1</div>',
            );
        }
    } catch (err) {
        console.error("Error loading markdown:", err);
        throw error(404, "Page not found");
    }

    return {
        book,
        htmlContent,
        navigation,
        currentPath: pagePath,
        isTranslated,
        authorTranslated,
    };
};
