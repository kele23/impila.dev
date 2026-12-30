import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/browser";
import { emitTopAck } from "./socket";
import type {
    BaseRes,
    PasskeyAuthenticationFinishRes,
    PasskeyAuthenticationStartRes,
    PasskeyRegistrationFinishRes,
    PasskeyRegistrationInput,
    PasskeyRegistrationStartRes,
    PasskeyRemoveInput,
    PasskeyRemoveRes,
    PasskeyStatusRes,
    PasskeyStepUpFinishRes,
    PasskeyStepUpStartRes,
    RecoveryLoginRes,
} from "./types";

export const PASSKEY_REQUEST_TIMEOUT_MS = 15000;

function timeoutResult<T extends BaseRes>(key: string): T {
    return {
        ok: false,
        msg: key,
        msgi18n: true,
    } as T;
}

function withTimeout<T extends BaseRes>(request: Promise<T>): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(timeoutResult<T>("passkeys.errors.timeout"));
        }, PASSKEY_REQUEST_TIMEOUT_MS);

        request.then(
            (res) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(res);
            },
            () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(timeoutResult<T>("passkeys.errors.generic"));
            },
        );
    });
}

export function getPasskeyStatus(): Promise<PasskeyStatusRes> {
    return withTimeout(emitTopAck<PasskeyStatusRes>("getPasskeyStatus"));
}

export function startPasskeyRegistration(input: PasskeyRegistrationInput): Promise<PasskeyRegistrationStartRes> {
    return withTimeout(
        emitTopAck<PasskeyRegistrationStartRes>("startPasskeyRegistration", {
            currentPassword: input.currentPassword,
            stepUpToken: input.stepUpToken,
            label: input.label?.trim(),
        }),
    );
}

export function finishPasskeyRegistration(flowId: string, response: RegistrationResponseJSON): Promise<PasskeyRegistrationFinishRes> {
    return withTimeout(emitTopAck<PasskeyRegistrationFinishRes>("finishPasskeyRegistration", flowId, response));
}

export function startPasskeyStepUp(): Promise<PasskeyStepUpStartRes> {
    return withTimeout(emitTopAck<PasskeyStepUpStartRes>("startPasskeyStepUp"));
}

export function finishPasskeyStepUp(flowId: string, response: AuthenticationResponseJSON): Promise<PasskeyStepUpFinishRes> {
    return withTimeout(emitTopAck<PasskeyStepUpFinishRes>("finishPasskeyStepUp", flowId, response));
}

export function completePasswordStepUp(password: string): Promise<PasskeyStepUpFinishRes> {
    return withTimeout(emitTopAck<PasskeyStepUpFinishRes>("completePasswordStepUp", { password }));
}

export function removePasskey(input: PasskeyRemoveInput): Promise<PasskeyRemoveRes> {
    return withTimeout(
        emitTopAck<PasskeyRemoveRes>("removePasskey", {
            id: input.id,
            currentPassword: input.currentPassword,
            stepUpToken: input.stepUpToken,
        }),
    );
}

export function startPasskeyAuthentication(username?: string): Promise<PasskeyAuthenticationStartRes> {
    const trimmed = username?.trim();
    return withTimeout(emitTopAck<PasskeyAuthenticationStartRes>("startPasskeyAuthentication", trimmed ? trimmed : undefined));
}

export function finishPasskeyAuthentication(flowId: string, response: AuthenticationResponseJSON): Promise<PasskeyAuthenticationFinishRes> {
    return withTimeout(emitTopAck<PasskeyAuthenticationFinishRes>("finishPasskeyAuthentication", flowId, response));
}

export function loginWithRecoveryCode(username: string, code: string): Promise<RecoveryLoginRes> {
    return withTimeout(
        emitTopAck<RecoveryLoginRes>("loginWithRecoveryCode", {
            username: username.trim(),
            code: code.trim(),
        }),
    );
}
