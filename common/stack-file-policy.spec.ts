import { describe, expect, it } from "vitest";
import { LOG_ROTATION_OVERRIDE_FILENAME, LOG_ROTATION_TEMP_PREFIX } from "./log-rotation";
import { acceptedComposeFileNames } from "./util-common";
import {
    isCanonicalComposeFile,
    isCanonicalRootFile,
    isGeneratedStackRootFile,
    isReservedStackRootName,
    isStackEnvFile,
    normalizeStackRelPath,
} from "./stack-file-policy";

describe("stack file policy", () => {
    it("reserves every accepted compose file name at the stack root", () => {
        for (const name of acceptedComposeFileNames) {
            expect(isReservedStackRootName(name)).toBe(true);
            expect(isCanonicalComposeFile(name)).toBe(true);
            expect(isStackEnvFile(name)).toBe(false);
        }
    });

    it("does not reserve .env anymore and treats it as canonical user content", () => {
        expect(isReservedStackRootName(".env")).toBe(false);
        expect(isStackEnvFile(".env")).toBe(true);
        expect(isCanonicalRootFile(".env")).toBe(true);
        expect(isCanonicalComposeFile(".env")).toBe(false);
    });

    it("does not reserve compose or env names in subfolders", () => {
        for (const name of acceptedComposeFileNames) {
            expect(isReservedStackRootName("sub/" + name)).toBe(false);
            expect(isCanonicalComposeFile("sub/" + name)).toBe(false);
            expect(isCanonicalRootFile("sub/" + name)).toBe(false);
        }
        expect(isStackEnvFile("sub/.env")).toBe(false);
        expect(isCanonicalRootFile("sub/.env")).toBe(false);
        expect(isReservedStackRootName("sub/.env")).toBe(false);
    });

    it("leaves ordinary files alone", () => {
        expect(isReservedStackRootName("notes.md")).toBe(false);
        expect(isCanonicalComposeFile("notes.md")).toBe(false);
        expect(isCanonicalRootFile("notes.md")).toBe(false);
        expect(isStackEnvFile("notes.md")).toBe(false);
    });

    it("normalizes relative paths before reserving root names", () => {
        expect(normalizeStackRelPath("./" + LOG_ROTATION_OVERRIDE_FILENAME)).toBe(LOG_ROTATION_OVERRIDE_FILENAME);
        expect(normalizeStackRelPath("sub/../" + LOG_ROTATION_OVERRIDE_FILENAME)).toBe(LOG_ROTATION_OVERRIDE_FILENAME);
        expect(normalizeStackRelPath(".\\" + LOG_ROTATION_OVERRIDE_FILENAME)).toBe(LOG_ROTATION_OVERRIDE_FILENAME);
        for (const rel of [
            "./" + LOG_ROTATION_OVERRIDE_FILENAME,
            "sub/../" + LOG_ROTATION_OVERRIDE_FILENAME,
            ".\\" + LOG_ROTATION_OVERRIDE_FILENAME,
            LOG_ROTATION_OVERRIDE_FILENAME.toUpperCase(),
            "./" + LOG_ROTATION_TEMP_PREFIX + "123-1",
            "./sub/../../" + LOG_ROTATION_OVERRIDE_FILENAME,
        ]) {
            expect(isGeneratedStackRootFile(rel)).toBe(true);
            expect(isReservedStackRootName(rel)).toBe(true);
        }
        expect(isGeneratedStackRootFile("sub/" + LOG_ROTATION_OVERRIDE_FILENAME)).toBe(false);
        expect(isReservedStackRootName("./compose.yaml")).toBe(true);
    });

    it("uses Compose default base-file precedence", () => {
        expect(acceptedComposeFileNames).toEqual(["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"]);
    });
});
