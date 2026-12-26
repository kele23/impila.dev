import type { BaseRes } from "../../lib/types";

export type TerminalMode = "logs" | "interactive";
export type TerminalState = "idle" | "joining" | "ready" | "ended" | "error";

export interface TerminalJoinRes extends BaseRes {
    buffer?: string;
}

export interface SearchPayload {
    term: string;
    forward: boolean;
}

/** Shells offered by the interactive stack terminal. The value is sent as-is to interactiveTerminal. */
export const SHELL_OPTIONS = [
    {
        value: "bash",
        labelKey: "terminalView.shells.bash",
    },
    {
        value: "sh",
        labelKey: "terminalView.shells.sh",
    },
] as const;
