/**
 * Tiny fuzzy matcher for quick-open / command palette (no dependency).
 * Subsequence match with bonuses: contiguous streaks, word starts
 * (after / . - _ or space) and a mild length penalty. Spec beside.
 */

export interface FuzzyItem {
    label: string;
    meta?: string;
}

const WORD_STARTS = "/.-_ ";

/** Score of query inside text; null when the subsequence does not match. */
export function fuzzyScore(query: string, text: string): number | null {
    const q = query.toLowerCase().trim();
    if (q === "") {
        return 0;
    }
    const t = text.toLowerCase();

    let cursor = 0;
    let score = 0;
    let streak = 0;
    let prev = -2;

    for (const ch of q) {
        if (ch === " ") {
            continue; // spaces are soft separators
        }
        const found = t.indexOf(ch, cursor);
        if (found === -1) {
            return null;
        }
        streak = found === prev + 1 ? streak + 1 : 0;
        let bonus = streak;
        if (found === 0) {
            bonus += 3;
        } else if (WORD_STARTS.includes(t[found - 1])) {
            bonus += 2;
        }
        score += 1 + bonus;
        prev = found;
        cursor = found + 1;
    }

    return score - t.length * 0.01;
}

/** Items whose label matches, best first; empty query returns all. */
export function fuzzyFilter<T extends FuzzyItem>(query: string, items: T[]): T[] {
    if (query.trim() === "") {
        return items.slice();
    }
    return items
        .map((item) => ({ item,
            score: fuzzyScore(query, item.label) }))
        .filter((r): r is { item: T; score: number } => r.score !== null)
        .sort((a, b) => b.score - a.score)
        .map((r) => r.item);
}
