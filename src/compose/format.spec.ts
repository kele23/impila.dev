import { describe, expect, it } from "vitest";
import { formatComposeText } from "./format";

describe("formatComposeText", () => {
    it("normalises indentation", async () => {
        const res = await formatComposeText("services:\n  a:\n      image: x\n");
        expect(res.ok).toBe(true);
        expect(res.changed).toBe(true);
        expect(res.text).toBe("services:\n  a:\n    image: x\n");
    });

    it("is idempotent", async () => {
        const first = await formatComposeText("services:\n  a:\n    image: x\n");
        const second = await formatComposeText(first.text ?? "");
        expect(second.changed).toBe(false);
        expect(second.text).toBe(first.text);
    });

    it("keeps comments", async () => {
        const res = await formatComposeText("# keep me\nservices:\n  a:\n    image: x\n");
        expect(res.ok).toBe(true);
        expect(res.text).toContain("# keep me");
    });

    it("fails without throwing on invalid YAML", async () => {
        const res = await formatComposeText("services: [1,\n");
        expect(res.ok).toBe(false);
        expect(typeof res.error).toBe("string");
    });

    it("rejects duplicate map keys instead of silently keeping them", async () => {
        const res = await formatComposeText("services:\n  web:\n    image: a\n  web:\n    image: b\n");
        expect(res.ok).toBe(false);
        expect(res.error).toContain("Map keys must be unique");
    });
});
