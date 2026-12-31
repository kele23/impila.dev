import { ALL_ENDPOINTS, getCombinedTerminalName, getComposeTerminalName, getContainerExecTerminalName } from "../../common/util-common";
import { callbackError } from "../util";
import { log } from "../log";
import type { UserRow } from "../db/repositories";
import type { ClientSession } from "./session";
import type { RpcContext, RpcHandler, RpcReply } from "./context";
import { mainHandlers } from "./handlers/auth-settings";
import { fileHandlers } from "./handlers/files";
import { peerHandlers } from "./handlers/peers";
import { stackHandlers } from "./handlers/stacks";
import { gatewayHandlers } from "./handlers/gateway";
import { terminalHandlers } from "./handlers/terminals";
import { tokenHandlers } from "./handlers/tokens";
import { userHandlers } from "./handlers/users";
import { passkeyHandlers } from "./handlers/passkeys";
import { stepUpHandlers } from "./handlers/step-up";
import { accessHandlers } from "./handlers/access";
import { oauthHandlers } from "./handlers/oauth";
import { stackMoveHandlers } from "./handlers/stack-move";
import { snapshotHandlers } from "./handlers/snapshots";
import { nodeOpsHandlers, opsHandlers } from "./handlers/ops";
import { normalizeSnapshotTarget, snapshotTargetId } from "../services/snapshot-types";
import { sessionHandlers } from "./handlers/sessions";
import { enforceStepUp } from "./step-up";
import { StepUpRequiredError } from "../services/step-up";

export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** Top-level C->S events (old socket.emit(event, ...args)). */
export const topHandlers: Record<string, RpcHandler> = {
    ...mainHandlers,
    ...sessionHandlers,
    ...peerHandlers,
    ...fileHandlers,
    ...tokenHandlers,
    ...userHandlers,
    ...passkeyHandlers,
    ...stepUpHandlers,
    ...accessHandlers,
    ...oauthHandlers,
    ...stackMoveHandlers,
    ...opsHandlers,
    ...gatewayHandlers,
    // Read-only terminal completion: login required, terminal ACLs enforced in the handler.
    terminalSuggest: terminalHandlers.terminalSuggest,
};

/** Agent-wrapped C->S events (old socket.emit("agent", endpoint, event, ...args)). */
export const agentHandlers: Record<string, RpcHandler> = {
    ...stackHandlers,
    ...terminalHandlers,
    ...fileHandlers,
    ...snapshotHandlers,
    ...nodeOpsHandlers,
    ...gatewayHandlers,
};

const PUBLIC_TOP_EVENTS = new Set([
    "setup",
    "login",
    "loginByToken",
    "getInviteInfo",
    "redeemInvite",
    "startPasskeyAuthentication",
    "finishPasskeyAuthentication",
    "loginWithRecoveryCode",
]);

const SELF_SERVICE_TOP_EVENTS = new Set([
    // Peer list is readable by any logged-in user; every peer management RPC
    // (invite, pair, update, revoke, ping, rename) stays admin-only by default.
    "peerList",
    "changePassword",
    "logout",
    "listSessions",
    "revokeSession",
    "getCurrentUser",
    "disconnectOtherSocketClients",
    "composerize",
    "getPasskeyStatus",
    "startPasskeyRegistration",
    "finishPasskeyRegistration",
    "startPasskeyStepUp",
    "finishPasskeyStepUp",
    "completePasswordStepUp",
    "removePasskey",
    "getMyAccess",
    "getOAuthConsentRequest",
    "decideOAuthConsent",
    "moveStack",
    // Mirrors moveStack authorization (manage source + create target with tags), read-only.
    "previewMoveStackPorts",
    // File handlers enforce per-stack view/manage grants inside the handler.
    "listStackDir",
    "readStackFile",
    "writeStackFile",
    "createStackFile",
    "renameStackFile",
    "deleteStackFile",
    // Token handlers scope every operation to the logged-in user's own tokens.
    "listApiTokens",
    "createApiToken",
    "revokeApiToken",
    // Gateway handlers enforce per-stack view/manage grants inside the handler.
    "getGatewayStatus",
    "saveGatewayRoute",
    "deleteGatewayRoute",
    // Terminal completion enforces MainTerminal console/admin and stack Manage rules in the handler.
    "terminalSuggest",
]);

