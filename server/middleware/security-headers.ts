import { defineHandler, setResponseHeaders } from "nitro/h3";

/**
 * Baseline browser hardening headers applied to every HTTP response.
 * CSP is intentionally limited to frame-ancestors so the Monaco editor,
 * Tailwind styles and worker assets keep working without unsafe overrides.
 */
export default defineHandler((event) => {
    setResponseHeaders(event, {
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
        "Cross-Origin-Opener-Policy": "same-origin",
        "Content-Security-Policy": "frame-ancestors 'none'",
    });
});
