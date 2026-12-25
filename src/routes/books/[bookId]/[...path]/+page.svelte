<script lang="ts">
	import type { PageData } from './$types';
	import type { NavItem } from '$lib/server/summary-parser';
	import { t, locale } from '$lib/i18n';
	import { goto, invalidateAll } from '$app/navigation';
	import Navbar from '$lib/components/Navbar.svelte';
	import ChatBot from '$lib/components/ChatBot.svelte';

	let { data }: { data: PageData } = $props();

	// Reload page data when locale changes so translated content is fetched
	let initialLocale: string | null = null;
	$effect(() => {
		const current = $locale;
		if (initialLocale === null) {
			initialLocale = current;
		} else if (current !== initialLocale) {
			initialLocale = current;
			invalidateAll();
		}
	});

	let searchQuery = $state('');
	let searchResults = $state<Array<{ path: string; title: string; chapter: string; score: number }>>([]);
	let isSearching = $state(false);
	let highlightTerms = $state<string[]>([]);
	let currentHighlightIndex = $state(0);
	let allHighlights: HTMLElement[] = $state([]);
	const pageTitle = $derived(`${data.book.name} - ${$t('app.title')}`);
	let sidebarOpen = $state(false);
	let chatbotVisible = $state(false);
	let chatbotWidth = $state(350);
	let isResizing = $state(false);

	// Flatten nav items to get ordered list of pages
	function flattenItems(items: NavItem[]): NavItem[] {
		const result: NavItem[] = [];
		for (const item of items) {
			if (item.path) result.push(item);
			if (item.children) result.push(...flattenItems(item.children));
		}
		return result;
	}

	const allPages = $derived(flattenItems(data.navigation));
	const currentPageIndex = $derived(allPages.findIndex((p) => p.path === data.currentPath));
	const prevPage = $derived(currentPageIndex > 0 ? allPages[currentPageIndex - 1] : null);
	const nextPage = $derived(
		currentPageIndex >= 0 && currentPageIndex < allPages.length - 1
			? allPages[currentPageIndex + 1]
			: null
	);

	function navigateTo(page: NavItem | null): Promise<void> {
		if (!page?.path) return Promise.resolve();
		const urlPath = page.path.replace(/\.md$/, '');
		return goto(`/books/${data.book.id}/${urlPath}`);
	}

	// ── Pull past the top/bottom of a chapter to turn the page (touch) ─────
	// The content follows the finger with growing resistance; a ring shows
	// how close the pull is to turning the page. On the first/last chapter the
	// pull still gives but only says there is no chapter that way.
	const PULL_MAX = 130; // px the content can move at most
	const PULL_TRIGGER = 76; // px of (resisted) movement that turns the page
	let contentWrapperEl = $state<HTMLDivElement | undefined>();
	let pullDir = $state<'prev' | 'next' | null>(null);
	let pullDistance = $state(0);
	let pullSettling = $state(false); // animate (spring back / settle) instead of following the finger
	let pullNavigating = $state(false);
	const pullTarget = $derived(pullDir === 'prev' ? prevPage : pullDir === 'next' ? nextPage : null);
	const pullProgress = $derived(pullTarget ? Math.min(pullDistance / PULL_TRIGGER, 1) : 0);
	const pullReady = $derived(!!pullTarget && pullDistance >= PULL_TRIGGER);
	const pullLabel = $derived(
		!pullDir
			? ''
			: !pullTarget
				? $t(pullDir === 'prev' ? 'book.firstChapter' : 'book.lastChapter')
				: $t(`book.${pullReady || pullNavigating ? 'release' : 'pull'}${pullDir === 'prev' ? 'Prev' : 'Next'}`)
	);
	const pullTitle = $derived(
		pullTarget ? (pullTarget.title === '__INTRODUCTION__' ? $t('book.introduction') : pullTarget.title) : ''
	);

	function resistPull(raw: number): number {
		return PULL_MAX * (1 - Math.exp(-raw / (PULL_MAX * 1.4)));
	}

	function releasePull() {
		pullSettling = true;
		pullDistance = 0;
		setTimeout(() => {
			if (pullDistance === 0 && !pullNavigating) pullDir = null;
		}, 320);
	}

	// The floating buttons (menu, Chaek AI) step aside while pulling
	$effect(() => {
		document.documentElement.classList.toggle('chaek-pulling', pullDir !== null && pullDistance > 0);
		return () => document.documentElement.classList.remove('chaek-pulling');
	});

	// A new page starts unpulled
	$effect(() => {
		data.currentPath;
		pullNavigating = false;
		pullSettling = false;
		pullDistance = 0;
		pullDir = null;
	});

	$effect(() => {
		const el = contentWrapperEl;
		if (!el) return;
		let startX = 0;
		let startY = 0;
		let atTop = false;
		let atBottom = false;
		let tracking = false; // touch began at an edge, direction not decided yet
		let active = false; // pulling
		let wasReady = false;

		function onStart(e: TouchEvent) {
			active = false;
			tracking = false;
			if (e.touches.length !== 1 || pullNavigating) return;
			startX = e.touches[0].clientX;
			startY = e.touches[0].clientY;
			atTop = el!.scrollTop <= 0;
			atBottom = el!.scrollTop + el!.clientHeight >= el!.scrollHeight - 2;
			tracking = atTop || atBottom;
			wasReady = false;
		}

		function onMove(e: TouchEvent) {
			if (!tracking && !active) return;
			if (e.touches.length !== 1) {
				if (active) releasePull();
				tracking = active = false;
				return;
			}
			const x = e.touches[0].clientX;
			const y = e.touches[0].clientY;
			if (!active) {
				const dx = x - startX;
				const dy = y - startY;
				if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
				tracking = false;
				// Sideways swipes (wide tables, code) are not pulls
				if (Math.abs(dx) > Math.abs(dy)) return;
				if (dy > 0 && atTop) pullDir = 'prev';
				else if (dy < 0 && atBottom) pullDir = 'next';
				else return;
				active = true;
				pullSettling = false;
				startY = y;
			}
			const raw = pullDir === 'prev' ? y - startY : startY - y;
			if (raw <= 0) {
				// Back past the start: let the page scroll normally again
				pullDistance = 0;
				return;
			}
			if (e.cancelable) e.preventDefault();
			pullDistance = resistPull(raw);
			const ready = !!pullTarget && pullDistance >= PULL_TRIGGER;
			if (ready && !wasReady) navigator.vibrate?.(8);
			wasReady = ready;
		}

		function onEnd() {
			tracking = false;
			if (!active) return;
			active = false;
			const target = pullTarget;
			if (target && pullDistance >= PULL_TRIGGER) {
				pullNavigating = true;
				pullSettling = true;
				pullDistance = PULL_TRIGGER;
				navigateTo(target)
					.catch(() => {})
					.finally(() => {
						if (pullNavigating) {
							pullNavigating = false;
							releasePull();
						}
					});
			} else {
				releasePull();
			}
		}

		el.addEventListener('touchstart', onStart, { passive: true });
		// Not passive: while pulling, the native scroll/bounce must not also move the page
		el.addEventListener('touchmove', onMove, { passive: false });
		el.addEventListener('touchend', onEnd);
		el.addEventListener('touchcancel', onEnd);
		return () => {
			el.removeEventListener('touchstart', onStart);
			el.removeEventListener('touchmove', onMove);
			el.removeEventListener('touchend', onEnd);
			el.removeEventListener('touchcancel', onEnd);
		};
	});

	// Set chatbot visibility based on screen size on mount
	$effect(() => {
		if (typeof window !== 'undefined') {
			chatbotVisible = window.innerWidth >= 1024;
		}
	});

	let searchTimeout: ReturnType<typeof setTimeout> | null = null;
	let searchIndex: any = null;
	let searchDocuments: any[] = [];

	function toggleChatbot() {
		chatbotVisible = !chatbotVisible;
	}

	function startResize(e: MouseEvent) {
		isResizing = true;
		e.preventDefault();
	}

	$effect(() => {
		if (!isResizing) return;

		function handleMouseMove(e: MouseEvent) {
			if (!isResizing) return;
			const newWidth = window.innerWidth - e.clientX;
			chatbotWidth = Math.max(250, Math.min(600, newWidth));
		}

		function handleMouseUp() {
			isResizing = false;
		}

		document.addEventListener('mousemove', handleMouseMove);
		document.addEventListener('mouseup', handleMouseUp);

		return () => {
			document.removeEventListener('mousemove', handleMouseMove);
			document.removeEventListener('mouseup', handleMouseUp);
		};
	});

	function toggleSidebar() {
		sidebarOpen = !sidebarOpen;
	}

	function closeSidebar() {
		sidebarOpen = false;
	}

	// Apply highlights whenever content changes
	$effect(() => {
		data.htmlContent;
		data.currentPath;

		if (highlightTerms.length > 0) {
			setTimeout(async () => {
				if (!window.location.hash) {
					const wrapper = document.querySelector('.book-content-wrapper');
					if (wrapper) {
						wrapper.scrollTop = 0;
					}
				}

				highlightSearchTerms();
				await updateCurrentHighlight(true);
			}, 0);
		} else {
			if (!window.location.hash) {
				const wrapper = document.querySelector('.book-content-wrapper');
				if (wrapper) {
					wrapper.scrollTop = 0;
				}
			}
		}
	});

	// Enhance code blocks with line numbers and copy button
	$effect(() => {
		data.htmlContent;
		data.currentPath;

		setTimeout(() => {
			const contentDiv = document.querySelector('.book-content');
			if (!contentDiv) return;

			contentDiv.querySelectorAll('pre.code-block').forEach((pre) => {
				if (pre.parentElement?.classList.contains('code-block-wrapper')) return;

				const wrapper = document.createElement('div');
				wrapper.className = 'code-block-wrapper';

				// Copy button
				const copyBtn = document.createElement('button');
				copyBtn.className = 'copy-btn';
				copyBtn.textContent = 'Copy';
				copyBtn.onclick = async () => {
					const code = pre.querySelector('code');
					if (code) {
						await navigator.clipboard.writeText(code.textContent || '');
						copyBtn.textContent = 'Copied!';
						copyBtn.classList.add('copied');
						setTimeout(() => {
							copyBtn.textContent = 'Copy';
							copyBtn.classList.remove('copied');
						}, 2000);
					}
				};

				// Line numbers
				const code = pre.querySelector('code');
				if (code) {
					const lines = (code.textContent || '').split('\n');
					// Remove trailing empty line
					if (lines[lines.length - 1] === '') lines.pop();
					const lineNums = document.createElement('div');
					lineNums.className = 'code-line-numbers';
					lineNums.innerHTML = lines.map((_, i) => `<span>${i + 1}</span>`).join('');
					wrapper.appendChild(lineNums);
				}

				pre.parentNode!.insertBefore(wrapper, pre);
				wrapper.appendChild(copyBtn);
				wrapper.appendChild(pre);
			});
		}, 0);
	});

	// Load search index on mount
	$effect(() => {
		loadSearchIndex();
	});

	async function loadSearchIndex() {
		try {
			const response = await fetch(`/books/${data.book.id}/search-index.json`);

			if (!response.ok) {
				console.warn('Search index not available. Please contact admin to trigger a build.');
				return;
			}

			const indexData = await response.json();
			const lunr = (await import('lunr')).default;
			searchIndex = lunr.Index.load(indexData.index);
			searchDocuments = indexData.documents || [];
		} catch (err) {
			console.error('Failed to load search index:', err);
		}
	}

	async function handleSearch() {
		if (!searchQuery.trim()) {
			searchResults = [];
			highlightTerms = [];
			removeHighlights();
			return;
		}

		if (searchTimeout) clearTimeout(searchTimeout);

		searchTimeout = setTimeout(async () => {
			isSearching = true;
			try {
				if (!searchIndex) {
					await loadSearchIndex();
				}

				if (!searchIndex) {
					throw new Error('Search index not loaded');
				}

				const terms = searchQuery
					.trim()
					.split(/\s+/)
					.filter(Boolean);
				const wildcardQuery = terms.map((term) => `*${term}*`).join(' ');
				const results = searchIndex.search(wildcardQuery);

				searchResults = results
					.map((result: any) => {
						const doc = searchDocuments.find((d: any) => d.id === result.ref);
						return {
							path: result.ref,
							title: doc?.title || result.ref,
							chapter: doc?.chapter || '',
							score: result.score
						};
					})
					.slice(0, 10);

				highlightTerms = searchQuery
					.trim()
					.split(/\s+/)
					.filter(Boolean);
				highlightSearchTerms();
			} catch (err) {
				console.error('Search failed:', err);
				searchResults = [];
				highlightTerms = [];
			} finally {
				isSearching = false;
			}
		}, 300);
	}

	function highlightSearchTerms() {
		if (!highlightTerms.length) return;

		const contentDiv = document.querySelector('.book-content');
		if (!contentDiv) return;

		removeHighlights();

		const pattern = highlightTerms
			.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
			.join('|');
		const regex = new RegExp(`(${pattern})`, 'gi');

		const walker = document.createTreeWalker(contentDiv, NodeFilter.SHOW_TEXT, null);

		const nodesToReplace: { node: Node; parent: Node }[] = [];
		let node: Node | null;

		while ((node = walker.nextNode())) {
			if (node.nodeValue && regex.test(node.nodeValue)) {
				nodesToReplace.push({ node, parent: node.parentNode! });
			}
		}

		nodesToReplace.forEach(({ node, parent }) => {
			const span = document.createElement('span');
			span.innerHTML = node.nodeValue!.replace(
				regex,
				'<mark class="search-highlight">$1</mark>'
			);
			parent.replaceChild(span, node);
		});

		allHighlights = Array.from(document.querySelectorAll('.search-highlight'));
		currentHighlightIndex = 0;
	}

	function removeHighlights() {
		const highlights = document.querySelectorAll('.search-highlight');
		highlights.forEach((mark) => {
			const parent = mark.parentNode;
			if (parent) {
				parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
				parent.normalize();
			}
		});
		allHighlights = [];
		currentHighlightIndex = 0;
	}

	async function updateCurrentHighlight(waitForImages = false) {
		allHighlights.forEach((el) => el.classList.remove('search-highlight-current'));

		if (allHighlights.length > 0 && currentHighlightIndex < allHighlights.length) {
			const current = allHighlights[currentHighlightIndex];
			current.classList.add('search-highlight-current');

			if (waitForImages) {
				const contentDiv = document.querySelector('.book-content');
				if (contentDiv) {
					const images = Array.from(contentDiv.querySelectorAll('img'));
					await Promise.all(
						images.map((img) => {
							if (img.complete) return Promise.resolve();
							return new Promise((resolve) => {
								img.addEventListener('load', resolve);
								img.addEventListener('error', resolve);
							});
						})
					);
				}
			}

			current.scrollIntoView({ behavior: 'auto', block: 'center' });
		}
	}

	function goToPrevHighlight() {
		if (allHighlights.length === 0) return;
		currentHighlightIndex =
			(currentHighlightIndex - 1 + allHighlights.length) % allHighlights.length;
		updateCurrentHighlight();
	}

	function goToNextHighlight() {
		if (allHighlights.length === 0) return;
		currentHighlightIndex = (currentHighlightIndex + 1) % allHighlights.length;
		updateCurrentHighlight();
	}

	// Get set of filtered paths from search results
	const filteredPaths = $derived(
		searchResults.length > 0 ? new Set(searchResults.map((r) => r.path)) : null
	);

	function handleLinkClick(e: MouseEvent) {
		const target = e.target as HTMLElement;
		const link = target.closest('a');

		if (!link) return;

		const href = link.getAttribute('href');
		if (!href) return;

		if (href.startsWith('#')) {
			e.preventDefault();
			const id = href.substring(1);
			const element = document.getElementById(id);
			if (element) {
				element.scrollIntoView({ behavior: 'auto', block: 'start' });
				history.replaceState(null, '', window.location.pathname + href);
			}
			return;
		}

		if (href.endsWith('.md') && !href.startsWith('http') && !href.startsWith('//')) {
			e.preventDefault();

			let targetPath = href.replace(/\.md$/, '');

			if (href.startsWith('../')) {
				const match = href.match(/^\.\.\/([^\/]+)\/(.*)\.md$/);
				if (match) {
					const [, bookId, path] = match;
					goto(`/books/${bookId}/${path}`);
					return;
				}
			}

			goto(`/books/${data.book.id}/${targetPath}`);
		}
	}

	// Check if a nav item or its children contain the active page
	function isItemActive(item: NavItem): boolean {
		if (item.path === data.currentPath) return true;
		if (item.children) return item.children.some(isItemActive);
		return false;
	}