type StackAccessMode = "view" | "manage";

type AgentRule =
    | { kind: "stack"; stackArg: number; mode: StackAccessMode; interactive?: boolean }
    | { kind: "create" }
    | { kind: "terminal"; mode: StackAccessMode }
    | { kind: "list" }
    | { kind: "self" }
    | { kind: "admin" };

/** Per-event rules for agent handlers; unknown events stay admin-only by default. */
const AGENT_RULES: Record<string, AgentRule> = {
    deployStack: { kind: "create" },
    saveStack: { kind: "create" },
    deleteStack: { kind: "stack", stackArg: 0, mode: "manage" },
    getStack: { kind: "stack", stackArg: 0, mode: "view" },
    getStackOperation: { kind: "stack", stackArg: 0, mode: "view" },
    requestStackList: { kind: "list" },
    startStack: { kind: "stack", stackArg: 0, mode: "manage" },
    stopStack: { kind: "stack", stackArg: 0, mode: "manage" },
    restartStack: { kind: "stack", stackArg: 0, mode: "manage" },
    updateStack: { kind: "stack", stackArg: 0, mode: "manage" },
    downStack: { kind: "stack", stackArg: 0, mode: "manage" },
    stopStackOperation: { kind: "stack", stackArg: 0, mode: "manage" },
    serviceStatusList: { kind: "stack", stackArg: 0, mode: "view" },
    dockerStats: { kind: "admin" },
    startService: { kind: "stack", stackArg: 0, mode: "manage" },
    stopService: { kind: "stack", stackArg: 0, mode: "manage" },
    restartService: { kind: "stack", stackArg: 0, mode: "manage" },
    getDockerNetworkList: { kind: "admin" },
    interactiveTerminal: { kind: "stack", stackArg: 0, mode: "manage", interactive: true },
    mainTerminal: { kind: "admin" },
    checkMainTerminal: { kind: "admin" },
    terminalInput: { kind: "terminal", mode: "manage" },
    terminalJoin: { kind: "terminal", mode: "view" },
    terminalResize: { kind: "terminal", mode: "manage" },
    // Handler enforces terminal ACLs and returns a uniform fallback for missing
    // or unauthorized terminals (no existence oracle). Instance access still applies.
    terminalSuggest: { kind: "self" },
    leaveCombinedTerminal: { kind: "stack", stackArg: 0, mode: "view" },
    listStackDir: { kind: "stack", stackArg: 0, mode: "view" },
    readStackFile: { kind: "stack", stackArg: 0, mode: "view" },
    writeStackFile: { kind: "stack", stackArg: 0, mode: "manage" },
    createStackFile: { kind: "stack", stackArg: 0, mode: "manage" },
    renameStackFile: { kind: "stack", stackArg: 0, mode: "manage" },
    deleteStackFile: { kind: "stack", stackArg: 0, mode: "manage" },
    snapshotTargets: { kind: "stack", stackArg: 0, mode: "view" },
    listStackSnapshots: { kind: "stack", stackArg: 0, mode: "view" },
    createStackSnapshot: { kind: "stack", stackArg: 0, mode: "manage" },
    restoreStackSnapshot: { kind: "stack", stackArg: 0, mode: "manage" },
    deleteStackSnapshot: { kind: "stack", stackArg: 0, mode: "manage" },
    getSnapshotSchedule: { kind: "stack", stackArg: 0, mode: "view" },
    setSnapshotSchedule: { kind: "stack", stackArg: 0, mode: "manage" },
    deleteSnapshotSchedule: { kind: "stack", stackArg: 0, mode: "manage" },
    listSnapshotRuns: { kind: "stack", stackArg: 0, mode: "view" },
    // Not stack-scoped: active users only, filtered per stack inside the handler.
    listSnapshotStatus: { kind: "list" },
    // Node-local Ops settings and actions: admins can target a paired node.
    getGatewayStatus: { kind: "stack", stackArg: 0, mode: "view" },
    saveGatewayRoute: { kind: "stack", stackArg: 0, mode: "manage" },
    deleteGatewayRoute: { kind: "stack", stackArg: 0, mode: "manage" },
    getGatewayOverview: { kind: "admin" },
    saveGatewayEndpointRoute: { kind: "admin" },
    deleteGatewayEndpointRoute: { kind: "admin" },
    saveGatewaySettings: { kind: "admin" },
    getOpsConfig: { kind: "admin" },
    setOpsConfig: { kind: "admin" },
    getOpsLogRotationStatus: { kind: "admin" },
    listAlertEvents: { kind: "admin" },
    listOpsRuns: { kind: "admin" },
    testAlertChannel: { kind: "admin" },
    runOpsTask: { kind: "admin" },
    getSelfUpdateStatus: { kind: "admin" },
    runSelfUpdate: { kind: "admin" },
};

