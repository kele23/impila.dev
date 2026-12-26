import { describe, expect, it } from "vitest";
import { collectNames, completionsFor, resolveContext } from "./schema";

const DOC = [
    "name: demo",
    "services:",
    "  web:",
    "    image: nginx",
    "    depends_on:",
    "      api:",
    "        condition: ",
    "  api:",
    "    restart: ",
    "volumes:",
    "  db:",
    "    driver: ",
    "networks:",
    "  public:",
].join("\n");

describe("resolveContext", () => {
    it("root level", () => {
        const ctx = resolveContext("", 0, 0);
        expect(ctx).toMatchObject({ path: [],
            phase: "key",
            listItem: false });
    });

    it("service property line", () => {
        const ctx = resolveContext(DOC, 8, 12);
        expect(ctx.path).toEqual([ "services", "api", "restart" ]);
        expect(ctx.phase).toBe("value");
    });

    it("strips partial key", () => {
        const text = "services:\n  web:\n    por";
        const ctx = resolveContext(text, 2, 7);
        expect(ctx.path).toEqual([ "services", "web" ]);
        expect(ctx.phase).toBe("key");
    });

    it("list item flag", () => {
        const text = "services:\n  web:\n    volumes:\n      - ";
        const ctx = resolveContext(text, 3, 8);
        expect(ctx.listItem).toBe(true);
        expect(ctx.path).toEqual([ "services", "web", "volumes" ]);
    });
});

describe("completionsFor", () => {
    it("top-level keys", () => {
        const opts = completionsFor(resolveContext("", 0, 0), "");
        const labels = opts.map((o) => o.label);
        expect(labels).toContain("services");
        expect(labels).toContain("volumes");
        expect(labels).toContain("name");
    });

    it("service properties", () => {
        const text = "services:\n  web:\n    ";
        const labels = completionsFor(resolveContext(text, 2, 4), text).map((o) => o.label);
        expect(labels).toContain("image");
        expect(labels).toContain("depends_on");
        expect(labels).toContain("healthcheck");
    });

    it("curated restart values", () => {
        const labels = completionsFor(resolveContext(DOC, 8, 12), DOC).map((o) => o.label);
        expect(labels).toEqual([ "no", "always", "on-failure", "unless-stopped" ]);
    });

    it("depends_on condition values", () => {
        const ctx = resolveContext(DOC, 6, 18);
        expect(ctx.path).toEqual([ "services", "web", "depends_on", "api", "condition" ]);
        const labels = completionsFor(ctx, DOC).map((o) => o.label);
        expect(labels).toContain("service_healthy");
    });

    it("volume properties via $defs", () => {
        const text = "volumes:\n  db:\n    ";
        const labels = completionsFor(resolveContext(text, 2, 4), text).map((o) => o.label);
        expect(labels).toContain("driver");
        expect(labels).toContain("external");
    });

    it("named volumes suggested on list items", () => {
        const ctx = { path: [ "services", "web", "volumes" ],
            phase: "value",
            listItem: true } as const;
        const labels = completionsFor(ctx, DOC).map((o) => o.label);
        expect(labels).toContain("db");
    });
});

describe("collectNames", () => {
    it("declared services/volumes/networks", () => {
        expect(collectNames(DOC, "services")).toEqual([ "web", "api" ]);
        expect(collectNames(DOC, "volumes")).toEqual([ "db" ]);
        expect(collectNames(DOC, "networks")).toEqual([ "public" ]);
    });
});
