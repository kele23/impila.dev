import { describe, expect, it } from "vitest";
import {
    LOG_ROTATION_OVERRIDE_FILENAME,
    OPS_LOG_ROTATION_DEFAULT_MAX_FILES,
    OPS_LOG_ROTATION_DEFAULT_MAX_SIZE,
    isLogRotationOverrideFile,
    isValidLogRotationMaxFiles,
    normalizeLogRotationMaxSize,
    parseLogRotationMaxSizeBytes,
} from "./log-rotation";

describe("log rotation settings", () => {
    it("parses Docker size units", () => {
        expect(parseLogRotationMaxSizeBytes("10m")).toBe(10 * 1024 * 1024);
        expect(parseLogRotationMaxSizeBytes("1g")).toBe(1024 * 1024 * 1024);
        expect(parseLogRotationMaxSizeBytes("512k")).toBe(512 * 1024);
        expect(parseLogRotationMaxSizeBytes("1.5m")).toBe(1.5 * 1024 * 1024);
    });

    it("rejects malformed, unitless and non-string sizes", () => {
        for (const value of ["", "10", "10mb", "-10m", "ten-m", 10, null, undefined]) {
            expect(parseLogRotationMaxSizeBytes(value)).toBeNull();
        }
    });

    it("normalizes valid sizes and enforces 1m..100g bounds", () => {
        expect(normalizeLogRotationMaxSize(" 10M ")).toBe("10m");
        expect(normalizeLogRotationMaxSize("1m")).toBe("1m");
        expect(normalizeLogRotationMaxSize("100g")).toBe("100g");
        expect(normalizeLogRotationMaxSize("1024k")).toBe("1024k");
        expect(normalizeLogRotationMaxSize("999k")).toBeNull();
        expect(normalizeLogRotationMaxSize("101g")).toBeNull();
        expect(normalizeLogRotationMaxSize(0)).toBeNull();
    });

    it("accepts max-file integers from 1 to 50 only", () => {
        expect(isValidLogRotationMaxFiles(1)).toBe(true);
        expect(isValidLogRotationMaxFiles(50)).toBe(true);
        for (const value of [0, 51, 1.5, "3", null, undefined, Number.NaN]) {
            expect(isValidLogRotationMaxFiles(value)).toBe(false);
        }
    });

    it("exposes defaults and the generated override filename", () => {
        expect(OPS_LOG_ROTATION_DEFAULT_MAX_SIZE).toBe("10m");
        expect(OPS_LOG_ROTATION_DEFAULT_MAX_FILES).toBe(3);
        expect(LOG_ROTATION_OVERRIDE_FILENAME).toBe(".impila-log-rotation.yaml");
        expect(isLogRotationOverrideFile(LOG_ROTATION_OVERRIDE_FILENAME)).toBe(true);
        expect(isLogRotationOverrideFile("compose.yaml")).toBe(false);
    });
});
