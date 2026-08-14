import { captureException } from "@sentry/react-native";
import { solNative } from "lib/SolNative";
import { autorun, makeAutoObservable, runInAction } from "mobx";
import type { EmitterSubscription } from "react-native";
import type { IRootStore } from "store";
import { readClipboardHistory, writeClipboardHistory } from "./config";
import { readPersistedStore, writePersistedStore } from "./persisted-config";
import { Widget } from "./ui.store";

const MAX_ITEMS = 1000;
const MANAGED_PASTEBOARD_IMAGES_PATH = `/Users/${solNative.userName()}/.config/sol/images_pasteboard`;

let onTextCopiedListener: EmitterSubscription | undefined;
let onFileCopiedListener: EmitterSubscription | undefined;

export type ClipboardStore = ReturnType<typeof createClipboardStore>;

export type PasteItem = {
	id: number;
	text: string;
	url?: string | null;
	bundle?: string | null;
	datetime: number; // Unix timestamp when copied
};

// Split text into word segments by delimiters & camelCase transitions
function extractWordSegments(text: string): string[] {
	const words: string[] = [];
	const rawTokens = text.split(/[\s_\-./\\:@()[\]{}?&=,;`'"<>|#+*~!^%]+/);
	for (const token of rawTokens) {
		if (!token) continue;
		words.push(token.toLowerCase());
		// Handle camelCase boundaries (e.g., "myTestApp" -> "my", "test", "app")
		const camelWords = token
			.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
			.toLowerCase()
			.split(" ");
		if (camelWords.length > 1) {
			for (const cw of camelWords) {
				if (cw && !words.includes(cw)) {
					words.push(cw);
				}
			}
		}
	}
	return words;
}

// Fast fuzzy subsequence match capped to 2,000 characters for instant typing
function fuzzyMatch(
	text: string,
	query: string,
): { matches: boolean; score: number } {
	let tIdx = 0;
	let qIdx = 0;
	let score = 0;
	let consecutive = 0;
	const tLen = Math.min(text.length, 2000);
	const qLen = query.length;

	while (tIdx < tLen && qIdx < qLen) {
		const tChar = text[tIdx];
		const qChar = query[qIdx];

		if (tChar === qChar) {
			qIdx++;
			score += 10 + consecutive * 5;
			consecutive++;
		} else {
			consecutive = 0;
		}
		tIdx++;
	}

	return {
		matches: qIdx === qLen,
		score,
	};
}

function matchItem(
	item: PasteItem,
	query: string,
	queryTokens: string[],
): { matched: boolean; tier: number; score: number } {
	const text = (item.text || "").toLowerCase();
	const q = query.toLowerCase();

	// Tier 0: Exact match
	if (text === q) {
		return { matched: true, tier: 0, score: 1000 };
	}

	// Tier 1: Exact prefix
	if (text.startsWith(q)) {
		return { matched: true, tier: 1, score: 900 };
	}

	const wordSegments = extractWordSegments(item.text || "");

	// Tier 2: Delimiter / word-boundary prefix match (all query tokens match start of a word/segment)
	const allTokensMatchWordStart = queryTokens.every((token) =>
		wordSegments.some((word) => word.startsWith(token)),
	);
	if (allTokensMatchWordStart) {
		return { matched: true, tier: 2, score: 800 };
	}

	// Tier 3.0: Full query exact continuous substring
	if (text.includes(q)) {
		return { matched: true, tier: 3.0, score: 700 };
	}

	// Tier 3.5: All individual query tokens are substrings (AND condition)
	const allTokensAreSubstrings = queryTokens.every((token) =>
		text.includes(token),
	);
	if (allTokensAreSubstrings) {
		return { matched: true, tier: 3.5, score: 600 };
	}

	// Tier 4: Fuzzy subsequence fallback
	const fuzzy = fuzzyMatch(text, q);
	if (fuzzy.matches) {
		return { matched: true, tier: 4, score: fuzzy.score };
	}

	return { matched: false, tier: 99, score: 0 };
}

function isManagedPasteboardImagePath(path: string | null | undefined) {
	return !!path && path.startsWith(`${MANAGED_PASTEBOARD_IMAGES_PATH}/`);
}

function removeManagedImageFile(item: PasteItem | undefined) {
	if (!item?.url || !isManagedPasteboardImagePath(item.url)) {
		return;
	}

	try {
		if (solNative.exists(item.url)) {
			solNative.del(item.url);
		}
	} catch (e) {
		captureException(e);
	}
}

function cleanupOrphanedManagedImageFiles(items: PasteItem[]) {
	try {
		if (!solNative.exists(MANAGED_PASTEBOARD_IMAGES_PATH)) {
			return;
		}

		const referencedPaths = new Set(
			items
				.map((item) => item.url)
				.filter((path): path is string => isManagedPasteboardImagePath(path)),
		);

		const files = solNative.ls(MANAGED_PASTEBOARD_IMAGES_PATH);
		for (const fileName of files) {
			const fullPath = `${MANAGED_PASTEBOARD_IMAGES_PATH}/${fileName}`;
			if (!referencedPaths.has(fullPath) && solNative.exists(fullPath)) {
				solNative.del(fullPath);
			}
		}
	} catch (e) {
		captureException(e);
	}
}

export const createClipboardStore = (root: IRootStore) => {
	let persistTimer: ReturnType<typeof setTimeout> | null = null;

	const store = makeAutoObservable({
		items: [] as PasteItem[],
		saveHistory: false,

		deleteItem: (index: number) => {
			if (index >= 0 && index < store.items.length) {
				removeManagedImageFile(store.items[index]);
				store.items.splice(index, 1);
			}
		},

		deleteAllItems: () => {
			store.items.forEach(removeManagedImageFile);
			store.items = [];
		},

		onFileCopied: (obj: {
			text: string;
			url: string;
			bundle: string | null;
		}) => {
			const newItem: PasteItem = {
				id: Date.now(),
				datetime: Date.now(),
				...obj,
			};

			const index = store.items.findIndex(
				(t) => t.url === newItem.url || (t.text && t.text === newItem.text),
			);
			if (index !== -1) {
				const newItems = [...store.items];
				const [existing] = newItems.splice(index, 1);
				if (existing) {
					existing.datetime = Date.now();
					existing.bundle = obj.bundle ?? existing.bundle;
					newItems.unshift(existing);
					store.items = newItems;
				}
				return;
			}

			store.items.unshift(newItem);
			store.removeLastItemIfNeeded();
		},

		onTextCopied: (obj: { text: string; bundle: string | null }) => {
			if (!obj.text) {
				return;
			}

			const newItem: PasteItem = {
				id: Date.now(),
				datetime: Date.now(),
				...obj,
			};

			const index = store.items.findIndex((t) => t.text === newItem.text);
			if (index !== -1) {
				const newItems = [...store.items];
				const [existing] = newItems.splice(index, 1);
				if (existing) {
					existing.datetime = Date.now();
					existing.bundle = obj.bundle ?? existing.bundle;
					newItems.unshift(existing);
					store.items = newItems;
				}
				return;
			}

			store.items.unshift(newItem);
			store.removeLastItemIfNeeded();
		},

		get clipboardItems(): PasteItem[] {
			const items = store.items;

			if (!root.ui.query || root.ui.focusedWidget !== Widget.CLIPBOARD) {
				return items;
			}

			const query = root.ui.query.trim();
			if (!query) {
				return items;
			}

			const queryTokens = query.toLowerCase().split(/\s+/).filter(Boolean);
			const results: { item: PasteItem; tier: number; score: number }[] = [];

			for (let i = 0; i < items.length; i++) {
				const item = items[i];
				const match = matchItem(item, query, queryTokens);
				if (match.matched) {
					results.push({
						item,
						tier: match.tier,
						score: match.score,
					});
				}
			}

			results.sort((a, b) => {
				// 1. Primary quality tier
				if (a.tier !== b.tier) {
					return a.tier - b.tier;
				}
				// 2. Fuzzy score within tier 4
				if (a.tier === 4 && a.score !== b.score) {
					return b.score - a.score;
				}
				// 3. Definitive tie-breaker: Recency (datetime DESC)
				const dtA = a.item.datetime || a.item.id || 0;
				const dtB = b.item.datetime || b.item.id || 0;
				return dtB - dtA;
			});

			return results.map((r) => r.item);
		},

		removeLastItemIfNeeded: () => {
			if (store.items.length > MAX_ITEMS) {
				const removedItem = store.items[store.items.length - 1];
				removeManagedImageFile(removedItem);
				store.items = store.items.slice(0, MAX_ITEMS);
			}
		},

		popToTop: (itemOrIndex: PasteItem | number) => {
			let index = -1;
			if (typeof itemOrIndex === "object" && itemOrIndex !== null) {
				index = store.items.findIndex(
					(t) => t.id === itemOrIndex.id || t.text === itemOrIndex.text,
				);
			} else if (typeof itemOrIndex === "number") {
				index = itemOrIndex;
			}

			if (index >= 0 && index < store.items.length) {
				const newItems = [...store.items];
				const [item] = newItems.splice(index, 1);
				if (item) {
					item.datetime = Date.now();
					newItems.unshift(item);
					store.items = newItems;
				}
			}
		},

		setSaveHistory: (v: boolean) => {
			store.saveHistory = v;
			if (!v) {
				writeClipboardHistory([]);
				try {
					solNative.securelyStore("@sol.clipboard_history_v2", "");
				} catch (_e) {}
			} else {
				schedulePersist();
			}
		},

		cleanUp: () => {
			if (persistTimer) {
				clearTimeout(persistTimer);
			}
			onTextCopiedListener?.remove();
			onTextCopiedListener = undefined;
			onFileCopiedListener?.remove();
			onFileCopiedListener = undefined;
		},
	});

	onTextCopiedListener = solNative.addListener(
		"onTextCopied",
		store.onTextCopied,
	);
	onFileCopiedListener = solNative.addListener(
		"onFileCopied",
		store.onFileCopied,
	);

	const hydrate = async () => {
		const persistedState = await readPersistedStore<{
			saveHistory?: boolean;
		}>("clipboard");

		if (persistedState) {
			store.saveHistory = persistedState.saveHistory ?? false;
		}

		if (store.saveHistory) {
			// 1. First try reading from local JSON file
			let items = readClipboardHistory();

			// 2. Migration fallback from legacy macOS Keychain
			if (!items) {
				try {
					const legacyKeychainEntry = await solNative.securelyRetrieve(
						"@sol.clipboard_history_v2",
					);
					if (legacyKeychainEntry) {
						const parsed = JSON.parse(legacyKeychainEntry);
						if (Array.isArray(parsed) && parsed.length > 0) {
							items = parsed;
							writeClipboardHistory(items);
							// Clear the large keychain payload to relieve securityd
							solNative.securelyStore("@sol.clipboard_history_v2", "");
						}
					}
				} catch (e) {
					console.warn("Keychain clipboard history migration failed:", e);
				}
			}

			if (items && Array.isArray(items)) {
				const normalizedItems: PasteItem[] = items.map((item: any) => ({
					...item,
					datetime:
						typeof item.datetime === "number" && !Number.isNaN(item.datetime)
							? item.datetime
							: item.id || Date.now(),
				}));
				runInAction(() => {
					store.items = normalizedItems;
				});
				cleanupOrphanedManagedImageFiles(normalizedItems);
			} else {
				cleanupOrphanedManagedImageFiles([]);
			}
		} else {
			cleanupOrphanedManagedImageFiles([]);
		}
	};

	const persistNow = () => {
		if (store.saveHistory) {
			const itemsToPersist = store.items.map((item) => ({
				...item,
				datetime:
					typeof item.datetime === "number" && !Number.isNaN(item.datetime)
						? item.datetime
						: item.id || Date.now(),
			}));
			try {
				writeClipboardHistory(itemsToPersist);
			} catch (e) {
				console.warn("Could not persist clipboard history to file:", e);
			}
		}

		try {
			writePersistedStore("clipboard", {
				saveHistory: store.saveHistory,
			});
		} catch {
			console.warn("Could not persist clipboard store config");
		}
	};

	const schedulePersist = () => {
		if (persistTimer) {
			clearTimeout(persistTimer);
		}
		persistTimer = setTimeout(() => {
			persistNow();
		}, 300);
	};

	hydrate().then(() => {
		autorun(() => {
			// Track store.items and store.saveHistory for persistence
			const _ = store.items.length;
			const __ = store.saveHistory;
			schedulePersist();
		});
	});

	return store;
};