/** Positional argument holding the optional backup-store target for snapshot agent events. */
const SNAPSHOT_TARGET_STORE_ARGS: Record<string, number> = {
    createStackSnapshot: 1,
    listStackSnapshots: 1,
    restoreStackSnapshot: 3,
    deleteStackSnapshot: 2,
};

interface AgentCallInfo {
    stackName?: string;
    isAdd?: boolean;
    tags?: unknown;
    terminal?: { endpoint: string; stackName: string };
}

/**
 * Re-check the server-side session on every browser RPC. Revocation normally
 * disconnects the socket immediately, but this catches races and direct DB
 * revocations before the close frame is processed.
 */
function ensureSessionActive(session: ClientSession): boolean {
    const authSessionId = session.authSessionId;
    if (!authSessionId) {
        return true;
    }
    const runtime = session.runtime;
    if (typeof runtime.auth?.isSessionActive === "function" && runtime.auth.isSessionActive(authSessionId, session.userID)) {
        return true;
    }
    runtime.stepUp?.revokeSession?.(session.id);
    try {
        session.sendEvent("refresh");
    } catch {
        // ignore
    }
    try {
        session.close(1000, "session-revoked");
    } catch {
        // ignore
    }
    try {
        runtime.removeSession?.(session.id);
    } catch {
        // ignore
    }
    return false;
}

/** Top-level events: self-service for active users, admin for everything else. */
function authorizeTopEvent(session: ClientSession, event: string) {
    if (PUBLIC_TOP_EVENTS.has(event)) {
        return;
    }
    session.runtime.authz.requireUser(session.userID);
    if (!SELF_SERVICE_TOP_EVENTS.has(event)) {
        session.runtime.authz.requireAdmin(session.userID);
    }
}

function registerStackTerminals(session: ClientSession, endpoint: string, stackName: string) {
    session.runtime.registerTerminalStack(getComposeTerminalName(endpoint, stackName), endpoint, stackName);
    session.runtime.registerTerminalStack(getCombinedTerminalName(endpoint, stackName), endpoint, stackName);
}

