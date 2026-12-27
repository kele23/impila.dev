import { log } from "../log";
import type { Runtime } from "../runtime";
import { PEER_CAPABILITY_MOVE_V2, parseStoredPeerCapabilities } from "./peers";
import { MOVE_PROGRESS_EVENT } from "./snapshot-types";

/** Long remote timeout for restoring a staged snapshot on the target peer. */
export const MOVE_V2_REMOTE_TIMEOUT_MS = 30 * 60 * 1000;

/** True when the paired node advertised the move-v2 capability. */
export function peerSupportsMoveV2(runtime: Runtime, nodeId: string): boolean {
    try {
        const row = runtime.peers.get(nodeId);
        if (!row) {
            return false;
        }
        return parseStoredPeerCapabilities(row.capabilities).includes(PEER_CAPABILITY_MOVE_V2);
    } catch {
        return false;
    }
}

/**
 * Push a move progress agentEvent to every logged-in browser session whose
 * active user can view the stack on the local endpoint "". The event always
 * carries endpoint "" explicitly so browser-side filtering matches the local
 * source even when the session is bound to another endpoint. Failures are
 * swallowed.
 */
export function emitMoveProgress(runtime: Runtime, stackName: string, phase: string, message?: string): void {
    const sessions = runtime.sessions;
    if (!sessions) {
        return;
    }
    const progress: { stackName: string; phase: string; message?: string } = { stackName, phase };
    if (message !== undefined && message.length > 0) {
        progress.message = message;
    }
    for (const session of sessions.values()) {
        if (!session.userID) {
            continue;
        }
        const user = runtime.authz.findActiveUser(session.userID);
        if (!user) {
            continue;
        }
        let canView = false;
        try {
            canView = runtime.authz.canViewStack(user, "", stackName);
        } catch {
            canView = false;
        }
        if (!canView) {
            continue;
        }
        try {
            session.sendAgentEvent(MOVE_PROGRESS_EVENT, { ok: true, endpoint: "", progress });
        } catch (error) {
            log.warn("stack-move", "Failed to emit move progress event: " + (error instanceof Error ? error.message : String(error)));
        }
    }
}
