import type { RpcHandler } from "../context";
import { ValidationError } from "../../util";
import { FileService } from "../../services/files";
import { importAndStartStack } from "../../services/stack-import";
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

const importStack: RpcHandler = async (ctx, args, reply) => {
    const [stackName, files] = args;
    try {
        if (typeof stackName !== "string" || stackName.length === 0) {
            throw new ValidationError("Stack name must be a string");
        }
        await importAndStartStack(ctx.runtime, ctx.session, stackName, files, { userId: ctx.session.userID });
        reply({ ok: true });
    } catch (error) {
        fail(reply, error);
    }
};

export const stackImportHandlers: Record<string, RpcHandler> = {
    importStack,
};
