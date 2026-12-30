import { emitTopAck } from "./socket";
import { withStepUpAwareTimeout } from "./step-up-timeout";
import type { AccessGrant, BaseRes, CreateTagRes, MyAccessRes, SetStackTagsRes, UserAccessRes } from "./types";

export const ACCESS_REQUEST_TIMEOUT_MS = 15000;

function timeoutResult<T extends BaseRes>(key: string): T {
    return {
        ok: false,
        msg: key,
        msgi18n: true,
    } as T;
}

function withTimeout<T extends BaseRes>(request: Promise<T>): Promise<T> {
    return withStepUpAwareTimeout(request, {
        timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
        onTimeout: () => timeoutResult<T>("access.errors.timeout"),
        onError: () => timeoutResult<T>("access.errors.generic"),
    });
}

export function getMyAccess(): Promise<MyAccessRes> {
    return withTimeout(emitTopAck<MyAccessRes>("getMyAccess"));
}

export function createTag(name: string): Promise<CreateTagRes> {
    return withTimeout(emitTopAck<CreateTagRes>("createTag", name.trim()));
}

export function deleteTag(id: number): Promise<BaseRes> {
    return withTimeout(emitTopAck<BaseRes>("deleteTag", id));
}

export function setStackTags(endpoint: string, stackName: string, tags: string[]): Promise<SetStackTagsRes> {
    return withTimeout(emitTopAck<SetStackTagsRes>("setStackTags", endpoint, stackName, tags));
}

export function getUserAccess(userId: number): Promise<UserAccessRes> {
    return withTimeout(emitTopAck<UserAccessRes>("getUserAccess", userId));
}

export function setUserAccess(userId: number, input: { instances: string[]; grants: AccessGrant[] }): Promise<UserAccessRes> {
    return withTimeout(
        emitTopAck<UserAccessRes>("setUserAccess", userId, {
            instances: input.instances,
            grants: input.grants.map((grant) => ({
                tagId: grant.tagId,
                canView: grant.canView,
                canManage: grant.canManage,
                canCreate: grant.canCreate,
            })),
        }),
    );
}

/** Ported helper: true when a tag name is granted with the requested permission. */
export function hasTagPermission(
    access: { role?: string; tags?: Array<{ name: string; canView: boolean; canManage: boolean; canCreate: boolean }> } | null,
    tagName: string,
    permission: "canView" | "canManage" | "canCreate",
): boolean {
    if (!access) {
        return false;
    }
    if (access.role === "admin") {
        return true;
    }
    const tag = access.tags?.find((item) => item.name.toLowerCase() === tagName.toLowerCase());
    return tag ? tag[permission] : false;
}

export function canManageStack(
    access: { role?: string; tags?: Array<{ name: string; canView: boolean; canManage: boolean; canCreate: boolean }> } | null,
    stackTags: string[] | undefined,
): boolean {
    if (!access) {
        return false;
    }
    if (access.role === "admin") {
        return true;
    }
    return (stackTags ?? []).some((tag) => hasTagPermission(access, tag, "canManage"));
}
