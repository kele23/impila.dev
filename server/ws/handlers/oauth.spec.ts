import { describe, expect, it, vi } from "vitest";
import { StepUpRequiredError } from "../../services/step-up";
import { oauthHandlers } from "./oauth";
import type { RpcContext, RpcReply } from "../context";

async function call(handler: string, args: unknown[], ctx: RpcContext): Promise<unknown> {
    const replies: unknown[] = [];
    const reply: RpcReply = (...replyArgs: unknown[]) => {
        replies.push(replyArgs.length === 1 ? replyArgs[0] : replyArgs);
    };
    await oauthHandlers[handler](ctx, args, reply);
    return replies[0];
}

const PARAMS = {
    client_id: "client-1",
    redirect_uri: "http://127.0.0.1:7777/cb",
    response_type: "code",
    scope: "read",
    state: "s1",
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
    resource: "https://impila.example.com/mcp",
};

function makeContext(oauthOverrides: Record<string, unknown> = {}, userID: number | undefined = 1) {
    const oauth = {
        getConsentInfo: vi.fn(() => ({
            clientId: "client-1",
            clientName: "Client",
            scopes: ["read"],
            resource: "https://impila.example.com/mcp",
            redirectUri: "http://127.0.0.1:7777/cb",
            state: "s1",
        })),
        decideConsent: vi.fn(() => ({ redirectUrl: "http://127.0.0.1:7777/cb?code=abc&state=s1" })),
        ...oauthOverrides,
    };
    const authz = {
        requireUser: vi.fn((id: number | undefined) => {
            if (!id) {
                throw new Error("You are not logged in.");
            }
            return { id, username: "alice", role: "user" };
        }),
    };
    const stepUp = {
        requireGrant: vi.fn((input: { token?: unknown }) => {
            if (input.token !== "grant") {
                throw new StepUpRequiredError(["passkey"]);
            }
        }),
    };
    const runtime = { config: { port: 5001 }, oauth, authz, stepUp };
    const session = { id: "session-1", userID, origin: "https://impila.example.com", endpoint: "", peerAuthorized: false };
    const ctx = { runtime, session } as unknown as RpcContext;
    return { ctx, oauth, authz, stepUp };
}

describe("OAuth consent RPC handlers", () => {
    it("returns the validated consent request for a logged-in user", async () => {
        const harness = makeContext();
        const res = await call("getOAuthConsentRequest", [PARAMS], harness.ctx);
        expect(res).toMatchObject({
            ok: true,
            consent: { clientId: "client-1", clientName: "Client", scopes: ["read"] },
        });
        expect(harness.oauth.getConsentInfo).toHaveBeenCalledWith(PARAMS, "https://impila.example.com");
    });

    it("records approve and deny decisions and returns the redirect URL", async () => {
        const harness = makeContext();
        const approved = await call("decideOAuthConsent", [{ ...PARAMS, approve: true }], harness.ctx);
        expect(approved).toEqual({ ok: true, redirectUrl: "http://127.0.0.1:7777/cb?code=abc&state=s1" });
        expect(harness.oauth.decideConsent).toHaveBeenCalledWith(PARAMS, true, 1, "https://impila.example.com");
        // Read-only consent does not require step-up.
        expect(harness.stepUp.requireGrant).not.toHaveBeenCalled();

        await call("decideOAuthConsent", [{ ...PARAMS, approve: false }], harness.ctx);
        expect(harness.oauth.decideConsent).toHaveBeenLastCalledWith(PARAMS, false, 1, "https://impila.example.com");
    });

    it("requires step-up before approving write or admin scoped OAuth grants", async () => {
        const cases = [
            { scope: "read write", scopes: ["read", "write"] },
            { scope: "read admin", scopes: ["read", "admin"] },
        ] as const;
        for (const { scope, scopes } of cases) {
            const harness = makeContext({
                getConsentInfo: vi.fn(() => ({
                    clientId: "client-1",
                    clientName: "Client",
                    scopes: [...scopes],
                    resource: "https://impila.example.com/mcp",
                    redirectUri: "http://127.0.0.1:7777/cb",
                    state: "s1",
                })),
            });
            const params = { ...PARAMS, scope };
            const blocked = await call("decideOAuthConsent", [{ ...params, approve: true }], harness.ctx);
            expect(blocked).toEqual({
                ok: false,
                code: "STEP_UP_REQUIRED",
                stepUpRequired: true,
                stepUpMethods: ["passkey"],
                msg: "stepUp.required",
                msgi18n: true,
            });
            expect(harness.stepUp.requireGrant).toHaveBeenCalledWith({
                token: undefined,
                userId: 1,
                sessionId: "session-1",
                event: "decideOAuthConsent",
            });
            expect(harness.oauth.decideConsent).not.toHaveBeenCalled();

            (harness.ctx as unknown as { stepUpGrant?: string }).stepUpGrant = "grant";
            const approved = await call("decideOAuthConsent", [{ ...params, approve: true }], harness.ctx);
            expect(approved).toEqual({ ok: true, redirectUrl: "http://127.0.0.1:7777/cb?code=abc&state=s1" });
            expect(harness.stepUp.requireGrant).toHaveBeenLastCalledWith({
                token: "grant",
                userId: 1,
                sessionId: "session-1",
                event: "decideOAuthConsent",
            });
            expect(harness.oauth.decideConsent).toHaveBeenCalledWith(params, true, 1, "https://impila.example.com");

            // Denying a write/admin-scoped request mints no token and needs no step-up.
            harness.stepUp.requireGrant.mockClear();
            harness.oauth.decideConsent.mockClear();
            const denied = await call("decideOAuthConsent", [{ ...params, approve: false }], harness.ctx);
            expect(denied).toEqual({ ok: true, redirectUrl: "http://127.0.0.1:7777/cb?code=abc&state=s1" });
            expect(harness.stepUp.requireGrant).not.toHaveBeenCalled();
            expect(harness.oauth.decideConsent).toHaveBeenCalledWith(params, false, 1, "https://impila.example.com");
        }
    });

    it("requires login, validates the approve flag and forwards OAuth errors as messages", async () => {
        const anonymous = makeContext();
        (anonymous.ctx as unknown as { session: { userID?: number } }).session.userID = undefined;
        const denied = await call("getOAuthConsentRequest", [PARAMS], anonymous.ctx);
        expect(denied).toMatchObject({ ok: false });
        expect(anonymous.oauth.getConsentInfo).not.toHaveBeenCalled();

        const harness = makeContext();
        const invalid = await call("decideOAuthConsent", [{ ...PARAMS, approve: "yes" }], harness.ctx);
        expect(invalid).toMatchObject({ ok: false });
        expect(harness.oauth.decideConsent).not.toHaveBeenCalled();

        const { OAuthError } = await import("../../services/oauth");
        const failing = makeContext({
            getConsentInfo: vi.fn(() => {
                throw new OAuthError(400, "invalid_request", "Redirect URI is not registered");
            }),
        });
        expect(await call("getOAuthConsentRequest", [PARAMS], failing.ctx)).toEqual({
            ok: false,
            msg: "Redirect URI is not registered",
        });
    });
});
