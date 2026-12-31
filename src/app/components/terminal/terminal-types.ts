import type { BaseRes } from "../../lib/types";

export type TerminalMode = "logs" | "interactive" | "console";
export type TerminalState = "idle" | "joining" | "ready" | "ended" | "error" | "disabled";

export interface TerminalJoinRes extends BaseRes {
    buffer?: string;
}

export interface ConsoleCheckRes extends BaseRes {
    reason?: "ok" | "env-disabled" | "settings-disabled" | string;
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
