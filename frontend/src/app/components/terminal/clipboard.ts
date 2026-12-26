/**
 * Clipboard helper for the new terminal components.
 *
 * The async Clipboard API only exists in secure contexts (HTTPS or localhost).
 * Dockge is commonly opened over plain HTTP on a LAN address, so every copy
 * falls back to a hidden textarea + document.execCommand("copy") when needed.
 * (Fresh local copy of the legacy helper: the new app does not import legacy
 * mixins.)
 */
interface AsyncClipboard {
    writeText(text: string): Promise<void>;
}

function legacyCopy(text: string): boolean {
    if (typeof document === "undefined" || typeof document.execCommand !== "function") {
        return false;
    }

    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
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

/** Copy text to the clipboard, working around insecure-context limitations. */
export async function copyText(text: string): Promise<boolean> {
    if (!text) {
        return false;
    }

    const clipboard: AsyncClipboard | undefined = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    const isSecureContext = typeof window !== "undefined" ? window.isSecureContext : false;

    if (isSecureContext && clipboard?.writeText) {
        try {
            await clipboard.writeText(text);
            return true;
        } catch {
            // Permission denied / transient failure: try the legacy path below.
        }
    }

    try {
        return legacyCopy(text);
    } catch {
        return false;
    }
}
