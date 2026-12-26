import { describe, expect, it, vi } from "vitest";
import type { RpcContext } from "../context";
import { tokenHandlers } from "./tokens";

function makeContext(userID?: number) {
    const apiTokens = {
        list: vi.fn(),
        create: vi.fn(),
        revoke: vi.fn(),
    };
    const authz = {
        requireAdmin: vi.fn(),
    };
    const ctx = {
        runtime: { apiTokens, authz },
        session: { userID },
    } as unknown as RpcContext;
    return { ctx, apiTokens, authz };
}

async function call(handler: (typeof tokenHandlers)[string], ctx: RpcContext, args: unknown[] = []) {
    const replies: unknown[] = [];
    await handler(ctx, args, (...reply: unknown[]) => replies.push(...reply));
    return replies;
}

describe("API token WS handlers", () => {
    it("requires login for list, create and revoke", async () => {
        const { ctx, apiTokens } = makeContext(undefined);
        for (const handler of [tokenHandlers.listApiTokens, tokenHandlers.createApiToken, tokenHandlers.revokeApiToken]) {
            const replies = await call(handler, ctx, [{ label: "x", scopes: ["read"] }]);
            expect(replies).toEqual([{ ok: false, msg: "You are not logged in.", msgi18n: true }]);
        }
        expect(apiTokens.list).not.toHaveBeenCalled();
        expect(apiTokens.create).not.toHaveBeenCalled();
        expect(apiTokens.revoke).not.toHaveBeenCalled();
    });

    it("lists tokens for the logged-in user", async () => {
        const { ctx, apiTokens } = makeContext(7);
        const tokens = [
            {
                id: 1,
                label: "CI",
                prefix: "imp_abcdefgh",
                scopes: ["read"],
                expiresAt: null,
                lastUsedAt: null,
                createdAt: "x",
                revokedAt: null,
            },
        ];
        apiTokens.list.mockResolvedValue(tokens);
        const replies = await call(tokenHandlers.listApiTokens, ctx, []);
        expect(apiTokens.list).toHaveBeenCalledWith(7);
        expect(replies).toEqual([{ ok: true, tokens }]);
    });

    it("creates a token and returns the secret once with its metadata", async () => {
        const { ctx, apiTokens } = makeContext(7);
        const meta = {
            id: 2,
            label: "CI",
            prefix: "imp_secretpre",
            scopes: ["read", "write"],
            expiresAt: null,
            lastUsedAt: null,
            createdAt: "x",
            revokedAt: null,
        };
        apiTokens.create.mockResolvedValue({ token: "imp_secretpre...", meta });
        const replies = await call(tokenHandlers.createApiToken, ctx, [{ label: "CI", scopes: ["write"], expiresInDays: 30 }]);
        expect(apiTokens.create).toHaveBeenCalledWith(7, { label: "CI", scopes: ["write"], expiresInDays: 30 });
        expect(replies).toEqual([{ ok: true, token: "imp_secretpre...", meta }]);
    });

    it("rejects non-object create payloads and maps service errors", async () => {
        const { ctx, apiTokens } = makeContext(7);
        expect(await call(tokenHandlers.createApiToken, ctx, [null])).toEqual([
            { ok: false, msg: "Token options must be an object", msgi18n: true },
        ]);
        apiTokens.create.mockRejectedValue(new Error("Unknown scope: root"));
        expect(await call(tokenHandlers.createApiToken, ctx, [{ label: "CI", scopes: ["root"] }])).toEqual([
            { ok: false, msg: "Unknown scope: root", msgi18n: true },
        ]);
    });

    it("revokes a token for the logged-in user", async () => {
        const { ctx, apiTokens } = makeContext(7);
        apiTokens.revoke.mockResolvedValue(undefined);
        const replies = await call(tokenHandlers.revokeApiToken, ctx, [5]);
        expect(apiTokens.revoke).toHaveBeenCalledWith(7, 5);
        expect(replies).toEqual([{ ok: true }]);
    });
});
