/**
 * Clipboard helper for the web terminal (P1 follow-up).
 *
 * The async Clipboard API is only exposed in secure contexts (HTTPS or
 * localhost). Dockge is commonly opened over plain HTTP on a LAN address,
 * where `navigator.clipboard` is undefined and the old copy path failed
 * silently. Every copy therefore goes through the async API when it is
 * actually usable and falls back to the legacy hidden-textarea +
 * `document.execCommand("copy")` path otherwise.
 */

export interface AsyncClipboard {
    writeText(text: string): Promise<void>;
}

export interface CopyTextDeps {
    /** Async Clipboard API implementation (defaults to navigator.clipboard when present). */
    clipboard?: AsyncClipboard;
    /** Secure-context flag (defaults to window.isSecureContext). */
    isSecureContext?: boolean;
    /** Legacy fallback (defaults to the hidden-textarea execCommand copy). */
    fallbackCopy?: (text: string) => boolean;
}

/**
 * Legacy copy path: works in insecure contexts and older browsers where the
 * async Clipboard API is missing or blocked by permissions policy.
 */
function legacyCopy(text: string): boolean {
    if (typeof document === "undefined" || typeof document.execCommand !== "function") {
        return false;
    }

    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    // Keep the helper out of the viewport and invisible, but still focusable
    // (execCommand("copy") only copies from the active selection).
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);

    try {
        return document.execCommand("copy");
    } catch {
        return false;
    } finally {
        textarea.remove();
    }
}

/**
 * Copy text to the clipboard, working around insecure-context limitations.
 * @param text Text to copy.
 * @param deps Injectable dependencies (used by the unit spec).
 * @returns true when the browser accepted the copy.
 */
export async function copyText(text: string, deps: CopyTextDeps = {}): Promise<boolean> {
    if (!text) {
        return false;
    }

    const clipboard = deps.clipboard ?? (typeof navigator !== "undefined" ? navigator.clipboard : undefined);
    const isSecureContext = deps.isSecureContext ?? (typeof window !== "undefined" ? window.isSecureContext : false);
    const fallbackCopy = deps.fallbackCopy ?? legacyCopy;

    if (isSecureContext && clipboard?.writeText) {
        try {
            await clipboard.writeText(text);
            return true;
        } catch {
            // Permission denied / transient failure: try the legacy path below.
        }
    }

    try {
        return fallbackCopy(text);
    } catch {
        return false;
    }
}
