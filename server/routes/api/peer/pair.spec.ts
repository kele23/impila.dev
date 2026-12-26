import { afterEach, describe, expect, it, vi } from "vitest";
import type { PeerRow } from "../../../db/repositories";
import { PairingError } from "../../../services/pairing";
import pairRoute from "./pair";

const state = vi.hoisted(() => ({ runtime: undefined as unknown }));

vi.mock("../../../runtime-singleton", () => ({ getRuntime: () => state.runtime }));

const validBody = {
    v: 1,
    kind: "secret",
    credential: "some-credential",
    nonce: "some-nonce",
    data: "some-data",
};

const peer = { id: 1, node_id: "remote-node", name: "Remote" } as unknown as PeerRow;
const responseBody = { v: 1 as const, nonce: "response-nonce", data: "response-data" };

function request(
    options: {
        method?: string;
        body?: unknown;
        rawBody?: string;
        headers?: Record<string, string>;
    } = {},
) {
    const method = options.method ?? "POST";
    const headers = new Headers({ "content-type": "application/json", ...options.headers });
    const body = options.rawBody !== undefined ? options.rawBody : options.body !== undefined ? JSON.stringify(options.body) : undefined;
    return new Request("http://localhost:5001/api/peer/pair", {
        method,
        headers,
        body: method === "POST" ? body : undefined,
    });
}

function fakeRuntime() {
    const acceptPairRequest = vi.fn(async () => ({ response: responseBody, peer }));
    const addPeer = vi.fn();
    const runtime = { pairing: { acceptPairRequest }, peerManager: { addPeer } };
    return { runtime, acceptPairRequest, addPeer };
}

afterEach(() => {
    state.runtime = undefined;
});

describe("POST /api/peer/pair", () => {
    it("handles OPTIONS and rejects other methods", async () => {
        const { acceptPairRequest, runtime } = fakeRuntime();
        state.runtime = runtime;

        const options = await pairRoute.fetch(request({ method: "OPTIONS" }));
        expect(options.status).toBe(204);
        expect(options.headers.get("allow")).toBe("POST, OPTIONS");

        for (const method of ["GET", "PUT", "DELETE"]) {
            const response = await pairRoute.fetch(request({ method }));
            expect(response.status).toBe(405);
            expect(response.headers.get("allow")).toBe("POST, OPTIONS");
            expect(await response.json()).toEqual({ error: "method_not_allowed" });
        }
        expect(acceptPairRequest).not.toHaveBeenCalled();
    });

    it("returns 503 when the runtime is not ready", async () => {
        const response = await pairRoute.fetch(request({ body: validBody }));
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: "not_ready" });
    });

    it("rejects malformed, invalid and oversized bodies before calling the service", async () => {
        const { acceptPairRequest, addPeer, runtime } = fakeRuntime();
        state.runtime = runtime;

        const malformed = await pairRoute.fetch(request({ rawBody: "{not json" }));
        expect(malformed.status).toBe(400);
        expect(await malformed.json()).toEqual({ error: "bad_request" });

        const invalidShape = await pairRoute.fetch(request({ body: { v: 1, kind: "secret" } }));
        expect(invalidShape.status).toBe(400);
        expect(await invalidShape.json()).toEqual({ error: "bad_request" });

        const declaredTooLarge = await pairRoute.fetch(request({ body: validBody, headers: { "content-length": String(64 * 1024 + 1) } }));
        expect(declaredTooLarge.status).toBe(413);
        expect(await declaredTooLarge.json()).toEqual({ error: "payload_too_large" });

        const actuallyTooLarge = await pairRoute.fetch(
            request({ rawBody: JSON.stringify({ ...validBody, extra: "x".repeat(64 * 1024) }) }),
        );
        expect(actuallyTooLarge.status).toBe(413);
        expect(await actuallyTooLarge.json()).toEqual({ error: "payload_too_large" });

        expect(acceptPairRequest).not.toHaveBeenCalled();
        expect(addPeer).not.toHaveBeenCalled();
    });

    it("accepts a valid request, forwards the client IP and adds the peer", async () => {
        const { acceptPairRequest, addPeer, runtime } = fakeRuntime();
        state.runtime = runtime;

        const first = await pairRoute.fetch(request({ body: validBody, headers: { "x-forwarded-for": " 203.0.113.9 , 10.0.0.1" } }));
        expect(first.status).toBe(200);
        expect(await first.json()).toEqual(responseBody);
        expect(acceptPairRequest).toHaveBeenCalledWith(validBody, "203.0.113.9");
        expect(addPeer).toHaveBeenCalledWith(peer);

        const second = await pairRoute.fetch(request({ body: validBody }));
        expect(second.status).toBe(200);
        expect(await second.json()).toEqual(responseBody);
        expect(acceptPairRequest).toHaveBeenLastCalledWith(validBody, "local");
        expect(addPeer).toHaveBeenCalledTimes(2);
        expect(addPeer).toHaveBeenLastCalledWith(peer);
    });

    it("maps pairing errors to the documented status codes without adding a peer", async () => {
        const { acceptPairRequest, addPeer, runtime } = fakeRuntime();
        state.runtime = runtime;

        acceptPairRequest.mockRejectedValueOnce(new PairingError("invalid_invite"));
        let response = await pairRoute.fetch(request({ body: validBody }));
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: "invalid_invite" });

        acceptPairRequest.mockRejectedValueOnce(new PairingError("rate_limited"));
        response = await pairRoute.fetch(request({ body: validBody }));
        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBe("60");
        expect(await response.json()).toEqual({ error: "rate_limited" });

        acceptPairRequest.mockRejectedValueOnce(new PairingError("pairing_failed"));
        response = await pairRoute.fetch(request({ body: validBody }));
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: "pairing_failed" });

        acceptPairRequest.mockRejectedValueOnce(new PairingError("unreachable"));
        response = await pairRoute.fetch(request({ body: validBody }));
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: "pairing_failed" });

        acceptPairRequest.mockRejectedValueOnce(new Error("unexpected database failure"));
        response = await pairRoute.fetch(request({ body: validBody }));
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: "internal_error" });

        expect(addPeer).not.toHaveBeenCalled();
    });
});
