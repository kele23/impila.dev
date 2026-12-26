import type { BaseRes } from "../../lib/types";

/** File API payloads (top-level events, local endpoint only). See Discovery §3.4. */
export interface StackDirEntry {
    name: string;
    isDirectory: boolean;
    size: number;
    mtimeMs: number;
}

export interface FileErrorInfo {
    code?: string;
    message?: string;
}

export interface ListStackDirRes extends BaseRes, FileErrorInfo {
    entries?: StackDirEntry[];
    truncated?: boolean;
}

export interface ReadStackFileRes extends BaseRes, FileErrorInfo {
    content?: string;
    size?: number;
    mtimeMs?: number;
}

export interface WriteStackFileRes extends BaseRes, FileErrorInfo {
    mtimeMs?: number;
    size?: number;
}

export type FileMutationRes = BaseRes & FileErrorInfo;

/** One open editor tab. The text lives in the Monaco model, not here. */
export interface EditorTab {
    relPath: string;
    /** Text on disk as of the last successful read/save; dirty = model value differs. */
    baseline: string;
    /** mtime returned by the last read/save, sent as expectedMtimeMs on write. */
    mtimeMs: number | null;
    loading: boolean;
    saving: boolean;
}

/** Buffer carried across a rename or directory move so unsaved edits survive. */
export interface EditorSeed {
    text: string;
    baseline: string;
    mtimeMs: number | null;
}

export const ROOT_PATH = "";
