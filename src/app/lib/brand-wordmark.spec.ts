import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const brandDir = path.join(repoRoot, "docs/brand/impila");
const svgDir = path.join(brandDir, "svg");
const dataSource = readFileSync(path.join(brandDir, "src/wordmark-data.mjs"), "utf8");
const partPaths = [...dataSource.matchAll(/"d": "([^"]+)"/g)].map((m) => m[1]);

function assertWellFormed(svg: string): void {
    const stack: string[] = [];
    const tags = /<(\/?)([A-Za-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;
    let match: RegExpExecArray | null;
    let count = 0;
    while ((match = tags.exec(svg))) {
        count += 1;
        const [, closing, name, , selfClosing] = match;
        if (closing) {
            expect(stack.pop()).toBe(name);
        } else if (!selfClosing) {
            stack.push(name);
        }
    }
    expect(count).toBeGreaterThan(0);
    expect(stack).toEqual([]);
}

const LOCKUPS = [
    ["lockup-dark.svg", 160, 64],
    ["lockup-light.svg", 160, 64],
    ["lockup-inline.svg", 160, 64],
    ["lockup-mono.svg", 160, 64],
    ["lockup-stacked-dark.svg", 132, 100],
    ["lockup-stacked-light.svg", 132, 100],
    ["lockup-stacked-inline.svg", 132, 100],
] as const;

describe("impila wordmark assets", () => {
    it("ships the canonical outlined paths for impil 500 and a 700", () => {
        expect(partPaths).toHaveLength(2);
        expect(partPaths[0]).toContain("M137 -1312");
        expect(partPaths[1]).toContain("M4244.6 20");
        expect(dataSource).toContain('"text": "impila"');
        expect(dataSource).toContain('"weight": 500');
        expect(dataSource).toContain('"weight": 700');
        expect(dataSource).toContain('"trackingEm": -0.035');
    });

    it("outlines every production lockup variant without live text", () => {
        const files = readdirSync(svgDir).filter((f) => f.startsWith("lockup-") && f.endsWith(".svg"));
        expect(files.sort()).toEqual(LOCKUPS.map(([f]) => f).sort());
        for (const [file, width, height] of LOCKUPS) {
            const svg = readFileSync(path.join(svgDir, file), "utf8");
            expect(svg, file).not.toMatch(/<text\b|<tspan\b|font-family/);
            expect(svg, file).not.toMatch(/NaN|undefined|Infinity/);
            expect(svg, file).toContain('xmlns="http://www.w3.org/2000/svg"');
            expect(svg, file).toContain(`viewBox="0 0 ${width} ${height}"`);
            expect(svg, file).toContain(`width="${width}" height="${height}"`);
            expect(svg, file).toContain('role="img"');
            expect(svg, file).toContain('aria-label="impila"');
            expect(svg, file).toMatch(/<title>impila [^<]+<\/title>/);
            expect(svg.match(/<path\b/g), file).toHaveLength(2);
            for (const d of partPaths) {
                expect(svg, file).toContain(d);
            }
            assertWellFormed(svg);
        }
    });

    it("keeps the app lockup on outlined paths", () => {
        const wordmark = readFileSync(path.join(repoRoot, "src/app/components/ui/BrandWordmark.vue"), "utf8");
        const lockup = readFileSync(path.join(repoRoot, "src/app/components/ui/BrandLockup.vue"), "utf8");
        expect(wordmark).not.toMatch(/<text\b|<tspan\b|font-family/);
        expect(wordmark).toContain('viewBox="0 0 4918.92 2048"');
        expect(wordmark).toContain('role="img"');
        expect(wordmark).toContain('aria-label="impila"');
        expect(wordmark.match(/<path\b/g)).toHaveLength(2);
        for (const d of partPaths) {
            expect(wordmark).toContain(d);
        }
        expect(lockup).toContain("<BrandWordmark");
        expect(lockup).not.toMatch(/<text\b|impil<\/span>|font-family/);
    });
});
