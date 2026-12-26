import { ValidationError } from "../util";
import { TerminalInterruptedError } from "../services/terminals";

/** Error with a stable machine-readable code and optional extra result fields. */
export class McpToolError extends Error {
    readonly code: string;
    readonly details?: Record<string, unknown>;

    constructor(code: string, message: string, details?: Record<string, unknown>) {
        super(message);
        this.name = "McpToolError";
        this.code = code;
        this.details = details;
    }
}

export function toToolError(error: unknown): McpToolError {
    if (error instanceof McpToolError) {
        return error;
    }
    if (error instanceof TerminalInterruptedError) {
        return new McpToolError("interrupted", error.message);
    }

    const raw = error as { code?: unknown; message?: unknown } | null | undefined;
    const message = error instanceof Error ? error.message : typeof raw?.message === "string" ? raw.message : String(error);

    if (raw && typeof raw.code === "string") {
        return new McpToolError(raw.code, message || raw.code);
    }
    if (error instanceof ValidationError) {
        return new McpToolError(/not found/i.test(message) ? "not_found" : "validation", message);
    }
    if (/Another operation is already running/i.test(message)) {
        return new McpToolError("busy", "Another operation is already running on this stack.");
    }
    if (/not found/i.test(message)) {
        return new McpToolError("not_found", message);
    }
    return new McpToolError("internal", message || "Internal error");
}
