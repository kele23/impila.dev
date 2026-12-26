import { defineHandler, fromWebHandler } from "nitro/h3";
import { getRuntime } from "../../../runtime-singleton";
import { MAX_PAIR_BODY_BYTES, PairingError, parsePairRequestBody } from "../../../services/pairing";

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });
}

/** Inbound pairing endpoint: an authenticated pairing request from another node. */
async function handlePairRequest(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method === "OPTIONS") {
        return new Response(null, { status: 204, headers: { Allow: "POST, OPTIONS" } });
    }
    if (method !== "POST") {
        return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST, OPTIONS" });
    }

    const runtime = getRuntime();
    if (!runtime) {
        return jsonResponse({ error: "not_ready" }, 503);
    }

    const contentLength = request.headers.get("content-length");
    if (contentLength !== null) {
        const length = Number(contentLength);
        if (Number.isFinite(length) && length > MAX_PAIR_BODY_BYTES) {
            return jsonResponse({ error: "payload_too_large" }, 413);
        }
    }
    let raw: string;
    try {
        raw = await request.text();
    } catch {
        return jsonResponse({ error: "bad_request" }, 400);
    }
    if (new TextEncoder().encode(raw).byteLength > MAX_PAIR_BODY_BYTES) {
        return jsonResponse({ error: "payload_too_large" }, 413);
    }
    let body: unknown;
    try {
        body = JSON.parse(raw) as unknown;
    } catch {
        return jsonResponse({ error: "bad_request" }, 400);
    }
    try {
        parsePairRequestBody(body);
    } catch {
        return jsonResponse({ error: "bad_request" }, 400);
    }

    const forwarded = request.headers.get("x-forwarded-for");
    const remoteIp = forwarded?.split(",")[0]?.trim() || "local";
    try {
        const { response, peer } = await runtime.pairing.acceptPairRequest(body, remoteIp);
        runtime.peerManager.addPeer(peer);
        return jsonResponse(response, 200);
    } catch (error) {
        if (error instanceof PairingError) {
            if (error.code === "invalid_invite") {
                return jsonResponse({ error: "invalid_invite" }, 400);
            }
            if (error.code === "rate_limited") {
                return jsonResponse({ error: "rate_limited" }, 429, { "Retry-After": "60" });
            }
            return jsonResponse({ error: "pairing_failed" }, 500);
        }
        return jsonResponse({ error: "internal_error" }, 500);
    }
}

export default defineHandler(fromWebHandler(handlePairRequest));
