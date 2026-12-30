import { describe, expect, it, vi } from "vitest";
import type { Runtime } from "../runtime";
import { ValidationError } from "../util";
import { applyGeneralSettings } from "./general-settings";

function makeRuntime() {
    const setSettings = vi.fn(async () => undefined);
    const getSettings = vi.fn(async () => ({}) as Record<string, unknown>);
    const runtime = {
        settings: { getSettings, setSettings },
        terminalService: { getTerminal: vi.fn() },
    } as unknown as Runtime;
    return { runtime, setSettings };
}

describe("general settings shared validation", () => {
    it("validates primaryHostname on the browser path and accepts existing hostname forms", async () => {
        const { runtime, setSettings } = makeRuntime();
        for (const hostname of ["", "localhost", "impila.example.com", "192.168.1.10", "::1", "[::1]"]) {
            await expect(applyGeneralSettings(runtime, { primaryHostname: hostname })).resolves.toMatchObject({
                changed: ["primaryHostname"],
            });
        }
        expect(setSettings).toHaveBeenCalledTimes(6);
        for (const hostname of ["javascript:foo", "a..b", "https://example.com", "a".repeat(64) + ".example", "bad host"]) {
            await expect(applyGeneralSettings(runtime, { primaryHostname: hostname })).rejects.toThrow(ValidationError);
        }
        expect(setSettings).toHaveBeenCalledTimes(6);
    });

    it("keeps browser-only legacy settings writable outside MCP", async () => {
        const { runtime, setSettings } = makeRuntime();
        await applyGeneralSettings(runtime, { disableAuth: false, checkBeta: true });
        expect(setSettings).toHaveBeenCalledWith("general", { disableAuth: false, checkBeta: true });
        await expect(applyGeneralSettings(runtime, { trustProxy: "yes" })).rejects.toThrow(
            "Invalid value for trustProxy: expected a boolean",
        );
    });
});
