import { describe, expect, test } from "vitest";
import { fuzzyFilter, fuzzyScore } from "./util-fuzzy";

describe("fuzzyScore", () => {
    test("empty query matches everything with neutral score", () => {
        expect(fuzzyScore("", "compose.yaml")).toBe(0);
        expect(fuzzyScore("   ", "anything")).toBe(0);
    });

    test("subsequence matching", () => {
        expect(fuzzyScore("cyml", "compose.yaml")).not.toBeNull();
        expect(fuzzyScore("zzz", "compose.yaml")).toBeNull();
    });

    test("prefix beats mid-word", () => {
        const prefix = fuzzyScore("co", "compose.yaml") ?? 0;
        const middle = fuzzyScore("se", "compose.yaml") ?? 0;
        expect(prefix).toBeGreaterThan(middle);
    });

    test("word-start bonus after separators", () => {
        const afterSlash = fuzzyScore("re", "data/redis.conf") ?? 0;
        const midWord = fuzzyScore("ed", "data/redis.conf") ?? 0;
        expect(afterSlash).toBeGreaterThan(midWord);
    });

    test("contiguous streaks score higher than scattered matches", () => {
        const contig = fuzzyScore("env", "prod.env") ?? 0;
        const spread = fuzzyScore("evn", "environment") ?? 0;
        expect(contig).toBeGreaterThan(spread);
    });

    test("shorter candidates win on otherwise-equal scores", () => {
        expect(fuzzyScore("co", "conf")).toBeGreaterThan(fuzzyScore("co", "compose.yaml") ?? 0);
    });

    test("case-insensitive", () => {
        expect(fuzzyScore("ENV", "prod.env")).toEqual(fuzzyScore("env", "prod.env"));
    });
});

describe("fuzzyFilter", () => {
    const items = [
        { label: "compose.yaml" },
        { label: ".env" },
        { label: "data/redis.conf" },
    ];

    test("empty query keeps everything", () => {
        expect(fuzzyFilter("", items)).toHaveLength(3);
    });

    test("filters non-matching and orders by score", () => {
        const r = fuzzyFilter("env", items);
        expect(r.map((i) => i.label)).toEqual([ ".env" ]);
    });

    test("does not mutate input", () => {
        const copy = items.slice();
        fuzzyFilter("conf", items);
        expect(items).toEqual(copy);
    });
});
