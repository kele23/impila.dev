import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { emitTopAck } = vi.hoisted(() => ({ emitTopAck: vi.fn() }));

vi.mock("./socket", () => ({ emitTopAck }));

import {
    ACCESS_REQUEST_TIMEOUT_MS,
    canManageStack,
    createTag,
    deleteTag,
    getMyAccess,
    getUserAccess,
    hasTagPermission,
    setStackTags,
    setUserAccess,
} from "./access";

beforeEach(() => {
    emitTopAck.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("access RPC wrappers", () => {
    it("loads own access and manages tags", async () => {
        emitTopAck.mockResolvedValue({ ok: true });
        await getMyAccess();
        expect(emitTopAck).toHaveBeenCalledWith("getMyAccess");
        await createTag("  Media  ");
        expect(emitTopAck).toHaveBeenCalledWith("createTag", "Media");
        await deleteTag(4);
        expect(emitTopAck).toHaveBeenCalledWith("deleteTag", 4);
    });

    it("sends stack tags and user grants using positional/canonical payloads", async () => {
        emitTopAck.mockResolvedValue({ ok: true });
        await setStackTags("", "demo", ["media"]);
        expect(emitTopAck).toHaveBeenCalledWith("setStackTags", "", "demo", ["media"]);

        await getUserAccess(7);
        expect(emitTopAck).toHaveBeenCalledWith("getUserAccess", 7);

        await setUserAccess(7, {
            instances: [""],
            grants: [{ tagId: 2, canView: true, canManage: true, canCreate: false }],
        });
        expect(emitTopAck).toHaveBeenCalledWith("setUserAccess", 7, {
            instances: [""],
            grants: [{ tagId: 2, canView: true, canManage: true, canCreate: false }],
        });
    });

    it("returns a translated timeout ack and maps promise rejections", async () => {
        vi.useFakeTimers();
        emitTopAck.mockReturnValue(new Promise(() => {}));
        const pending = getMyAccess();
        await vi.advanceTimersByTimeAsync(ACCESS_REQUEST_TIMEOUT_MS);
        await expect(pending).resolves.toEqual({
            ok: false,
            msg: "access.errors.timeout",
            msgi18n: true,
        });
        vi.useRealTimers();
        emitTopAck.mockRejectedValue(new Error("boom"));
        await expect(getMyAccess()).resolves.toEqual({
            ok: false,
            msg: "access.errors.generic",
            msgi18n: true,
        });
    });
});

describe("access helpers", () => {
    it("checks tag permissions and stack manage rights for users and admins", () => {
        expect(hasTagPermission({ role: "admin", tags: [] }, "media", "canManage")).toBe(true);
        expect(
            hasTagPermission(
                { role: "user", tags: [{ name: "media", canView: true, canManage: false, canCreate: false }] },
                "MEDIA",
                "canView",
            ),
        ).toBe(true);
        expect(
            hasTagPermission(
                { role: "user", tags: [{ name: "media", canView: true, canManage: false, canCreate: false }] },
                "media",
                "canManage",
            ),
        ).toBe(false);
        const access = {
            role: "user",
            tags: [{ name: "media", canView: true, canManage: true, canCreate: true }],
        };
        expect(canManageStack(access, ["media"])).toBe(true);
        expect(canManageStack(access, ["prod"])).toBe(false);
        expect(canManageStack(access, [])).toBe(false);
        expect(canManageStack({ role: "admin", tags: [] }, [])).toBe(true);
        expect(canManageStack(null, ["media"])).toBe(false);
    });
});
