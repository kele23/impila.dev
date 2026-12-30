import { log } from "./log";
import { ERROR_TYPE_VALIDATION } from "../common/util-common";
import { StepUpRequiredError } from "./services/step-up";

export interface LoggedInSession {
    userID?: number;
    /** Peer tunnel sessions are authenticated by the encrypted handshake. */
    peerAuthorized?: boolean;
}

export class ValidationError extends Error {}

export function checkLogin(session: LoggedInSession) {
    if (!session.userID && !session.peerAuthorized) {
        throw new Error("You are not logged in.");
    }
}

export type ReplyFn = (...args: unknown[]) => void;

/**
 * Error-ack semantics preserved from the legacy Socket.IO server: any Error
 * (including ValidationError) is reported as { ok: false, msg, msgi18n: true };
 * non-Error thrown values are only logged and never call the callback.
 */
export function callbackError(error: unknown, callback: unknown) {
    if (typeof callback !== "function") {
        log.error("console", "Callback is not a function");
        return;
    }

    if (error instanceof StepUpRequiredError) {
        callback({
            ok: false,
            code: error.code,
            stepUpRequired: true,
            stepUpMethods: error.methods,
            msg: error.message,
            msgi18n: true,
        });
    } else if (error instanceof Error) {
        callback({
            ok: false,
            msg: error.message,
            msgi18n: true,
        });
    } else if (error instanceof ValidationError) {
        callback({
            ok: false,
            type: ERROR_TYPE_VALIDATION,
            msg: error.message,
            msgi18n: true,
        });
    } else {
        log.debug("console", "Unknown error: " + error);
    }
}

export function callbackResult(result: unknown, callback: unknown) {
    if (typeof callback !== "function") {
        log.error("console", "Callback is not a function");
        return;
    }
    callback(result);
}
