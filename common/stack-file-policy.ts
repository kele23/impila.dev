import { acceptedComposeFileNames } from "./util-common";
import { LOG_ROTATION_OVERRIDE_FILENAME, isLogRotationOverrideFile } from "./log-rotation";

/**
 * Root-level compose files carry the stack's identity. The explorer must
 * never create, rename or delete them: they are written through the stack
 * save path and validated before the file on disk is replaced.
 */
export const RESERVED_STACK_ROOT_NAMES: ReadonlySet<string> = new Set([...acceptedComposeFileNames, LOG_ROTATION_OVERRIDE_FILENAME]);

/** The stack environment file: user content, manageable from the explorer. */
export const STACK_ENV_FILE_NAME = ".env";

/** @returns true for a root-level entry (no slash) reserved by the stack. */
export function isReservedStackRootName(rel: string): boolean {
    return !rel.includes("/") && RESERVED_STACK_ROOT_NAMES.has(rel);
}

/** @returns true for one of the accepted compose file names at the stack root. */
export function isCanonicalComposeFile(rel: string): boolean {
    return !rel.includes("/") && acceptedComposeFileNames.includes(rel);
}

/** @returns true for the root-level .env file. */
export function isStackEnvFile(rel: string): boolean {
    return !rel.includes("/") && rel === STACK_ENV_FILE_NAME;
}

/** @returns true for a root file written through the canonical stack save path. */
export function isCanonicalRootFile(rel: string): boolean {
    return isCanonicalComposeFile(rel) || isStackEnvFile(rel);
}

/** Generated Impila files at the stack root are not part of the user's source. */
export function isGeneratedStackRootFile(rel: string): boolean {
    return !rel.includes("/") && isLogRotationOverrideFile(rel);
}
