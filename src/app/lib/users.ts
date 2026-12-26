import { emitTopAck } from "./socket";
import type {
    BaseRes,
    CreateUserInput,
    CreateUserRes,
    CurrentUserRes,
    InviteInfoRes,
    RedeemInviteRes,
    ResetUserCredentialsRes,
    SetUserActiveRes,
    SetUserRoleRes,
    UserListRes,
    UserRole,
} from "./types";

export const USER_REQUEST_TIMEOUT_MS = 15000;

function timeoutResult<T extends BaseRes>(key: string): T {
    return {
        ok: false,
        msg: key,
        msgi18n: true,
    } as T;
}

/** The socket drops pending acks on disconnect; never leave the UI spinning forever. */
function withTimeout<T extends BaseRes>(request: Promise<T>): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(timeoutResult<T>("users.errors.timeout"));
        }, USER_REQUEST_TIMEOUT_MS);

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
                resolve(timeoutResult<T>("users.errors.generic"));
            },
        );
    });
}

export function getCurrentUser(): Promise<CurrentUserRes> {
    return withTimeout(emitTopAck<CurrentUserRes>("getCurrentUser"));
}

export function listUsers(): Promise<UserListRes> {
    return withTimeout(emitTopAck<UserListRes>("listUsers"));
}

export function createUser(input: CreateUserInput): Promise<CreateUserRes> {
    return withTimeout(
        emitTopAck<CreateUserRes>("createUser", {
            username: input.username.trim(),
            role: input.role,
            expiresInHours: input.expiresInHours,
        }),
    );
}

export function setUserRole(id: number, role: UserRole): Promise<SetUserRoleRes> {
    return withTimeout(emitTopAck<SetUserRoleRes>("setUserRole", id, role));
}

export function setUserActive(id: number, active: boolean): Promise<SetUserActiveRes> {
    return withTimeout(emitTopAck<SetUserActiveRes>("setUserActive", id, active));
}

export function resetUserCredentials(id: number, expiresInHours?: number): Promise<ResetUserCredentialsRes> {
    return withTimeout(emitTopAck<ResetUserCredentialsRes>("resetUserCredentials", id, expiresInHours));
}

export function getInviteInfo(token: string): Promise<InviteInfoRes> {
    return withTimeout(emitTopAck<InviteInfoRes>("getInviteInfo", token));
}

export function redeemInvite(token: string, password: string): Promise<RedeemInviteRes> {
    return withTimeout(emitTopAck<RedeemInviteRes>("redeemInvite", token, password));
}

/** Absolute URL shared out of band by the admin; no email is involved. */
export function buildInviteUrl(token: string): string {
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    return origin + "/?invite=" + encodeURIComponent(token);
}

export function readInviteTokenFromLocation(): string | null {
    if (typeof window === "undefined") {
        return null;
    }
    const token = new URLSearchParams(window.location.search).get("invite");
    return token && token.trim() ? token.trim() : null;
}
