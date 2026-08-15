// Test search logic for clipboard items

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

function extractWordSegments(text: string): string[] {
	const words: string[] = [];
	const rawTokens = text.split(/[\s_\-./\\:@()[\]{}?&=,;`'"<>|#+*~!^%]+/);
	for (const token of rawTokens) {
		if (!token) continue;
		const lower = token.toLowerCase();
		if (!words.includes(lower)) {
			words.push(lower);
		}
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
		// Also check prefix +- 1 for insertion/deletion typos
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
		// Span must not be excessively stretched within the word
		const span = lastMatch - firstMatch + 1;
		return span <= query.length + 3;
	}
	return false;
}

type MatchResult = {
	matched: boolean;
	tier: number;
	score: number;
};

function matchItem(
	text: string,
	query: string,
	queryTokens: string[],
): MatchResult {
	const textLower = (text || "").toLowerCase();
	const qLower = query.toLowerCase();

	// Tier 0: Exact match
	if (textLower === qLower) {
		return { matched: true, tier: 0, score: 1000 };
	}

	// Tier 1: Exact prefix
	if (textLower.startsWith(qLower)) {
		return { matched: true, tier: 1, score: 900 };
	}

	const wordSegments = extractWordSegments(text || "");

	// Tier 2: Delimiter / word-boundary prefix match (all query tokens match start of a word)
	const allTokensMatchWordStart = queryTokens.every((token) =>
		wordSegments.some((word) => word.startsWith(token)),
	);
	if (allTokensMatchWordStart) {
		return { matched: true, tier: 2, score: 800 };
	}

	// Tier 3: Full query exact continuous substring
	if (textLower.includes(qLower)) {
		return { matched: true, tier: 3, score: 700 };
	}

	// Tier 4: All individual query tokens are substrings (AND condition)
	const allTokensAreSubstrings = queryTokens.every((token) =>
		textLower.includes(token),
	);
	if (allTokensAreSubstrings) {
		return { matched: true, tier: 4, score: 600 };
	}

	// Tier 5: Acronym match across word segments (e.g., "gco" -> "git checkout")
	if (isAcronymMatch(qLower, wordSegments)) {
		return { matched: true, tier: 5, score: 500 };
	}

	// Tier 6: Typo / Levenshtein match across word segments (e.g., "bond" -> "bindkey")
	const allTokensMatchTypo = queryTokens.every((token) =>
		wordSegments.some((word) => isWordTypoMatch(token, word)),
	);
	if (allTokensMatchTypo) {
		return { matched: true, tier: 6, score: 400 };
	}

	// Tier 7: Tight intra-word fuzzy match (e.g., "xcd" -> "xcode")
	const allTokensMatchIntraWord = queryTokens.every((token) =>
		wordSegments.some((word) => isTightIntraWordFuzzy(token, word)),
	);
	if (allTokensMatchIntraWord) {
		return { matched: true, tier: 7, score: 300 };
	}

	return { matched: false, tier: 99, score: 0 };
}

// Tests
const items = [
	{
		id: 1,
		text: "$ xcodebuild -workspace macos/sol.xcworkspace -scheme debug -configuration Debug build\n** BUILD SUCCEEDED **",
		datetime: 100,
	},
	{
		id: 2,
		text: "bindkey '^U' backward-kill-line",
		datetime: 50,
	},
];

console.log("--- TEST QUERY: 'bond' ---");
for (const it of items) {
	const res = matchItem(it.text, "bond", ["bond"]);
	console.log(`Item "${it.text.slice(0, 30)}..." -> matched: ${res.matched}, tier: ${res.tier}`);
}

console.log("\n--- TEST QUERY: 'bind' ---");
for (const it of items) {
	const res = matchItem(it.text, "bind", ["bind"]);
	console.log(`Item "${it.text.slice(0, 30)}..." -> matched: ${res.matched}, tier: ${res.tier}`);
}

console.log("\n--- TEST QUERY: 'xcd' ---");
for (const it of items) {
	const res = matchItem(it.text, "xcd", ["xcd"]);
	console.log(`Item "${it.text.slice(0, 30)}..." -> matched: ${res.matched}, tier: ${res.tier}`);
}

console.log("\n--- TEST QUERY: 'gcm' on 'git commit -m' ---");
console.log(matchItem("git commit -m 'feat: nice'", "gcm", ["gcm"]));
