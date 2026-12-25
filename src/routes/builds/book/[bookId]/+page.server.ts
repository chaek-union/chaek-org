import type { PageServerLoad } from './$types';
import { error } from '@sveltejs/kit';
import { getBookMetadata } from '$lib/server/books';

export const load: PageServerLoad = async ({ params, locals }) => {
	const session = await locals.auth();

	// Only allow chaek-union members
	if (!session?.user || !(session.user as any).isChaekMember) {
		throw error(401, 'Unauthorized');
	}

	// Same name as on the list pages (book.json title), not the repository id
	const book = await getBookMetadata(params.bookId);
	return {
		bookId: params.bookId,
		bookName: book?.name ?? params.bookId
	};
};
