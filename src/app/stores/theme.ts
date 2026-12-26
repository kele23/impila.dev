import { reactive } from "vue";

export type ThemeMode = "dark" | "light" | "system";
export type ResolvedTheme = "dark" | "light";

export const THEME_META_COLORS: Record<ResolvedTheme, string> = {
    dark: "#0b0f14",
    light: "#f5f7fa",
};

export const theme = reactive<{ mode: ThemeMode; resolvedMode: ResolvedTheme }>({
    mode: "dark",
    resolvedMode: "dark",
});

let mediaQuery: MediaQueryList | null = null;
let mediaListener: ((event: MediaQueryListEvent) => void) | null = null;
let initialized = false;

function prefersDark(): boolean {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
        return true;
    }
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function readStoredMode(): ThemeMode {
    const stored = localStorage.theme;
    if (stored === "light" || stored === "dark") {
        return stored;
    }
    if (stored === "system" || stored === "auto") {
        if (stored === "auto") {
            // Migrate the legacy value in place.
            localStorage.theme = "system";
        }
        return "system";
    }
    return "dark";
}

function resolveMode(mode: ThemeMode): ResolvedTheme {
    if (mode === "system") {
        return prefersDark() ? "dark" : "light";
    }
    return mode;
}

function applyTheme(): void {
    const resolved = resolveMode(theme.mode);
    theme.resolvedMode = resolved;
    const html = document.documentElement;
    html.dataset.theme = resolved;
    html.style.colorScheme = resolved;
    const meta = document.querySelector("#theme-color");
    if (meta) {
        meta.setAttribute("content", THEME_META_COLORS[resolved]);
    }
}

/** Apply the stored/default theme and start listening to system changes. Run before mount. */
export function initTheme(): void {
    if (initialized) {
        return;
    }
    initialized = true;
    theme.mode = readStoredMode();
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
        mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
        mediaListener = () => {
            if (theme.mode === "system") {
                applyTheme();
            }
        };
        mediaQuery.addEventListener("change", mediaListener);
    }
    applyTheme();
}

/** Set the theme mode, persist it and apply it immediately. */
export function setMode(mode: ThemeMode): void {
    theme.mode = mode;
    localStorage.theme = mode;
    applyTheme();
}
