import type { RequestHandler } from './$types';
import { issueChatToken, isCrossSite } from '$lib/server/chat-guard';

/**
 * GET /api/chat/token
 * Hands the Chaek AI token cookie to pages of this site. The chat widget calls
 * this whenever /api/chat answers 401, so expiry is invisible to readers.
 */
export const GET: RequestHandler = async ({ request, cookies }) => {
	if (isCrossSite(request)) {
		return new Response(JSON.stringify({ error: 'Forbidden' }), {
			status: 403,
			headers: { 'Content-Type': 'application/json' }
		});
	}
	const expiresAt = issueChatToken(cookies);
	return new Response(JSON.stringify({ expiresAt }), {
		headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
	});
};
