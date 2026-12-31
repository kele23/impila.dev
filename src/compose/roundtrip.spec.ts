import { describe, expect, it } from "vitest";
import { parseDocument } from "yaml";
import { collectDiagnostics } from "./diagnostics";
import { INVALID_FIXTURES, VALID_FIXTURES, type InvalidFixtureName, type ValidFixtureName } from "./fixtures";
import { formatComposeText } from "./format";
import { collectNames, completionsFor } from "./schema";

interface ValidMeta {
    /** True when the fixture is already in canonical formatter output. */
    canonical: boolean;
    services: string[];
    volumes?: string[];
    networks?: string[];
}

const VALID_META: Record<ValidFixtureName, ValidMeta> = {
    "anchors-extends": {
        canonical: true,
        services: ["base", "worker", "scheduler"],
        networks: ["app"],
    },
    "edge-cases": {
        canonical: true,
        services: ["api-gateway", "database", "cache.service"],
        volumes: ["shared", "db"],
        networks: ["edge", "ops_net"],
    },
    "messy-valid": {
        canonical: false,
        services: ["web", "api", "db"],
        volumes: ["static", "db-data"],
        networks: ["front"],
    },
    "volumes-secrets-configs": {
        canonical: true,
        services: ["grafana", "postgres"],
        volumes: ["grafana-data", "postgres-data", "metrics-backup"],
        networks: ["backend", "frontend"],
    },
    "web-app": {
        canonical: true,
        services: ["proxy", "api", "db", "cache"],
        volumes: ["db-data", "cache-data", "uploads", "static"],
        networks: ["front", "back"],
    },
};

interface DiagnosticExpectation {
    key: string;
    severity: "error" | "warning";
    params?: Record<string, string>;
    /** Exact source text covered by the diagnostic range. */
    slice?: string;
    /** Substring expected in params.message for YAML parse errors. */
    messageIncludes?: string;
}

interface InvalidMeta {
    format: "ok" | "fails";
    diagnostics: DiagnosticExpectation[];
}

const INVALID_META: Record<InvalidFixtureName, InvalidMeta> = {
    "broken-syntax": {
        format: "fails",
        diagnostics: [{ key: "composeDiag.parseError", severity: "error" }],
    },
    "duplicate-keys": {
        format: "fails",
        diagnostics: [{ key: "composeDiag.parseError", severity: "error", messageIncludes: "Map keys must be unique" }],
    },
    "duplicate-property": {
        format: "fails",
        diagnostics: [{ key: "composeDiag.parseError", severity: "error", messageIncludes: "Map keys must be unique" }],
    },
    "no-services": {
        format: "ok",
        diagnostics: [{ key: "composeDiag.noServices", severity: "warning" }],
    },
    "unknown-refs": {
        format: "ok",
        diagnostics: [
            { key: "composeDiag.undefinedService", severity: "error", params: { name: "metrics", service: "web" }, slice: "metrics" },
            {
                key: "composeDiag.undefinedNetwork",
                severity: "error",
                params: { name: "monitoring", service: "web" },
                slice: "monitoring",
            },
            {
                key: "composeDiag.undefinedService",
                severity: "error",
                params: { name: "database", service: "api" },
                slice: "database",
            },
            { key: "composeDiag.undefinedVolume", severity: "error", params: { name: "queue", service: "worker" }, slice: "queue" },
        ],
    },
};

async function stableFormat(text: string): Promise<string> {
    const first = await formatComposeText(text);
    expect(first.ok, first.error).toBe(true);
    const formatted = first.text ?? "";
    const second = await formatComposeText(formatted);
    expect(second.ok, second.error).toBe(true);
    expect(second.changed).toBe(false);
    expect(second.text).toBe(formatted);
    return formatted;
}

