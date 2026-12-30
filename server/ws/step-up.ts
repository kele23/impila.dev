import type { RpcContext } from "./context";
import type { Runtime } from "../runtime";
import { StepUpRequiredError } from "../services/step-up";

/**
 * Catalog of browser RPCs that require a fresh admin/privileged step-up grant.
 * Values group RPCs for documentation and tests. Authorization (admin or per-stack
 * grants) still runs before step-up enforcement; step-up never elevates a role.
 *
 * Deliberately NOT listed:
 * - Read-only admin RPCs (settings/ops/gateway/user/audit reads, previews, lists).
 * - Self-service RPCs with their own re-auth (login, invite redeem, changePassword,
 *   passkey registration/removal).
 * - Peer-tunneled RPCs (cert store, snapshot store, stack import/data, migration
 *   restore, gateway announcements, node inventory/ports) which are authenticated by
 *   the paired-peer tunnel, not a browser session, and are documented as an exception.
 * - MCP scoped tokens, which authenticate API tokens with their own scope checks.
 */
export const STEP_UP_EVENTS: Readonly<Record<string, string>> = {
    setSettings: "settings",
    resetAllSessions: "session-reset",
    createUser: "users",
    setUserRole: "users",
    setUserActive: "users",
    resetUserCredentials: "users",
    createTag: "access",
    deleteTag: "access",
    setStackTags: "access",
    setUserAccess: "access",
    createApiToken: "tokens",
    revokeApiToken: "tokens",
    createPeerInvite: "peers",
    consumePeerInvite: "peers",
    updatePeer: "peers",
    revokePeer: "peers",
    updateLocalNode: "peers",
    saveGatewayRoute: "gateway",
    deleteGatewayRoute: "gateway",
    gatewayMoveRoute: "gateway",
    saveGatewayEndpointRoute: "gateway",
    deleteGatewayEndpointRoute: "gateway",
    saveGatewaySettings: "gateway",
    setOpsConfig: "ops",
    testAlertChannel: "ops",
    runOpsTask: "ops",
    runSelfUpdate: "ops",
    executeGatewayPlacement: "ops",
    deployStack: "stacks",
    saveStack: "stacks",
    updateStack: "stacks",
    deleteStack: "stacks",
    downStack: "stacks",
    moveStack: "stacks",
    drainNode: "stacks",
    writeStackFile: "stack-files",
    createStackFile: "stack-files",
    renameStackFile: "stack-files",
    deleteStackFile: "stack-files",
    mainTerminal: "terminals",
    interactiveTerminal: "terminals",
    createStackSnapshot: "snapshots",
    restoreStackSnapshot: "snapshots",
    deleteStackSnapshot: "snapshots",
    setSnapshotSchedule: "snapshots",
    deleteSnapshotSchedule: "snapshots",
};

const STEP_UP_EVENT_SET = new Set(Object.keys(STEP_UP_EVENTS));

export function requiresStepUp(event: string): boolean {
    return STEP_UP_EVENT_SET.has(event);
}

/**
 * Enforce step-up for a cataloged event. Runs after authorization so non-admins
 * are still rejected by the normal admin/ACL checks and cannot use step-up to
 * escalate. Disable-auth mode is an explicit, documented exception: there is no
 * login boundary to re-authenticate against.
 */
export async function enforceStepUp(ctx: RpcContext, event: string, grant: unknown): Promise<void> {
    if (!requiresStepUp(event)) {
        return;
    }
    await enforceStepUpForAction(ctx, event, grant);
}

/**
 * Enforce a fresh step-up grant for one action regardless of the catalog. Used
 * for conditional admin operations, such as revoking another user's session,
 * where self-service revocation must remain available without re-auth.
 */
export async function enforceStepUpForAction(ctx: RpcContext, event: string, grant: unknown): Promise<void> {
    const runtime = ctx.runtime as Partial<Runtime>;
    if (typeof runtime.settings?.get === "function" && (await runtime.settings.get("disableAuth"))) {
        return;
    }
    const userId = ctx.session.userID;
    if (!userId) {
        throw new Error("You are not logged in.");
    }
    if (!runtime.stepUp) {
        throw new StepUpRequiredError([]);
    }
    runtime.stepUp.requireGrant({ token: grant, userId, sessionId: ctx.session.id, event });
}
