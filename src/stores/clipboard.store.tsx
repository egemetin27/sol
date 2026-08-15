import { captureException } from "@sentry/react-native";
import { solNative } from "lib/SolNative";
import { autorun, makeAutoObservable, runInAction } from "mobx";
import { Clipboard, type EmitterSubscription } from "react-native";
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

function levenshtein(a: string, b: string): number {
	if (a === b) return 0;
	if (!a.length) return b.length;
	if (!b.length) return a.length;

	const aLen = a.length;
	const bLen = b.length;
	const prevRow: number[] = new Array(bLen + 1);
	const currRow: number[] = new Array(bLen + 1);

	for (let j = 0; j <= bLen; j++) {
		prevRow[j] = j;
	}

	for (let i = 1; i <= aLen; i++) {
		currRow[0] = i;
		const aChar = a[i - 1];
		for (let j = 1; j <= bLen; j++) {
			const cost = aChar === b[j - 1] ? 0 : 1;
			currRow[j] = Math.min(
				prevRow[j] + 1, // deletion
				currRow[j - 1] + 1, // insertion
				prevRow[j - 1] + cost, // substitution
			);
		}
		for (let j = 0; j <= bLen; j++) {
			prevRow[j] = currRow[j];
		}
	}
	return prevRow[bLen];
}

function isWordTypoMatch(queryToken: string, word: string): boolean {
	const qLen = queryToken.length;
	if (qLen < 3) return false;

	const maxDist = qLen <= 5 ? 1 : 2;

	// 1. Direct word comparison if similar length
	if (Math.abs(word.length - qLen) <= maxDist) {
		if (levenshtein(queryToken, word) <= maxDist) {
			return true;
		}
	}

	// 2. Word prefix typo comparison (e.g. "bond" vs "bindkey".slice(0, 4) -> "bind")
	if (word.length >= qLen) {
		const prefix = word.slice(0, qLen);
		if (levenshtein(queryToken, prefix) <= maxDist) {
			return true;
		}
		if (word.length >= qLen + 1) {
			const prefixPlus = word.slice(0, qLen + 1);
			if (levenshtein(queryToken, prefixPlus) <= maxDist) {
				return true;
			}
		}
		if (qLen > 3) {
			const prefixMinus = word.slice(0, qLen - 1);
			if (levenshtein(queryToken, prefixMinus) <= maxDist) {
				return true;
			}
		}
	}

	return false;
}

function isAcronymMatch(query: string, wordSegments: string[]): boolean {
	if (query.length < 2 || wordSegments.length < query.length) return false;
	const initials = wordSegments.map((w) => w[0]).join("");
	return initials.includes(query);
}

function isTightIntraWordFuzzy(query: string, word: string): boolean {
	if (query.length < 3 || word.length < query.length) return false;
	let qIdx = 0;
	let firstMatch = -1;
	let lastMatch = -1;

	for (let wIdx = 0; wIdx < word.length && qIdx < query.length; wIdx++) {
		if (word[wIdx] === query[qIdx]) {
			if (firstMatch === -1) firstMatch = wIdx;
			lastMatch = wIdx;
			qIdx++;
		}
	}

	if (qIdx === query.length) {
		const span = lastMatch - firstMatch + 1;
		return span <= query.length + 3;
	}
	return false;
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

	// Tier 3: Full query exact continuous substring
	if (text.includes(q)) {
		return { matched: true, tier: 3, score: 700 };
	}

	// Tier 4: All individual query tokens are substrings (AND condition)
	const allTokensAreSubstrings = queryTokens.every((token) =>
		text.includes(token),
	);
	if (allTokensAreSubstrings) {
		return { matched: true, tier: 4, score: 600 };
	}

	// Tier 5: Acronym match across word segments (e.g. "gco" -> "git checkout")
	if (isAcronymMatch(q, wordSegments)) {
		return { matched: true, tier: 5, score: 500 };
	}

	// Tier 6: Typo / Levenshtein match across word segments (e.g. "bond" -> "bindkey")
	const allTokensMatchTypo = queryTokens.every((token) =>
		wordSegments.some((word) => isWordTypoMatch(token, word)),
	);
	if (allTokensMatchTypo) {
		return { matched: true, tier: 6, score: 400 };
	}

	// Tier 7: Tight intra-word fuzzy match (e.g. "xcd" -> "xcode")
	const allTokensMatchIntraWord = queryTokens.every((token) =>
		wordSegments.some((word) => isTightIntraWordFuzzy(token, word)),
	);
	if (allTokensMatchIntraWord) {
		return { matched: true, tier: 7, score: 300 };
	}

	return { matched: false, tier: 99, score: 0 };
}

export function isImageClipboardPath(path: string | null | undefined): boolean {
	if (!path) {
		return false;
	}
	const lower = path.toLowerCase();
	return (
		lower.endsWith(".png") ||
		lower.endsWith(".jpg") ||
		lower.endsWith(".jpeg") ||
		lower.endsWith(".tif") ||
		lower.endsWith(".tiff")
	);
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

		deleteItem: (itemOrIndex: PasteItem | number) => {
			let index = -1;
			if (typeof itemOrIndex === "object" && itemOrIndex !== null) {
				index = store.items.findIndex(
					(t) => t.id === itemOrIndex.id || t.text === itemOrIndex.text,
				);
			} else if (typeof itemOrIndex === "number") {
				const filteredItem = store.clipboardItems[itemOrIndex];
				if (filteredItem) {
					index = store.items.findIndex(
						(t) =>
							t.id === filteredItem.id ||
							(t.text && t.text === filteredItem.text),
					);
				} else {
					index = itemOrIndex;
				}
			}

			if (index >= 0 && index < store.items.length) {
				removeManagedImageFile(store.items[index]);
				store.items.splice(index, 1);
				if (
					root.ui.selectedIndex >= store.clipboardItems.length &&
					store.clipboardItems.length > 0
				) {
					root.ui.setSelectedIndex(store.clipboardItems.length - 1);
				}
			}
		},

		copyToClipboard: (itemOrIndex?: PasteItem | number) => {
			let item: PasteItem | undefined;
			if (typeof itemOrIndex === "object" && itemOrIndex !== null) {
				item = itemOrIndex;
			} else if (typeof itemOrIndex === "number") {
				item = store.clipboardItems[itemOrIndex] ?? store.items[itemOrIndex];
			} else {
				item = store.clipboardItems[root.ui.selectedIndex];
			}

			if (!item) {
				return;
			}

			if (item.text) {
				Clipboard.setString(item.text);
			}
			store.popToTop(item);
			solNative.showToast("Copied to clipboard", "success", 2);
			solNative.hideWindow();
		},

		pasteItem: (itemOrIndex?: PasteItem | number) => {
			let item: PasteItem | undefined;
			if (typeof itemOrIndex === "object" && itemOrIndex !== null) {
				item = itemOrIndex;
			} else if (typeof itemOrIndex === "number") {
				item = store.clipboardItems[itemOrIndex] ?? store.items[itemOrIndex];
			} else {
				item = store.clipboardItems[root.ui.selectedIndex];
			}

			if (!item) {
				return;
			}

			if (root.keystroke.isPasting) {
				return;
			}
			root.keystroke.isPasting = true;
			setTimeout(() => {
				root.keystroke.isPasting = false;
			}, 500);

			store.popToTop(item);
			if (isImageClipboardPath(item.url)) {
				solNative.pasteImageToFrontmostApp(item.url as string);
			} else if (item.text) {
				solNative.pasteToFrontmostApp(item.text);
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
