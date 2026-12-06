import { createHmac, timingSafeEqual } from 'crypto';
import type { Cookies } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';

/**
 * Guards the unauthenticated Chaek AI endpoint:
 * - a short-lived signed token, issued only to pages of this site and renewed
 *   on every answer, so the chat keeps working however long a tab stays open
 *   while bare API calls without the site are refused;
 * - per-IP and site-wide limits, since one GPU serves chat and translation.
 */

export const CHAT_TOKEN_COOKIE = 'chaek_chat';
const TOKEN_TTL_MS = 60 * 60_000;

const MAX_CONCURRENT_PER_IP = 1;
const MAX_PER_IP_PER_HOUR = 30;
const MAX_CONCURRENT_TOTAL = 4;

// Our own reverse proxies, in front of Caddy. X-Forwarded-For arrives as
// "<client>, 10.125.208.38"; addresses of trusted hops are skipped from the right.
const TRUSTED_PROXIES = new Set(['10.125.208.38']);

// ── Token ──────────────────────────────────────────────────────────────────

function signingKey(): Buffer {
	const secret = env.AUTH_SECRET;
	if (!secret) throw new Error('AUTH_SECRET is not set');
	// Derived, so a chat token can never be mistaken for anything Auth.js signs
	return createHmac('sha256', secret).update('chaek-chat-token').digest();
}

function sign(payload: string): string {
	return createHmac('sha256', signingKey()).update(payload).digest('base64url');
}

/** Issue (or renew) the chat token cookie. */
export function issueChatToken(cookies: Cookies): number {
	const expiresAt = Date.now() + TOKEN_TTL_MS;
	const payload = String(expiresAt);
	cookies.set(CHAT_TOKEN_COOKIE, `${payload}.${sign(payload)}`, {
		path: '/api/chat',
		httpOnly: true,
		sameSite: 'strict',
		maxAge: TOKEN_TTL_MS / 1000
	});
	return expiresAt;
}

export function hasValidChatToken(cookies: Cookies): boolean {
	const token = cookies.get(CHAT_TOKEN_COOKIE);
	if (!token) return false;
	const [payload, signature] = token.split('.');
	if (!payload || !signature) return false;
	const expected = Buffer.from(sign(payload));
	const given = Buffer.from(signature);
	if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false;
	return Number(payload) > Date.now();
}

/** Browsers mark requests made by other sites; those never get a token. */
export function isCrossSite(request: Request): boolean {
	return request.headers.get('sec-fetch-site') === 'cross-site';
}

// ── Client address ─────────────────────────────────────────────────────────

export function clientIp(request: Request, fallback: string): string {
	const forwarded = request.headers.get('x-forwarded-for');
	if (!forwarded) return fallback;
	const hops = forwarded.split(',').map((hop) => hop.trim()).filter(Boolean);
	while (hops.length > 1 && TRUSTED_PROXIES.has(hops[hops.length - 1])) hops.pop();
	return hops[hops.length - 1] ?? fallback;
}

// ── Limits ─────────────────────────────────────────────────────────────────

const activePerIp = new Map<string, number>();
const recentPerIp = new Map<string, number[]>();
let activeTotal = 0;

/**
 * Reserve a chat slot for this address. Returns a release function, or null
 * when a limit is reached. Call release exactly when the answer has finished.
 */
export function acquireChatSlot(ip: string): (() => void) | null {
	const now = Date.now();
	const recent = (recentPerIp.get(ip) ?? []).filter((t) => now - t < 60 * 60_000);

	if (
		activeTotal >= MAX_CONCURRENT_TOTAL ||
		(activePerIp.get(ip) ?? 0) >= MAX_CONCURRENT_PER_IP ||
		recent.length >= MAX_PER_IP_PER_HOUR
	) {
		recentPerIp.set(ip, recent);
		return null;
	}

	recent.push(now);
	recentPerIp.set(ip, recent);
	activePerIp.set(ip, (activePerIp.get(ip) ?? 0) + 1);
	activeTotal++;

	let released = false;
	return () => {
		if (released) return;
		released = true;
		activeTotal--;
		const left = (activePerIp.get(ip) ?? 1) - 1;
		if (left > 0) activePerIp.set(ip, left);
		else activePerIp.delete(ip);
	};
}

// Forget addresses that have been quiet for an hour
setInterval(() => {
	const now = Date.now();
	for (const [ip, times] of recentPerIp) {
		if (times.every((t) => now - t >= 60 * 60_000)) recentPerIp.delete(ip);
	}
}, 10 * 60_000).unref();
