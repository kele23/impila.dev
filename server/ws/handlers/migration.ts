import type { RpcHandler, RpcReply } from "../context";
import { log } from "../../log";
import { deleteSnapshot } from "../../services/snapshot-store";
import { MIGRATION_RESTORE_EVENT } from "../../services/snapshot-types";
import { restoreStagedSnapshot } from "../../services/snapshots";

function fail(reply: RpcReply, error: unknown) {
    const started = (error as { started?: unknown } | null)?.started === true;
    reply({ ok: false, msg: error instanceof Error ? error.message : String(error), started });
}

/**
 * Peer-only handler used by move v2: the calling peer staged a snapshot in
 * our backup store and asks us to restore it as a new stack. The snapshot
 * owner is always the calling peer session, never an argument. The staged
 * snapshot is always removed from our local store after the restore attempt
 * succeeds or fails, so the source never races a still-running restore.
 */
const migrationRestore: RpcHandler = async (ctx, args, reply) => {
    try {
        if (!("peerAuthorized" in ctx.session && ctx.session.peerAuthorized)) {
            throw new Error("migrationRestore is only allowed over a peer tunnel");
        }
        const ownerNodeId = "peerNodeId" in ctx.session ? ctx.session.peerNodeId : undefined;
        if (typeof ownerNodeId !== "string" || ownerNodeId.length === 0) {
            throw new Error("Unable to determine the calling peer node");
        }
        const [stackName, snapshotId, start, portRemap, portRemapEnv] = args;
        const actor = { userId: ctx.session.userID ?? 0, endpoint: "" };
        let result: { stackName: string };
        try {
            result = await restoreStagedSnapshot(ctx.runtime, ctx.session, actor, {
                ownerNodeId,
                stackName,
                snapshotId,
                targetStackName: stackName,
                start,
                cleanupOnStartFailure: true,
                portRemap,
                portRemapEnv,
            });
        } finally {
            try {
                await deleteSnapshot(ctx.runtime.config.backupDir, ownerNodeId, stackName, snapshotId);
            } catch (error) {
                log.warn(
                    "migration",
                    "Failed to remove staged snapshot " +
                        String(snapshotId) +
                        ": " +
                        (error instanceof Error ? error.message : String(error)),
                );
            }
        }
        reply({ ok: true, stackName: result.stackName });
    } catch (error) {
        fail(reply, error);
    }
};

export const migrationHandlers: Record<string, RpcHandler> = {
    [MIGRATION_RESTORE_EVENT]: migrationRestore,
};
