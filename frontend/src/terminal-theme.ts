import type { ITheme } from "@xterm/xterm";

/**
 * xterm.js theme derived from the DESIGN.md palette (dark-first).
 * Keep these values in sync with the `@theme` tokens in style.css:
 * canvas / ink / accent / semantic colors.
 */
export const terminalTheme: ITheme = {
    background: "#0b0f14",
    foreground: "#e2e8f0",
    cursor: "#38bdf8",
    cursorAccent: "#0b0f14",
    selectionBackground: "rgba(56, 189, 248, 0.30)",

    black: "#1b2431",
    red: "#f87171",
    green: "#34d399",
    yellow: "#fbbf24",
    blue: "#38bdf8",
    magenta: "#c084fc",
    cyan: "#5eead4",
    white: "#c7d2e0",

    brightBlack: "#4b5b70",
    brightRed: "#fca5a5",
    brightGreen: "#6ee7b7",
    brightYellow: "#fde68a",
    brightBlue: "#7dd3fc",
    brightMagenta: "#d8b4fe",
    brightCyan: "#99f6e4",
    brightWhite: "#f1f5f9",
};