function prepareAgentCall(session: ClientSession, user: UserRow, endpoint: string, event: string, args: unknown[]): AgentCallInfo {
    const runtime = session.runtime;
    // Instance grants constrain every endpoint a non-admin can address, including
    // paired peers (endpoint = peer nodeId) and the local node (endpoint = "").
    if (!runtime.authz.canAccessInstance(user, endpoint)) {
        throw new Error("You do not have access to this instance.");
    }
    const rule = AGENT_RULES[event];
    if (!rule) {
        runtime.authz.requireAdmin(user.id);
        return {};
    }
    if (rule.kind === "admin") {
        runtime.authz.requireAdmin(user.id);
        return {};
    }
    if (rule.kind === "list" || rule.kind === "self") {
        return {};
    }
    if (rule.kind === "create") {
        const name = args[0];
        if (typeof name !== "string") {
            throw new Error("Name must be a string");
        }
        const isAdd = args[3];
        if (typeof isAdd !== "boolean") {
            throw new Error("isAdd must be a boolean");
        }
        if (isAdd) {
            const tags = event === "deployStack" ? args[5] : args[4];
            runtime.authz.requireStackCreate(user.id, endpoint, tags);
            registerStackTerminals(session, endpoint, name);
            return { stackName: name, isAdd: true, tags };
        }
        runtime.authz.requireStackAccess(user.id, endpoint, name, "manage");
        registerStackTerminals(session, endpoint, name);
        return { stackName: name, isAdd: false };
    }
    if (rule.kind === "stack") {
        const name = args[rule.stackArg];
        if (typeof name !== "string") {
            throw new Error("Stack name must be a string");
        }
        runtime.authz.requireStackAccess(user.id, endpoint, name, rule.mode);
        if (event === "restoreStackSnapshot") {
            const targetStackName = args[2];
            if (typeof targetStackName !== "string" || targetStackName.length === 0) {
                throw new Error("Target stack name must be a string");
            }
            runtime.authz.requireStackCreate(user.id, endpoint, runtime.authz.getStackTags(endpoint, name));
        }
        const targetStoreArg = SNAPSHOT_TARGET_STORE_ARGS[event];
        if (targetStoreArg !== undefined) {
            const target = snapshotTargetId(normalizeSnapshotTarget(args[targetStoreArg]));
            if (target !== "local") {
                runtime.authz.requireInstanceAccess(user.id, target);
            }
        }
        if (event === "setSnapshotSchedule") {
            const schedule = args[1];
            if (schedule && typeof schedule === "object" && !Array.isArray(schedule)) {
                const target = snapshotTargetId(normalizeSnapshotTarget((schedule as { target?: unknown }).target));
                if (target !== "local") {
                    runtime.authz.requireInstanceAccess(user.id, target);
                }
            }
        }
        registerStackTerminals(session, endpoint, name);
        if (rule.interactive) {
            const serviceName = args[1];
            if (typeof serviceName === "string" && serviceName.length > 0) {
                runtime.registerTerminalStack(getContainerExecTerminalName(endpoint, name, serviceName, 0), endpoint, name);
            }
        }
        return { stackName: name };
    }
    const terminalName = args[0];
    if (typeof terminalName !== "string") {
        throw new Error("Terminal name must be a string");
    }
    const context = runtime.getTerminalStack(terminalName);
    if (user.role === "admin") {
        return { terminal: context };
    }
    if (!context || context.endpoint !== endpoint) {
        throw new Error("You do not have access to this terminal.");
    }
    runtime.authz.requireStackAccess(user.id, endpoint, context.stackName, rule.mode);
    return { terminal: context };
}

function applyAgentSuccess(
    session: ClientSession,
    endpoint: string,
    event: string,
    info: AgentCallInfo,
    args: unknown[],
    response: Record<string, unknown>,
) {
    const runtime = session.runtime;
    // Peer relays run the handler under a peer session that sees every stack
    // and backup target; re-apply the calling user's grants on the origin node.
    if (event === "listSnapshotStatus" && response.statuses && typeof response.statuses === "object" && !Array.isArray(response.statuses)) {
        const user = runtime.authz.findActiveUser(session.userID);
        const visible: Record<string, unknown> = {};
        if (user) {
            for (const [stackName, status] of Object.entries(response.statuses as Record<string, unknown>)) {
                if (runtime.authz.canViewStack(user, endpoint, stackName)) {
                    visible[stackName] = status;
                }
            }
        }
        response.statuses = visible;
    }
    if (event === "snapshotTargets" && Array.isArray(response.targets)) {
        const user = runtime.authz.findActiveUser(session.userID);
        response.targets = user
            ? (response.targets as unknown[]).filter((target) => {
                  if (!target || typeof target !== "object" || Array.isArray(target)) {
                      return false;
                  }
                  const id = (target as { id?: unknown }).id;
                  if (typeof id !== "string") {
                      return false;
                  }
                  return id === "local" || runtime.authz.canAccessInstance(user, id);
              })
            : [];
    }
    if (event === "restoreStackSnapshot") {
        const sourceStack = args[0];
        const targetStack = args[2];
        if (typeof sourceStack === "string" && typeof targetStack === "string") {
            const tags = runtime.authz.getStackTags(endpoint, sourceStack);
            runtime.accessControl.clearStackTags(endpoint, targetStack);
            runtime.accessControl.setStackTagsInternal(session.userID ?? null, endpoint, targetStack, tags);
        }
    }
    if (!info.stackName) {
        return;
    }
    if ((event === "saveStack" || event === "deployStack") && info.isAdd && info.tags !== undefined) {
        runtime.accessControl.setStackTagsInternal(session.userID ?? null, endpoint, info.stackName, info.tags);
    }
    if (event === "deleteStack") {
        runtime.accessControl.clearStackTags(endpoint, info.stackName);
    }
    if (event === "getStack") {
        const stack = response.stack;
        if (stack && typeof stack === "object" && !Array.isArray(stack)) {
            (stack as { tags?: unknown }).tags = runtime.authz.getStackTags(endpoint, info.stackName);
        }
    }
}

