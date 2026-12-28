import type { RpcHandler } from "../context";
import { ValidationError } from "../../util";
import { FileService } from "../../services/files";
import {
    importAndStartStack,
    importStackFiles as importStackFilesOnNode,
    removeImportedStack as removeImportedStackOnNode,
    startImportedStack as startImportedStackOnNode,
} from "../../services/stack-import";
import { log } from "../../log";

function fail(reply: (...args: unknown[]) => void, error: unknown): void {
    const e = error as { code?: string; message?: string };
    const payload = {
        ok: false,
        code: e?.code ?? (error instanceof Error ? FileService.errorCode(error) : "error"),
        message: String(e?.message ?? error),
    };
    reply(payload);
    if (payload.message) {
        log.debug("stack-move", "Import failure: " + payload.message);
    }
}

function requireStackName(stackName: unknown): string {
    if (typeof stackName !== "string" || stackName.length === 0) {
        throw new ValidationError("Stack name must be a string");
    }
    return stackName;
}

const importStack: RpcHandler = async (ctx, args, reply) => {
    const [stackName, files, remap] = args;
    try {
        const name = requireStackName(stackName);
        await importAndStartStack(ctx.runtime, ctx.session, name, files, { userId: ctx.session.userID }, remap);
        reply({ ok: true });
    } catch (error) {
        fail(reply, error);
    }
};

const importStackFiles: RpcHandler = async (ctx, args, reply) => {
    const [stackName, files, dirs, remap] = args;
    try {
        const name = requireStackName(stackName);
        await importStackFilesOnNode(ctx.runtime, name, files, dirs, { userId: ctx.session.userID }, remap);
        reply({ ok: true });
    } catch (error) {
        fail(reply, error);
    }
};

const startImportedStack: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        const name = requireStackName(stackName);
        await startImportedStackOnNode(ctx.runtime, ctx.session, name);
        reply({ ok: true });
    } catch (error) {
        fail(reply, error);
    }
};

const removeImportedStack: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        const name = requireStackName(stackName);
        await removeImportedStackOnNode(ctx.runtime, name);
        reply({ ok: true });
    } catch (error) {
        fail(reply, error);
    }
};

export const stackImportHandlers: Record<string, RpcHandler> = {
    importStack,
    importStackFiles,
    startImportedStack,
    removeImportedStack,
};