function expectDiagnostics(text: string, expected: DiagnosticExpectation[]): void {
    const diagnostics = collectDiagnostics(text);
    expect(diagnostics).toHaveLength(expected.length);
    diagnostics.forEach((diag, index) => {
        const want = expected[index];
        expect(diag.messageKey).toBe(want.key);
        expect(diag.severity).toBe(want.severity);
        expect(diag.from).toBeGreaterThanOrEqual(0);
        expect(diag.to).toBeGreaterThan(diag.from);
        expect(diag.to).toBeLessThanOrEqual(text.length);
        if (want.params) {
            expect(diag.params).toEqual(want.params);
        }
        if (want.slice) {
            expect(text.slice(diag.from, diag.to)).toBe(want.slice);
        }
        if (want.messageIncludes) {
            expect(diag.params.message).toContain(want.messageIncludes);
        } else if (want.key === "composeDiag.parseError") {
            expect(diag.params.message).toBeTruthy();
        }
    });
}

describe.each(Object.entries(VALID_FIXTURES) as [ValidFixtureName, string][])("valid fixture %s", (name, text) => {
    const meta = VALID_META[name];

    it("parses cleanly and has no diagnostics before and after formatting", async () => {
        const parsed = parseDocument(text);
        expect(parsed.errors).toEqual([]);
        expect(collectDiagnostics(text)).toEqual([]);

        const formatted = await formatComposeText(text);
        expect(formatted.ok, formatted.error).toBe(true);
        const output = formatted.text ?? "";
        if (meta.canonical) {
            expect(formatted.changed).toBe(false);
            expect(output).toBe(text);
        } else {
            expect(formatted.changed).toBe(true);
        }

        const reparsed = parseDocument(output);
        expect(reparsed.errors).toEqual([]);
        expect(collectDiagnostics(output)).toEqual([]);
        expect(reparsed.toJS()).toEqual(parsed.toJS());
    });

    it("is stable under repeated formatting", async () => {
        const formatted = await stableFormat(text);
        expect(await formatComposeText(formatted)).toMatchObject({ ok: true, changed: false, text: formatted });
    });

    it("keeps declared names available to completions after formatting", async () => {
        const formatted = await stableFormat(text);
        expect(collectNames(formatted, "services")).toEqual(meta.services);
        expect(collectNames(formatted, "volumes")).toEqual(meta.volumes ?? []);
        expect(collectNames(formatted, "networks")).toEqual(meta.networks ?? []);

        const scopes = [
            ["depends_on", meta.services],
            ["volumes", meta.volumes],
            ["networks", meta.networks],
        ] as const;
        for (const [key, expected] of scopes) {
            if (!expected) {
                continue;
            }
            const labels = completionsFor({ path: ["services", meta.services[0], key], phase: "value", listItem: true }, formatted).map(
                (option) => option.label,
            );
            expect(labels, `${name}: ${key}`).toEqual(expected);
        }
    });
});

describe.each(Object.entries(INVALID_FIXTURES) as [InvalidFixtureName, string][])("invalid fixture %s", (name, text) => {
    const meta = INVALID_META[name];

    it("reports meaningful diagnostics", () => {
        expectDiagnostics(text, meta.diagnostics);
    });

    it("round-trips the diagnostics through formatting when the YAML is valid", async () => {
        const formatted = await formatComposeText(text);
        if (meta.format === "fails") {
            expect(formatted.ok).toBe(false);
            expect(formatted.error).toBeTruthy();
            for (const diag of meta.diagnostics) {
                if (diag.messageIncludes) {
                    expect(formatted.error).toContain(diag.messageIncludes);
                }
            }
            return;
        }

        expect(formatted.ok, formatted.error).toBe(true);
        const output = formatted.text ?? "";
        expect(parseDocument(output).errors).toEqual([]);
        expect(parseDocument(output).toJS()).toEqual(parseDocument(text).toJS());
        expectDiagnostics(output, meta.diagnostics);

        const second = await formatComposeText(output);
        expect(second.ok).toBe(true);
        expect(second.changed).toBe(false);
        expect(second.text).toBe(output);
    });
});