function makeReply(session: ClientSession, id: number | undefined): RpcReply {
    let replied = false;
    return (...args: unknown[]) => {
        if (replied) {
            return;
        }
        replied = true;
        if (typeof id === "number") {
            session.sendAck(id, args);
        }
    };
}

function makeAgentReply(
    session: ClientSession,
    endpoint: string,
    event: string,
    info: AgentCallInfo,
    args: unknown[],
    reply: RpcReply,
): RpcReply {
    let replied = false;
    return (...ackArgs: unknown[]) => {
        if (replied) {
            return;
        }
        replied = true;
        const response = ackArgs[0];
        if (response && typeof response === "object" && !Array.isArray(response)) {
            const typed = response as Record<string, unknown>;
            if (typed.ok === true) {
                try {
                    applyAgentSuccess(session, endpoint, event, info, args, typed);
                } catch (error) {
                    log.error("access", error instanceof Error ? error.message : String(error));
                }
            }
        }
        reply(...ackArgs);
    };
}

async function invoke(table: Record<string, RpcHandler>, event: string, ctx: RpcContext, args: unknown[], reply: RpcReply) {
    const handler = table[event];
    if (!handler) {
        log.debug("ws", "Unknown event: " + event);
        return;
    }
    try {
        await handler(ctx, args, reply);
    } catch (error) {
        if (error instanceof Error) {
            log.error("ws", `Event ${event} failed: ${error.stack ?? error.message}`);
        } else {
            log.error("ws", `Event ${event} failed: ${String(error)}`);
        }
    }
}

export async function dispatchCall(session: ClientSession, event: string, args: unknown[], id?: number, stepUpGrant?: string) {
    if (!ensureSessionActive(session)) {
        return;
    }
    if (!topHandlers[event]) {
        log.debug("ws", "Unknown event: " + event);
        return;
    }
    const ctx: RpcContext = { runtime: session.runtime, session, stepUpGrant };
    const reply = makeReply(session, id);
    try {
        authorizeTopEvent(session, event);
        await enforceStepUp(ctx, event, stepUpGrant);
    } catch (error) {
        if (!(error instanceof StepUpRequiredError) && error instanceof Error) {
            log.warn("authz", `Denied event ${event}: ${error.message}`);
        }
        callbackError(error, reply);
        return;
    }
    await invoke(topHandlers, event, ctx, args, reply);
}

