import { json, error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getBookMetadata } from '$lib/server/books';
import {
	updateBookSettings,
	applyBookSettings,
	isTranslationMode,
	type BookSettingsOverride
} from '$lib/server/db/book-settings';
import { cancelBookTranslations, resumeBookTranslation } from '$lib/server/translate';

/**
 * PATCH /api/books/:bookId/settings
 * Body: { "isDraft"?: boolean, "isHidden"?: boolean, "translationMode"?: "auto" | "author" | "original" }
 * Members only. Overrides the book.json values; returns the effective settings.
 * Changing the translation mode stops a running machine translation of the
 * book, or (back to auto/author) finishes what is missing in the background.
 */
export const PATCH: RequestHandler = async ({ params, request, locals }) => {
	const session = await locals.auth();
	const user = session?.user as any;
	if (!user?.isChaekMember) {
		throw error(401, 'Unauthorized');
	}

	const { bookId } = params;
	const book = await getBookMetadata(bookId);
	if (!book) {
		throw error(404, 'Book not found');
	}

	let body: any;
	try {
		body = await request.json();
	} catch {
		throw error(400, 'Invalid JSON body');
	}

	const changes: BookSettingsOverride = {};
	for (const key of ['isDraft', 'isHidden'] as const) {
		if (key in body) {
			if (typeof body[key] !== 'boolean') throw error(400, `${key} must be a boolean`);
			changes[key] = body[key];
		}
	}
	if ('translationMode' in body) {
		if (!isTranslationMode(body.translationMode)) {
			throw error(400, 'translationMode must be auto, author or original');
		}
		changes.translationMode = body.translationMode;
	}
	if (Object.keys(changes).length === 0) {
		throw error(400, 'Nothing to update');
	}

	const override = await updateBookSettings(bookId, changes, user.githubId);
	const { isDraft, isHidden, translationMode } = applyBookSettings(book, new Map([[bookId, override]]));
	if (changes.translationMode) {
		cancelBookTranslations(bookId);
		if (translationMode !== 'original') {
			resumeBookTranslation(bookId).catch((err) =>
				console.error(`[translate] ${bookId} after mode change:`, err instanceof Error ? err.message : err)
			);
		}
	}
	return json({ bookId, isDraft, isHidden, translationMode });
};
