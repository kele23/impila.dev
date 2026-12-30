import { afterEach, describe, expect, it, vi } from "vitest";
import { decideOAuthConsent, readOAuthConsentParams } from "./oauth";
import { beginStepUpActivity, endStepUpActivity, resetStepUpActivityForTests } from "./step-up-activity";

const REQUIRED =
    "client_id=client-1&redirect_uri=https://client.example/cb&response_type=code&code_challenge=abc123&code_challenge_method=S256";

describe("readOAuthConsentParams", () => {
    it("parses the required and optional authorization parameters", () => {
        expect(readOAuthConsentParams(`?${REQUIRED}&scope=read%20write&state=xyz&resource=https://node.example/api`)).toEqual({
            client_id: "client-1",
            redirect_uri: "https://client.example/cb",
            response_type: "code",
            code_challenge: "abc123",
            code_challenge_method: "S256",
            scope: "read write",
            state: "xyz",
            resource: "https://node.example/api",
        });
    });

    it("accepts a query string without a leading question mark and omits absent optional fields", () => {
        expect(readOAuthConsentParams(REQUIRED)).toEqual({
            client_id: "client-1",
            redirect_uri: "https://client.example/cb",
            response_type: "code",
            code_challenge: "abc123",
            code_challenge_method: "S256",
        });
    });

    it("drops extra and unsafe parameters", () => {
        const parsed = readOAuthConsentParams(`?${REQUIRED}&approve=true&client_secret=leak&redirect_uri_extra=evil&foo=bar`);
        expect(parsed).toEqual({
            client_id: "client-1",
            redirect_uri: "https://client.example/cb",
            response_type: "code",
            code_challenge: "abc123",
            code_challenge_method: "S256",
        });
        expect(parsed).not.toHaveProperty("approve");
        expect(parsed).not.toHaveProperty("client_secret");
        expect(parsed).not.toHaveProperty("foo");
    });

    it("ignores empty optional parameters", () => {
        expect(readOAuthConsentParams(`?${REQUIRED}&scope=&state=&resource=`)).toEqual({
            client_id: "client-1",
            redirect_uri: "https://client.example/cb",
            response_type: "code",
            code_challenge: "abc123",
            code_challenge_method: "S256",
        });
    });

    it("returns null when a required field is missing or blank", () => {
        const fields = REQUIRED.split("&");
        for (let i = 0; i < fields.length; i++) {
            const without = fields.filter((_, index) => index !== i).join("&");
            expect(readOAuthConsentParams(`?${without}`)).toBeNull();
        }
        expect(
            readOAuthConsentParams("?client_id=&redirect_uri=x&response_type=code&code_challenge=c&code_challenge_method=S256"),
        ).toBeNull();
        expect(
            readOAuthConsentParams("?client_id=%20%20&redirect_uri=x&response_type=code&code_challenge=c&code_challenge_method=S256"),
        ).toBeNull();
    });

    it("returns null for an empty query string", () => {
        expect(readOAuthConsentParams("")).toBeNull();
        expect(readOAuthConsentParams("?")).toBeNull();
    });
});

describe("OAuth consent client timeout", () => {
    afterEach(() => {
        vi.useRealTimers();
        resetStepUpActivityForTests();
    });

    it("pauses the consent timeout while the step-up modal is active", async () => {
        vi.useFakeTimers();
        beginStepUpActivity();
        const pending = decideOAuthConsent(
            {
                client_id: "client-1",
                redirect_uri: "https://client.example/cb",
                response_type: "code",
                code_challenge: "abc123",
                code_challenge_method: "S256",
                scope: "read write",
            },
            true,
        );
        await vi.advanceTimersByTimeAsync(60000);
        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
        endStepUpActivity();
        await vi.advanceTimersByTimeAsync(14999);
        await Promise.resolve();
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toEqual({ ok: false, msg: "oauth.errors.timeout", msgi18n: true });
    });
});
