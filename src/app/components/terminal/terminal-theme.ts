import type { ITheme } from "@xterm/xterm";
import type { ResolvedTheme } from "../../stores/theme";

/**
 * xterm.js themes derived from the Direction A (Console) tokens in styles.css
 * and the --term-bg values in terminal.css. xterm needs concrete colors, so
 * these values must be kept in sync with the CSS custom properties.
 */
const darkTheme: ITheme = {
    background: "#080c11",
    foreground: "#c9d4df",
    cursor: "#4cc2ff",
    cursorAccent: "#080c11",
    selectionBackground: "rgba(76, 194, 255, 0.30)",

    black: "#1b2431",
    red: "#f85149",
    green: "#3fb950",
    yellow: "#d29922",
    blue: "#4cc2ff",
    magenta: "#c084fc",
    cyan: "#5eead4",
    white: "#c9d4df",

    brightBlack: "#6b7c91",
    brightRed: "#fca5a5",
    brightGreen: "#6ee7b7",
    brightYellow: "#fde68a",
    brightBlue: "#7dd3fc",
    brightMagenta: "#d8b4fe",
    brightCyan: "#99f6e4",
    brightWhite: "#f1f5f9",
};

const lightTheme: ITheme = {
    background: "#f8fafc",
    foreground: "#2c3b4b",
    cursor: "#0a7ea4",
    cursorAccent: "#f8fafc",
    selectionBackground: "rgba(10, 126, 164, 0.22)",

    black: "#0f1720",
    red: "#cf222e",
    green: "#1a7f37",
    yellow: "#9a6700",
    blue: "#0a7ea4",
    magenta: "#8250df",
    cyan: "#0e7490",
    white: "#5b6b7d",

    brightBlack: "#5b6b7d",
    brightRed: "#a40e26",
    brightGreen: "#116329",
    brightYellow: "#7d5200",
    brightBlue: "#096a8a",
    brightMagenta: "#6639ba",
    brightCyan: "#0b5c6e",
    brightWhite: "#0f1720",
};

/** Read-only terminals must not show a cursor: they cannot receive input. */
export function getTerminalTheme(mode: ResolvedTheme, readOnly = false): ITheme {
    const base = mode === "light" ? lightTheme : darkTheme;
    if (!readOnly) {
        return base;
    }
    return {
        ...base,
        cursor: "transparent",
        cursorAccent: "transparent",
    };
}
