import { timingSafeEqual } from "node:crypto";
import {
    certStoreKeyAllowed,
    certStoreListKeyAllowed,
    certStoreListPrefixAllowed,
    normalizeCertStorePrefix,
    isValidCertStoreKey,
    CertStoreLockLostError,
    CertStoreLockedError,
    CertStoreEncryptionError,
    CertStoreValidationError,
    type CertStoreAclContext,
    type CertStoreService,
} from "./cert-store";
import { log } from "../log";

export const CERT_STORE_API_MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface CertStoreApiDeps {
    /** Current node_identity gateway_internal_token; null when not generated yet. */
    token: string | null;
    certStore: CertStoreService;
    /** Namespace ACL context for the calling node (enabled route hostnames and route ids). */
    acl: CertStoreAclContext | (() => CertStoreAclContext | Promise<CertStoreAclContext>);
}

class ApiError extends Error {
    constructor(
        readonly status: number,
        readonly error: string,
        readonly extra: Record<string, unknown> = {},
    ) {
        super(error);
    }
}

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });
}

function errorResponse(status: number, error: string, extra: Record<string, unknown> = {}): Response {
    return jsonResponse({ ok: false, error, ...extra }, status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bearerToken(header: string | null): string | null {
    if (!header) {
        return null;
    }
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
    return match ? match[1] : null;
}

function tokenMatches(provided: string | null, expected: string | null): boolean {
    if (!provided || !expected) {
        return false;
    }
    const providedBuffer = Buffer.from(provided, "utf8");
    const expectedBuffer = Buffer.from(expected, "utf8");
    if (providedBuffer.length !== expectedBuffer.length) {
        return false;
    }
    return timingSafeEqual(providedBuffer, expectedBuffer);
}

function requireKey(value: unknown, acl: CertStoreAclContext): string {
    if (!isValidCertStoreKey(value)) {
        throw new ApiError(400, "bad_request");
    }
    if (!certStoreKeyAllowed(value, acl)) {
        throw new ApiError(403, "forbidden");
    }
    return value;
}

function requireLockName(value: unknown): string {
    if (typeof value !== "string") {
        throw new ApiError(400, "bad_request");
    }
    return value;
}

function requireTtlMs(value: unknown): number | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== "number" || !Number.isInteger(value)) {
        throw new ApiError(400, "bad_request");
    }
    return value;
}

function decodeValue(value: unknown): Buffer {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]*$/.test(value)) {
        throw new ApiError(400, "bad_request");
    }
    return Buffer.from(value, "base64url");
}

async function dispatch(body: Record<string, unknown>, deps: CertStoreApiDeps): Promise<Response> {
    const op = body.op;
    if (typeof op !== "string") {
        throw new ApiError(400, "bad_request");
    }
    const acl = typeof deps.acl === "function" ? await deps.acl() : deps.acl;
    const service = deps.certStore;
    try {
        switch (op) {
            case "store": {
                const key = requireKey(body.key, acl);
                const value = decodeValue(body.value);
                await service.store(key, value);
                return jsonResponse({ ok: true }, 200);
            }
            case "load": {
                const key = requireKey(body.key, acl);
                const value = await service.load(key);
                if (!value) {
                    return errorResponse(404, "not_found");
                }
                return jsonResponse({ ok: true, value: value.toString("base64url") }, 200);
            }
            case "delete": {
                const key = requireKey(body.key, acl);
                await service.delete(key);
                return jsonResponse({ ok: true }, 200);
            }
            case "exists": {
                const key = requireKey(body.key, acl);
                return jsonResponse({ ok: true, exists: await service.exists(key) }, 200);
            }
            case "list": {
                const prefix = normalizeCertStorePrefix(body.prefix);
                if (!prefix) {
                    throw new ApiError(400, "bad_request");
                }
                if (!certStoreListPrefixAllowed(prefix)) {
                    throw new ApiError(403, "forbidden");
                }
                let recursive = false;
                if (body.recursive !== undefined) {
                    if (typeof body.recursive !== "boolean") {
                        throw new ApiError(400, "bad_request");
                    }
                    recursive = body.recursive;
                }
                const keys = await service.list(prefix, recursive);
                const filtered = keys.filter((key) => certStoreListKeyAllowed(key, acl)).sort((a, b) => a.localeCompare(b));
                return jsonResponse({ ok: true, keys: filtered }, 200);
            }
            case "stat": {
                const key = requireKey(body.key, acl);
                const info = await service.stat(key);
                if (!info) {
                    return errorResponse(404, "not_found");
                }
                return jsonResponse({ ok: true, info }, 200);
            }
            case "lock": {
                const name = requireLockName(body.name);
                const ttlMs = requireTtlMs(body.ttlMs);
                const result = await service.acquireLock(name, ttlMs);
                return jsonResponse({ ok: true, acquired: true, ttlMs: result.ttlMs }, 200);
            }
            case "renew":
            case "lease": {
                const name = requireLockName(body.name);
                const ttlMs = requireTtlMs(body.ttlMs);
                const result = await service.renewLock(name, ttlMs);
                return jsonResponse({ ok: true, ttlMs: result.ttlMs }, 200);
            }
            case "unlock": {
                const name = requireLockName(body.name);
                await service.releaseLock(name);
                return jsonResponse({ ok: true }, 200);
            }
            default:
                throw new ApiError(400, "bad_request");
        }
    } catch (error) {
        if (error instanceof ApiError) {
            throw error;
        }
        if (error instanceof CertStoreLockedError) {
            return errorResponse(409, "locked", { holder: error.holder });
        }
        if (error instanceof CertStoreLockLostError) {
            return errorResponse(409, "lost");
        }
        if (error instanceof CertStoreEncryptionError) {
            log.warn("certstore", "Certificate store unavailable: " + error.message);
            return errorResponse(503, "store_unavailable");
        }
        if (error instanceof CertStoreValidationError) {
            return errorResponse(400, "bad_request");
        }
        throw error;
    }
}

/** Handle one POST /api/internal/gateway/certstore request (bearer token + JSON ops). */
export async function handleCertStoreRequest(request: Request, deps: CertStoreApiDeps): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method !== "POST") {
        return jsonResponse({ ok: false, error: "method_not_allowed" }, 405, { Allow: "POST" });
    }
    if (!tokenMatches(bearerToken(request.headers.get("authorization")), deps.token)) {
        return errorResponse(401, "unauthorized");
    }
    const contentLength = request.headers.get("content-length");
    if (contentLength !== null) {
        const length = Number(contentLength);
        if (Number.isFinite(length) && length > CERT_STORE_API_MAX_BODY_BYTES) {
            return errorResponse(413, "payload_too_large");
        }
    }
    let raw: string;
    try {
        raw = await request.text();
    } catch {
        return errorResponse(400, "bad_request");
    }
    if (Buffer.byteLength(raw, "utf8") > CERT_STORE_API_MAX_BODY_BYTES) {
        return errorResponse(413, "payload_too_large");
    }
    let body: unknown;
    try {
        body = JSON.parse(raw) as unknown;
    } catch {
        return errorResponse(400, "bad_request");
    }
    if (!isRecord(body)) {
        return errorResponse(400, "bad_request");
    }
    try {
        return await dispatch(body, deps);
    } catch (error) {
        if (error instanceof ApiError) {
            return errorResponse(error.status, error.error, error.extra);
        }
        log.error("certstore", "Internal certificate store request failed: " + (error instanceof Error ? error.message : String(error)));
        return errorResponse(500, "internal_error");
    }
}