export async function dispatchCallAgent(
    session: ClientSession,
    endpoint: string,
    eventName: string,
    args: unknown[],
    id?: number,
    stepUpGrant?: string,
) {
    if (!ensureSessionActive(session)) {
        return;
    }
    const ctx: RpcContext = { runtime: session.runtime, session, stepUpGrant };
    const reply = makeReply(session, id);

    try {
        if (typeof endpoint !== "string") {
            throw new Error("Endpoint must be a string: " + endpoint);
        }
        if (typeof eventName !== "string") {
            throw new Error("Event name must be a string");
        }

        const user = session.runtime.authz.requireUser(session.userID);

        if (endpoint === ALL_ENDPOINTS) {
            if (eventName !== "requestStackList") {
                session.runtime.authz.requireAdmin(user.id);
                await enforceStepUp(ctx, eventName, stepUpGrant);
            }
            log.debug("peer", "Sending to all endpoints: " + eventName);
            session.runtime.peerManager.broadcast(eventName, args);
            return;
        }

        const info = prepareAgentCall(session, user, endpoint, eventName, args);
        await enforceStepUp(ctx, eventName, stepUpGrant);
        const wrappedReply = makeAgentReply(session, endpoint, eventName, info, args, reply);

        if (!endpoint || endpoint === session.endpoint) {
            log.debug("peer", "Matched endpoint: " + eventName);
            await invoke(agentHandlers, eventName, ctx, args, wrappedReply);
        } else if (session.runtime.peerManager.hasPeer(endpoint)) {
            log.debug("peer", "Proxying request to " + endpoint + " for " + eventName);
            // Tags live in the primary database; the remote instance's catalog may
            // not contain them, so strip them before forwarding and persist them here
            // after the remote confirms the creation.
            let forwardArgs = args;
            if ((eventName === "saveStack" || eventName === "deployStack") && args[3] === true) {
                forwardArgs = [...args];
                forwardArgs[eventName === "deployStack" ? 5 : 4] = null;
            }
            session.runtime.peerManager.call(endpoint, eventName, forwardArgs, (replyArgs) => {
                wrappedReply(...replyArgs);
            });
        } else {
            log.debug("peer", "Unknown node: " + endpoint);
            reply({ ok: false, msg: "Unknown node: " + endpoint });
        }
    } catch (e) {
        if (!(e instanceof StepUpRequiredError) && e instanceof Error) {
            log.warn("agent", e.message);
        }
        if (session.userID) {
            callbackError(e, reply);
        }
    }
}

/**
 * Process one WebSocket text frame according to the WS RPC envelope.
 * Binary frames close 1003, malformed JSON closes 1003 and frames above
 * 16 MiB close 1009.
 */
export function handleClientMessage(session: ClientSession, rawData: unknown) {
    if (typeof rawData !== "string") {
        session.close(1003, "Binary frames are not supported");
        return;
    }

    if (Buffer.byteLength(rawData, "utf8") > MAX_FRAME_BYTES) {
        session.close(1009, "Message too big");
        return;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(rawData);
    } catch {
        session.close(1003, "Malformed JSON");
        return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        session.close(1003, "Malformed frame");
        return;
    }

    const frame = parsed as Record<string, unknown>;

    switch (frame.t) {
        case "ping":
            session.sendPong();
            return;
        case "call": {
            if (typeof frame.event !== "string") {
                log.debug("ws", "Ignoring call without event");
                return;
            }
            const args = Array.isArray(frame.args) ? frame.args : [];
            const id = typeof frame.id === "number" ? frame.id : undefined;
            const stepUpGrant = typeof frame.stepUpGrant === "string" && frame.stepUpGrant.length > 0 ? frame.stepUpGrant : undefined;
            void dispatchCall(session, frame.event, args, id, stepUpGrant);
            return;
        }
        case "callAgent": {
            const endpoint = frame.endpoint;
            const eventName = frame.event;
            if (typeof endpoint !== "string") {
                log.warn("agent", "Endpoint must be a string: " + endpoint);
                return;
            }
            if (typeof eventName !== "string") {
                log.warn("agent", "Event name must be a string");
                return;
            }
            const args = Array.isArray(frame.args) ? frame.args : [];
            const id = typeof frame.id === "number" ? frame.id : undefined;
            const stepUpGrant = typeof frame.stepUpGrant === "string" && frame.stepUpGrant.length > 0 ? frame.stepUpGrant : undefined;
            void dispatchCallAgent(session, endpoint, eventName, args, id, stepUpGrant);
            return;
        }
        default:
            log.debug("ws", "Unknown frame type: " + String(frame.t));
    }
}
