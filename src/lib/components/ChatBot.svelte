<script lang="ts">
	import { t } from '$lib/i18n';
	import ChatMessage from './ChatMessage.svelte';
	import ChatInput from './ChatInput.svelte';
	import { chatbotMessages } from '$lib/stores/chatbot';

	let { bookId, bookName, isVisible, onToggle } = $props<{
		bookId: string;
		bookName: string;
		isVisible: boolean;
		onToggle: () => void;
	}>();

	// Get messages from store for this book
	let messages = $derived($chatbotMessages[bookId] || []);
	let isLoading = $state(false);
	let streamingContent = $state('');
	let statusText = $state('');
	let messagesEl = $state<HTMLDivElement | undefined>(undefined);
	let stickToBottom = true;

	// Follow the answer as it streams in, unless the user scrolled up to read.
	$effect(() => {
		streamingContent;
		statusText;
		messages.length;
		if (stickToBottom && messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
	});

	function handleScroll() {
		if (!messagesEl) return;
		const distance = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
		stickToBottom = distance < 40;
	}

	async function sendMessage(content: string) {
		console.log('[ChatBot] sendMessage called, bookId:', bookId);
		if (!content.trim() || isLoading) return;

		// Add user message
		const newMessages = [...messages, { role: 'user' as const, content }];
		chatbotMessages.update((state) => ({
			...state,
			[bookId]: newMessages
		}));
		isLoading = true;
		streamingContent = '';
		statusText = '';
		stickToBottom = true;

		try {
			const ask = () =>
				fetch('/api/chat', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						bookId,
						messages: newMessages
					})
				});
			let response = await ask();
			// No token yet, or it expired while the tab sat open: get one and retry once
			if (response.status === 401) {
				const token = await fetch('/api/chat/token', { cache: 'no-store' });
				if (token.ok) response = await ask();
			}

			if (!response.ok) {
				throw new Error(response.status === 429 ? 'rate-limited' : 'Failed to send message');
			}

			const reader = response.body?.getReader();
			if (!reader) throw new Error('No response body');

			const decoder = new TextDecoder();
			let accumulated = '';
			// SSE events can be split across network chunks, so keep the
			// unterminated remainder around until its newline arrives.
			let buffer = '';

			while (true) {
				const { done, value } = await reader.read();
				if (done) break;

				buffer += decoder.decode(value, { stream: true });
				const lines = buffer.split('\n');
				buffer = lines.pop() ?? '';

				for (const line of lines) {
					const trimmed = line.trim();
					if (!trimmed || !trimmed.startsWith('data: ')) continue;

					const data = trimmed.slice(6);
					if (data === '[DONE]') continue;

					try {
						const parsed = JSON.parse(data);
						if (parsed.reset) {
							// The streamed text was a preamble to a tool call, not an answer.
							accumulated = '';
							streamingContent = '';
						}
						if (parsed.status) {
							statusText =
								parsed.status === 'reading'
									? $t('chatbot.statusReading', { path: parsed.path ?? '' })
									: $t('chatbot.statusThinking');
						}
						if (parsed.content) {
							accumulated += parsed.content;
							streamingContent = accumulated;
							statusText = '';
						}
					} catch {
						// Skip malformed
					}
				}
			}

			// Save final message to store
			chatbotMessages.update((state) => ({
				...state,
				[bookId]: [...newMessages, { role: 'assistant' as const, content: accumulated }]
			}));
		} catch (error) {
			console.error('Chat error:', error);
			const errorMsg = error instanceof Error && error.message === 'rate-limited'
				? $t('chatbot.errorRateLimit')
				: $t('chatbot.errorGeneric');
			chatbotMessages.update((state) => ({
				...state,
				[bookId]: [...newMessages, {
					role: 'assistant' as const,
					content: errorMsg
				}]
			}));
		} finally {
			isLoading = false;
			streamingContent = '';
			statusText = '';
		}
	}

	function clearChat() {
		chatbotMessages.update((state) => ({
			...state,
			[bookId]: []
		}));
	}
</script>