</script>

<svelte:head>
	<title>{pageTitle}</title>
	<link rel="stylesheet" href="/book-viewer.css?v=2" />
	<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.11.1/styles/github.min.css" />
</svelte:head>

<div class="book-viewer-wrapper">
	<Navbar {data} fullWidth bookId={data.book?.id} />

	<div class="book-viewer">
		<!-- Sidebar overlay for mobile -->
		{#if sidebarOpen}
			<!-- svelte-ignore a11y_click_events_have_key_events -->
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div class="sidebar-overlay" onclick={closeSidebar}></div>
		{/if}

		<div class="book-sidebar" class:open={sidebarOpen}>
			<div class="sidebar-header">
				<h3 class="toc-title">{$t('book.toc')}</h3>
				<button class="hamburger mobile-close" onclick={closeSidebar} aria-label="Close menu">
					<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
						<line x1="18" y1="6" x2="6" y2="18" />
						<line x1="6" y1="6" x2="18" y2="18" />
					</svg>
				</button>
			</div>

			<div class="book-search">
				<input
					type="search"
					placeholder={$t('book.search')}
					bind:value={searchQuery}
					oninput={handleSearch}
				/>
			</div>

			{#if isSearching}
				<div class="no-results">Searching...</div>
			{:else if searchQuery && searchResults.length === 0}
				<div class="no-results">{$t('book.noResults')}</div>
			{:else}
				<nav class="toc-nav">
					{#each data.navigation as item}
						{#if item.isHeader}
							<div class="toc-section-header">{item.title}</div>
							{#if item.children}
								{#each item.children as child}
									{@const isActive = child.path === data.currentPath}
									{@const displayTitle = child.title === '__INTRODUCTION__' ? $t('book.introduction') : child.title}
									<a
										class="toc-link"
										class:active={isActive}
										href="/books/{data.book.id}/{child.path?.replace(/\.md$/, '') ?? ''}"
									>{displayTitle}</a>
									{#if child.children}
										{#each child.children as subchild}
											{@const isSubActive = subchild.path === data.currentPath}
											{@const subDisplayTitle = subchild.title === '__INTRODUCTION__' ? $t('book.introduction') : subchild.title}
											<a
												class="toc-link"
												class:active={isSubActive}
												href="/books/{data.book.id}/{subchild.path?.replace(/\.md$/, '') ?? ''}"
											>{subDisplayTitle}</a>
										{/each}
									{/if}
								{/each}
							{/if}
						{:else}
							{@const isActive = item.path === data.currentPath}
							{@const displayTitle = item.title === '__INTRODUCTION__' ? $t('book.introduction') : item.title}
							<a
								class="toc-link"
								class:active={isActive}
								href="/books/{data.book.id}/{item.path?.replace(/\.md$/, '') ?? ''}"
							>{displayTitle}</a>
						{/if}
					{/each}
				</nav>
			{/if}
		</div>

		<div class="book-right-container">
			<div class="book-main">
				{#if highlightTerms.length > 0 && allHighlights.length > 0}
					<div class="search-navigation">
						<button onclick={goToPrevHighlight} class="nav-button">
							← Previous
						</button>
						<span class="search-position">
							{currentHighlightIndex + 1} / {allHighlights.length}
						</span>
						<button onclick={goToNextHighlight} class="nav-button">
							Next →
						</button>
					</div>
				{/if}

				<div class="book-content-wrapper" bind:this={contentWrapperEl}>
					<div
						class="pull-content"
						class:pull-settling={pullSettling}
						style:transform={pullDistance
							? `translate3d(0, ${pullDir === 'next' ? -pullDistance : pullDistance}px, 0)`
							: null}
					>
					<!-- Chapter navigation top -->
					<div class="chapter-nav">
						{#if prevPage}
							<button class="chapter-nav-btn" onclick={() => navigateTo(prevPage)}>
								{$t('book.prevChapter')}
							</button>
						{:else}
							<div></div>
						{/if}
						{#if nextPage}
							<button class="chapter-nav-btn" onclick={() => navigateTo(nextPage)}>
								{$t('book.nextChapter')}
							</button>
						{:else}
							<div></div>
						{/if}
					</div>

					{#if data.isTranslated && !data.authorTranslated}
						<!-- The author's own translation needs no notice -->
						<div class="translation-notice">
							{$t('book.autoTranslated')}
						</div>
					{/if}

					<!-- svelte-ignore a11y_click_events_have_key_events -->
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<div class="book-content" onclick={handleLinkClick}>
						{@html data.htmlContent}
					</div>
					</div>
				</div>

				{#if pullDir}
					<div
						class="pull-indicator pull-{pullDir}"
						class:ready={pullReady || pullNavigating}
						class:edge={!pullTarget}
						class:pull-settling={pullSettling}
						style:--pull-offset="{pullDistance}px"
						style:--pull-progress={pullProgress}
						style:--pull-fade={Math.max(0, Math.min(1, (pullDistance - 16) / 36))}
						aria-hidden="true"
					>
						<svg class="pull-ring" width="32" height="32" viewBox="0 0 32 32">
							{#if pullTarget}
								<circle class="pull-ring-track" cx="16" cy="16" r="13" />
								<circle
									class="pull-ring-fill"
									cx="16"
									cy="16"
									r="13"
									pathLength="100"
									stroke-dasharray="100"
									stroke-dashoffset={100 - pullProgress * 100}
								/>
								<path class="pull-arrow" d="M16 22V10M11 15l5-5 5 5" />
							{:else}
								<circle class="pull-ring-track" cx="16" cy="16" r="13" />
								<path class="pull-arrow" d="M11 16h10" />
							{/if}
						</svg>
						<div class="pull-text">
							<span class="pull-label">{pullLabel}</span>
							{#if pullTitle}<span class="pull-title">{pullTitle}</span>{/if}
						</div>
					</div>
				{/if}
			</div>

			{#if chatbotVisible}
				<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
				<div
					class="resize-handle"
					onmousedown={startResize}
					role="separator"
					aria-orientation="vertical"
				></div>
				<div class="book-chatbot" style="width: {chatbotWidth}px;">
					<ChatBot
						bookId={data.book.id}
						bookName={data.book.name}
						isVisible={chatbotVisible}
						onToggle={toggleChatbot}
					/>
				</div>
			{:else}
				<ChatBot
					bookId={data.book.id}
					bookName={data.book.name}
					isVisible={false}
					onToggle={toggleChatbot}
				/>
			{/if}
		</div>
	</div>

	<!-- Mobile sidebar toggle -->
	<button class="mobile-menu-btn" onclick={toggleSidebar} aria-label="Toggle menu">
		<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
			<line x1="3" y1="12" x2="21" y2="12" />
			<line x1="3" y1="6" x2="21" y2="6" />
			<line x1="3" y1="18" x2="21" y2="18" />
		</svg>
	</button>
</div>

<style>
	.book-main {
		position: relative;
	}

	/* The pull replaces the browser's own bounce on touch screens */
	@media (pointer: coarse) {
		.book-content-wrapper {
			overscroll-behavior-y: none;
		}
	}

	.pull-settling {
		transition: transform 0.32s cubic-bezier(0.2, 0.9, 0.3, 1.15);
	}

	.pull-indicator {
		position: absolute;
		left: 50%;
		z-index: 5;
		display: flex;
		align-items: center;
		gap: 0.6rem;
		max-width: min(85%, 22rem);
		padding: 0.45rem 0.9rem 0.45rem 0.5rem;
		border-radius: 999px;
		background: white;
		box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12);
		color: var(--text-secondary);
		pointer-events: none;
		opacity: var(--pull-fade);
	}

	/* Centered in the gap the pull opens */
	.pull-prev {
		top: 0;
		transform: translate(-50%, calc(var(--pull-offset) / 2 - 50%));
	}

	.pull-next {
		bottom: 0;
		transform: translate(-50%, calc(50% - var(--pull-offset) / 2));
	}

	.pull-indicator.pull-settling {
		transition:
			transform 0.32s cubic-bezier(0.2, 0.9, 0.3, 1.15),
			opacity 0.2s;
	}

	.pull-ring {
		flex-shrink: 0;
	}

	.pull-ring circle {
		fill: none;
		stroke-width: 2.5;
	}

	.pull-ring-track {
		stroke: var(--border-color);
	}

	.pull-ring-fill {
		stroke: var(--color-primary);
		stroke-linecap: round;
		transform: rotate(-90deg);
		transform-origin: center;
	}

	.pull-arrow {
		fill: none;
		stroke: var(--color-primary);
		stroke-width: 2;
		stroke-linecap: round;
		stroke-linejoin: round;
		transform-origin: center;
		transform: scale(calc(0.8 + var(--pull-progress) * 0.2));
		transition: transform 0.15s;
	}

	/* Previous is above: arrow up; next is below: arrow down */
	.pull-next .pull-arrow {
		transform: rotate(180deg) scale(calc(0.8 + var(--pull-progress) * 0.2));
	}

	.pull-indicator.ready .pull-ring-track {
		stroke: var(--color-primary);
		fill: var(--color-primary);
	}

	.pull-indicator.ready .pull-arrow {
		stroke: white;
	}

	.pull-indicator.edge .pull-arrow {
		stroke: var(--text-muted);
		transform: none;
	}

	.pull-text {
		display: flex;
		flex-direction: column;
		min-width: 0;
		line-height: 1.25;
	}

	.pull-label {
		font-size: 0.8rem;
		font-weight: 600;
		color: var(--text-primary, #222);
	}

	.pull-indicator.ready .pull-label {
		color: var(--color-primary);
	}

	.pull-title {
		font-size: 0.72rem;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.mobile-menu-btn {
		transition:
			opacity 0.2s,
			transform 0.2s,
			background 0.2s;
	}

	:global(html.chaek-pulling) .mobile-menu-btn {
		opacity: 0;
		pointer-events: none;
	}

	@media (prefers-reduced-motion: reduce) {
		.pull-settling,
		.pull-indicator.pull-settling,
		.pull-arrow {
			transition: none;
		}
	}
</style>
