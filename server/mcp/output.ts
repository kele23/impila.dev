import type { TerminalSink } from "../services/terminals";

export const MAX_TOOL_OUTPUT_BYTES = 256 * 1024;

// CSI (colors, cursor movement) and OSC sequences emitted by docker compose/TTYs.
const ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

export function stripAnsi(text: string): string {
    return text.replace(ANSI_PATTERN, "");
}

/** Transport-neutral sink that collects terminal output into a bounded buffer. */
export class OutputBuffer implements TerminalSink {
    readonly endpoint = "";
    private readonly chunks: Buffer[] = [];
    private byteLength = 0;
    private _truncated = false;

    constructor(
        readonly id: string,
        private readonly maxBytes = MAX_TOOL_OUTPUT_BYTES,
    ) {}

    isConnected(): boolean {
        return true;
    }

    onTerminalWrite(_terminalName: string, data: string) {
        if (this._truncated) {
            return;
        }
        const chunk = Buffer.from(data, "utf8");
        const remaining = this.maxBytes - this.byteLength;
        if (remaining <= 0) {
            this._truncated = true;
            return;
        }
        if (chunk.length > remaining) {
            this.chunks.push(chunk.subarray(0, remaining));
            this.byteLength += remaining;
            this._truncated = true;
            return;
        }
        this.chunks.push(chunk);
        this.byteLength += chunk.length;
    }

    onTerminalExit(_terminalName: string, _exitCode: number) {}

    get truncated(): boolean {
        return this._truncated;
    }

    getOutput(): string {
        return stripAnsi(Buffer.concat(this.chunks).toString("utf8"));
    }
}

export function truncateOutput(text: string, maxBytes = MAX_TOOL_OUTPUT_BYTES): { output: string; truncated: boolean } {
    const buffer = Buffer.from(text, "utf8");
    if (buffer.length <= maxBytes) {
        return { output: text, truncated: false };
    }
    return { output: buffer.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

export function combineCommandOutput(stdout: string, stderr: string): string {
    const cleanStdout = stripAnsi(stdout);
    const cleanStderr = stripAnsi(stderr);
    if (!cleanStderr) {
        return cleanStdout;
    }
    if (!cleanStdout) {
        return cleanStderr;
    }
    return cleanStdout + (cleanStdout.endsWith("\n") ? "" : "\n") + cleanStderr;
}