{#if isVisible}
	<div class="chatbot">
		<div class="chatbot-header">
			<div class="chatbot-title">
				<span class="chatbot-icon">
					<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
						<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path>
					</svg>
				</span>
				<span>{$t('chatbot.title')}</span>
			</div>
			<div class="chatbot-actions">
				<button class="btn-icon" onclick={clearChat} title="Clear chat">
					<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
						<polyline points="3 6 5 6 21 6"></polyline>
						<path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
					</svg>
				</button>
				<button class="btn-icon" onclick={onToggle} title="Hide chat">
					<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
						<line x1="18" y1="6" x2="6" y2="18"></line>
						<line x1="6" y1="6" x2="18" y2="18"></line>
					</svg>
				</button>
			</div>
		</div>

		<div class="chatbot-messages" bind:this={messagesEl} onscroll={handleScroll}>
			{#if messages.length === 0 && !isLoading}
				<div class="chatbot-empty">
					<p>{$t('chatbot.welcome')}</p>
					<p class="chatbot-hint">{$t('chatbot.hint')}</p>
				</div>
			{:else}
				{#each messages as message}
					<ChatMessage role={message.role} content={message.content} />
				{/each}
				{#if isLoading}
					{#if streamingContent}
						<ChatMessage role="assistant" content={streamingContent} />
					{:else}
						<ChatMessage role="assistant" content="" isLoading={true} />
					{/if}
					{#if statusText}
						<div class="chatbot-status">{statusText}</div>
					{/if}
				{/if}
			{/if}
		</div>

		<ChatInput onSend={sendMessage} disabled={isLoading} />
	</div>
{:else}
	<button class="chatbot-toggle" onclick={onToggle} title="Chaek AI" aria-label="Chaek AI">
		<!-- Speech bubble with a sparkle in its corner -->
		<svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
			<path d="M20 12.5v2A2.5 2.5 0 0 1 17.5 17H10l-4.5 3.5V17A1.5 1.5 0 0 1 4 15.5v-9A2.5 2.5 0 0 1 6.5 4H12" />
			<path d="M17.5 2.5c.3 2.2 1.3 3.2 3.5 3.5-2.2.3-3.2 1.3-3.5 3.5-.3-2.2-1.3-3.2-3.5-3.5 2.2-.3 3.2-1.3 3.5-3.5z" fill="currentColor" stroke-width="1.2" />
		</svg>
	</button>
{/if}

<style>
	.chatbot {
		display: flex;
		flex-direction: column;
		height: 100%;
		background: white;
		border-left: 1px solid var(--border-color);
	}

	.chatbot-header {
		display: flex;
		justify-content: space-between;
		align-items: center;
		padding: 0.6rem 0.75rem;
		border-bottom: 1px solid var(--border-color);
		background: var(--color-primary);
		flex-shrink: 0;
	}

	.chatbot-title {
		display: flex;
		align-items: center;
		gap: 0.4rem;
		font-weight: 600;
		font-size: 0.85rem;
		color: white;
	}

	.chatbot-icon {
		display: flex;
		align-items: center;
		justify-content: center;
		color: white;
	}

	.chatbot-actions {
		display: flex;
		gap: 0.25rem;
	}

	.btn-icon {
		background: none;
		border: none;
		cursor: pointer;
		padding: 0.25rem;
		opacity: 0.7;
		transition: opacity 0.2s;
		display: flex;
		align-items: center;
		justify-content: center;
		color: white;
	}

	.btn-icon:hover {
		opacity: 1;
		color: white;
	}

	.chatbot-messages {
		flex: 1;
		overflow-y: auto;
		padding: 0.75rem;
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
	}

	.chatbot-status {
		font-size: 0.72rem;
		color: var(--text-muted);
		padding-left: 0.2rem;
	}

	.chatbot-empty {
		text-align: center;
		padding: 1.5rem 0.75rem;
		color: var(--text-secondary);
	}

	.chatbot-empty p {
		margin: 0 0 0.4rem 0;
		font-size: 0.85rem;
		line-height: 1.4;
	}

	.chatbot-hint {
		font-size: 0.75rem;
		color: var(--text-muted);
	}

	/* Same size and height as the mobile menu button (book-viewer.css
	   .mobile-menu-btn) in the opposite corner, just above the site footer;
	   light, so it does not compete with the page */
	.chatbot-toggle {
		position: fixed;
		bottom: calc(var(--footer-height, 0px) + 1rem);
		right: calc(1.5rem + env(safe-area-inset-right, 0px));
		width: 3rem;
		height: 3rem;
		border-radius: 50%;
		box-sizing: border-box;
		background: white;
		color: var(--color-primary);
		border: 2px solid var(--color-primary);
		cursor: pointer;
		display: flex;
		align-items: center;
		justify-content: center;
		box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
		transition: background 0.2s, transform 0.2s, opacity 0.2s;
		z-index: 1001;
		-webkit-tap-highlight-color: transparent;
	}

	/* Out of the way while a page is being pulled (see the book viewer) */
	:global(html.chaek-pulling) .chatbot-toggle {
		opacity: 0;
		pointer-events: none;
	}

	.chatbot-toggle:focus-visible {
		outline: 2px solid var(--color-primary);
		outline-offset: 3px;
	}

	/* Hover only where there is one; on touch screens it would stick after a tap */
	@media (hover: hover) {
		.chatbot-toggle:hover {
			background: var(--color-primary-light);
			transform: scale(1.05);
		}
	}

	.chatbot-toggle:active {
		transform: scale(0.95);
	}

	@media (max-width: 1280px) {
		.chatbot {
			border-left: none;
			border-top: 1px solid var(--border-color);
		}
	}
</style>
