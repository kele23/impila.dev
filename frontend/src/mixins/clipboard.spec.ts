import { describe, expect, it, vi } from "vitest";
import { copyText } from "./clipboard";

describe("copyText", () => {
    it("uses the async Clipboard API in a secure context", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        const fallbackCopy = vi.fn().mockReturnValue(true);

        await expect(copyText("hello", {
            isSecureContext: true,
            clipboard: { writeText },
            fallbackCopy,
        })).resolves.toBe(true);

        expect(writeText).toHaveBeenCalledWith("hello");
        expect(fallbackCopy).not.toHaveBeenCalled();
    });

    it("falls back when the Clipboard API rejects", async () => {
        const writeText = vi.fn().mockRejectedValue(new Error("denied"));
        const fallbackCopy = vi.fn().mockReturnValue(true);

        await expect(copyText("raw", {
            isSecureContext: true,
            clipboard: { writeText },
            fallbackCopy,
        })).resolves.toBe(true);

        expect(fallbackCopy).toHaveBeenCalledWith("raw");
    });

    it("falls back when navigator.clipboard is missing (insecure context)", async () => {
        const fallbackCopy = vi.fn().mockReturnValue(true);

        await expect(copyText("logs", {
            isSecureContext: false,
            fallbackCopy,
        })).resolves.toBe(true);

        expect(fallbackCopy).toHaveBeenCalledWith("logs");
    });

    it("does not call the async API outside secure contexts", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        const fallbackCopy = vi.fn().mockReturnValue(true);

        await copyText("x", {
            isSecureContext: false,
            clipboard: { writeText },
            fallbackCopy,
        });

        expect(writeText).not.toHaveBeenCalled();
        expect(fallbackCopy).toHaveBeenCalledWith("x");
    });

    it("returns false when both copy paths fail", async () => {
        const writeText = vi.fn().mockRejectedValue(new Error("denied"));
        const fallbackCopy = vi.fn().mockReturnValue(false);

        await expect(copyText("x", {
            isSecureContext: true,
            clipboard: { writeText },
            fallbackCopy,
        })).resolves.toBe(false);
    });

    it("returns false when the fallback throws", async () => {
        const fallbackCopy = vi.fn(() => {
            throw new Error("no document");
        });

        await expect(copyText("x", {
            isSecureContext: false,
            fallbackCopy,
        })).resolves.toBe(false);
    });

    it("ignores empty selections", async () => {
        const writeText = vi.fn();
        const fallbackCopy = vi.fn();

        await expect(copyText("", {
            isSecureContext: true,
            clipboard: { writeText },
            fallbackCopy,
        })).resolves.toBe(false);

        expect(writeText).not.toHaveBeenCalled();
        expect(fallbackCopy).not.toHaveBeenCalled();
    });
});
