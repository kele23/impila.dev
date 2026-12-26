import { describe, expect, it } from "vitest";
import { collectDiagnostics, type ComposeDiagnostic } from "./diagnostics";

const CLEAN = [
    "version: '3.8'",
    "services:",
    "  web:",
    "    image: nginx",
    "    depends_on:",
    "      - db",
    "    volumes:",
    "      - data:/usr/share/nginx",
    "      - ./host:/mnt",
    "    networks:",
    "      - front",
    "  db:",
    "    image: postgres",
    "volumes:",
    "  data:",
    "networks:",
    "  front:",
    "",
].join("\n");

const keys = (text : string) => collectDiagnostics(text).map((d) => d.messageKey);
const byKey = (text : string, key : string) => collectDiagnostics(text).filter((d) => d.messageKey === key);

describe("collectDiagnostics — parse errors", () => {
    it("accepts an empty document", () => {
        expect(collectDiagnostics("")).toEqual([]);
        expect(collectDiagnostics("  \n")).toEqual([]);
    });

    it("flags a tab character with a document range", () => {
        const text = "services:\n\tweb: {}\n";
        const list = collectDiagnostics(text);
        expect(list).toHaveLength(1);
        expect(list[0].severity).toBe("error");
        expect(list[0].messageKey).toBe("composeDiag.parseError");
        expect(text.slice(list[0].from, list[0].to)).toContain("\t");
    });

    it("short-circuits reference checks while the YAML is broken", () => {
        const text = "services:\n  web:\n    depends_on: [missing\n";
        expect(keys(text).every((k) => k === "composeDiag.parseError")).toBe(true);
    });
});

describe("collectDiagnostics — service references", () => {
    it("accepts a clean compose file", () => {
        expect(collectDiagnostics(CLEAN)).toEqual([]);
    });

    it("catches unknown depends_on list entries", () => {
        const text = "services:\n  web:\n    image: x\n    depends_on:\n      - db\n";
        const found = byKey(text, "composeDiag.undefinedService");
        expect(found).toHaveLength(1);
        expect(found[0].params).toEqual({ name: "db",
            service: "web" });
        expect(text.slice(found[0].from, found[0].to)).toBe("db");
    });

    it("catches unknown depends_on map keys", () => {
        const text = [
            "services:",
            "  web:",
            "    image: x",
            "    depends_on:",
            "      database:",
            "        condition: service_healthy",
            "",
        ].join("\n");
        const found = byKey(text, "composeDiag.undefinedService");
        expect(found).toHaveLength(1);
        expect(text.slice(found[0].from, found[0].to)).toBe("database");
    });

    it("leaves declared targets alone in either form", () => {
        const list = [
            "services:",
            "  web:",
            "    image: x",
            "    depends_on:",
            "      db:",
            "        condition: service_started",
            "  db:",
            "    image: y",
            "",
        ].join("\n");
        expect(collectDiagnostics(list)).toEqual([]);
    });
});

describe("collectDiagnostics — volumes and networks", () => {
    it("catches an undeclared named volume but not bind paths", () => {
        const text = "services:\n  web:\n    image: x\n    volumes:\n      - cache:/data\n      - ./src:/app\n      - /var/run/docker.sock:/var/run/docker.sock\n";
        const found = byKey(text, "composeDiag.undefinedVolume");
        expect(found).toHaveLength(1);
        expect(text.slice(found[0].from, found[0].to)).toBe("cache");
    });

    it("treats variable-prefixed hosts as binds, not named volumes", () => {
        const text = [
            "services:",
            "  web:",
            "    image: x",
            "    volumes:",
            "      - ${NAS_LOCATION}/Immich/library:/data",
            "      - $HOME/cache:/other",
            "      - model-cache:/var/lib/model",
            "",
        ].join("\n");
        const found = byKey(text, "composeDiag.undefinedVolume");
        expect(found).toHaveLength(1);
        expect(found[0].params.name).toBe("model-cache");
    });

    it("accepts a declared named volume, including external ones", () => {
        const text = [
            "services:",
            "  web:",
            "    image: x",
            "    volumes:",
            "      - cache:/data",
            "volumes:",
            "  cache:",
            "    external: true",
            "",
        ].join("\n");
        expect(collectDiagnostics(text)).toEqual([]);
    });

    it("catches undeclared networks in both list and map form", () => {
        const text = [
            "services:",
            "  a:",
            "    image: x",
            "    networks:",
            "      - ghost",
            "  b:",
            "    image: y",
            "    networks:",
            "      phantom:",
            "        aliases: [p]",
            "",
        ].join("\n");
        const found = byKey(text, "composeDiag.undefinedNetwork");
        expect(found).toHaveLength(2);
        expect(text.slice(found[0].from, found[0].to)).toBe("ghost");
        expect(text.slice(found[1].from, found[1].to)).toBe("phantom");
    });

    it("accepts declared networks", () => {
        const text = [
            "services:",
            "  a:",
            "    image: x",
            "    networks:",
            "      - net",
            "networks:",
            "  net:",
            "",
        ].join("\n");
        expect(collectDiagnostics(text)).toEqual([]);
    });
});

describe("collectDiagnostics — structure", () => {
    it("warns when no services are declared", () => {
        const list : ComposeDiagnostic[] = collectDiagnostics("version: '3.8'\n");
        expect(list).toHaveLength(1);
        expect(list[0].severity).toBe("warning");
        expect(list[0].messageKey).toBe("composeDiag.noServices");
    });

    it("sorts diagnostics by document position", () => {
        const text = [
            "services:",
            "  web:",
            "    image: x",
            "    volumes:",
            "      - gone:/data",
            "    networks:",
            "      - phantom",
            "",
        ].join("\n");
        const list = collectDiagnostics(text);
        expect(list).toHaveLength(2);
        expect(list[0].from).toBeLessThan(list[1].from);
    });
});
