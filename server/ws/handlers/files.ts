import type { RpcHandler } from "../context";
import { FileService } from "../../services/files";
import { log } from "../../log";
import type { RpcContext } from "../context";

export function fail(reply: (...args: unknown[]) => void, error: unknown) {
    const e = error as { code?: string; message?: string };
    const payload = {
        ok: false,
        code: e?.code ?? (error instanceof Error ? FileService.errorCode(error) : "error"),
        message: String(e?.message ?? error),
    };
    reply(payload);
    if (e?.message) {
        log.debug("file", "Failure: " + payload.message);
    }
}

export function requireStack(ctx: RpcContext, stackName: unknown, mode: "view" | "manage"): void {
    if (typeof stackName !== "string" || stackName.length === 0) {
        throw new Error("Stack name must be a string");
    }
    // Peer calls were authorized by the peer scope check in PeerManager before
    // reaching this handler; browser calls are checked against local grants.
    if ("peerAuthorized" in ctx.session && ctx.session.peerAuthorized) {
        return;
    }
    ctx.runtime.authz.requireStackAccess(ctx.session.userID, ctx.session.endpoint ?? "", stackName, mode);
}

const listStackDir: RpcHandler = async (ctx, args, reply) => {
    const [stackName, subPath] = args;
    try {
        requireStack(ctx, stackName, "view");
        const res = await ctx.runtime.fileService.listDir(stackName as string, subPath);
        reply({
            ok: true,
            entries: res.entries,
            truncated: res.truncated,
        });
    } catch (err) {
        fail(reply, err);
    }
};

const readStackFile: RpcHandler = async (ctx, args, reply) => {
    const [stackName, relPath] = args;
    try {
        requireStack(ctx, stackName, "view");
        const res = await ctx.runtime.fileService.read(stackName as string, relPath);
        reply({
            ok: true,
            content: res.content,
            size: res.size,
            mtimeMs: res.mtimeMs,
        });
    } catch (err) {
        fail(reply, err);
    }
};

const writeStackFile: RpcHandler = async (ctx, args, reply) => {
    const [stackName, relPath, content, expectedMtimeMs] = args;
    try {
        requireStack(ctx, stackName, "manage");
        const res = await ctx.runtime.fileService.write(stackName as string, relPath, content, expectedMtimeMs, {
            userId: ctx.session.userID,
        });
        if (res.canonical) {
            // Same notification saveStack emits, so dashboards refresh now.
            void ctx.runtime.sendStackList().catch((error) => {
                log.error("server", error);
            });
        }
        reply({
            ok: true,
            mtimeMs: res.mtimeMs,
            size: res.size,
        });
    } catch (err) {
        fail(reply, err);
    }
};

const createStackFile: RpcHandler = async (ctx, args, reply) => {
    const [stackName, relPath] = args;
    try {
        requireStack(ctx, stackName, "manage");
        await ctx.runtime.fileService.create(stackName as string, relPath, { userId: ctx.session.userID });
        reply({ ok: true });
    } catch (err) {
        fail(reply, err);
    }
};

const renameStackFile: RpcHandler = async (ctx, args, reply) => {
    const [stackName, fromRel, toRel] = args;
    try {
        requireStack(ctx, stackName, "manage");
        await ctx.runtime.fileService.rename(stackName as string, fromRel, toRel, { userId: ctx.session.userID });
        reply({ ok: true });
    } catch (err) {
        fail(reply, err);
    }
};

const deleteStackFile: RpcHandler = async (ctx, args, reply) => {
    const [stackName, relPath] = args;
    try {
        requireStack(ctx, stackName, "manage");
        await ctx.runtime.fileService.delete(stackName as string, relPath, { userId: ctx.session.userID });
        reply({ ok: true });
    } catch (err) {
        fail(reply, err);
    }
};

export const fileHandlers: Record<string, RpcHandler> = {
    listStackDir,
    readStackFile,
    writeStackFile,
    createStackFile,
    renameStackFile,
    deleteStackFile,
};
