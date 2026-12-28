import { emitTopAck } from "./socket";
import type { MoveStackInput, MoveStackRes, PeerStatus, SelectOption } from "./types";
import type { IngressConflict } from "../../../common/ports";

/** Guard for local-only requests; real cross-node moves use the long budget below. */
export const MOVE_STACK_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * Cross-node moves stream the stack directory and volumes while the server may spend 30 minutes
 * on the remote restore alone; allow two hours. A timeout only reports the failure locally.
 */
export const MOVE_STACK_DATA_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/** Peer capability advertising volume-preserving migration v2 (mirrors server/services/peers.ts). */
export const MOVE_V2_CAPABILITY = "move-v2";

/** Agent event emitted by the source node while a v2 move runs. */
export const MOVE_PROGRESS_EVENT = "moveProgress";

export interface MoveTargetNode {
    endpoint: string;
    name: string;
    isLocal?: boolean;
    status?: PeerStatus;
    capabilities?: string[];
}

/** Live progress of a v2 move, pushed by the node that owns the source stack. */
export interface MoveProgress {
    stackName: string;
    phase: string;
    message?: string;
}

/** Agent event payload; the backend session stamps the emitting endpoint. */
export interface MoveProgressPayload {
    ok?: boolean;
    progress?: MoveProgress;
    endpoint?: string;
}

/** True when a peer node advertises the move-v2 capability. */
export function peerSupportsMoveV2(node: { capabilities?: string[] } | null | undefined): boolean {
    return Array.isArray(node?.capabilities) && node.capabilities.includes(MOVE_V2_CAPABILITY);
}

/** True when a moveProgress push belongs to the given stack on the endpoint that emitted it. */
export function isMoveProgressForStack(payload: MoveProgressPayload | null | undefined, stackName: string, endpoint = ""): boolean {
    if (!payload || payload.ok === false || !payload.progress) {
        return false;
    }
    if (payload.progress.stackName !== stackName) {
        return false;
    }
    // The session stamps the emitting endpoint explicitly ("" for local-source v2 moves).
    return payload.endpoint === endpoint;
}

/** Display text for one progress event; the translated phase or raw fallback, unless a message is given. */
export function moveProgressLabel(progress: MoveProgress | null | undefined, translateFn: (key: string) => string): string {
    if (!progress) {
        return "";
    }
    if (progress.message) {
        return progress.message;
    }
    const key = `stacks.move.progress.phases.${progress.phase}`;
    const translated = translateFn(key);
    return translated === key ? progress.phase : translated;
}

/** Stable key for a duplicate ingress hostname warning reported by the move preflight. */
export function ingressConflictKey(
    conflict: Pick<IngressConflict, "service" | "host" | "source"> & { nodeId?: string; stackName?: string },
): string {
    return [conflict.nodeId ?? "", conflict.stackName ?? "", conflict.service, conflict.host, conflict.source].join("\u0000");
}

function timeoutResult<T extends MoveStackRes>(key: string): T {
    return {
        ok: false,
        msg: key,
        msgi18n: true,
    } as T;
}

/** The socket drops pending acks on disconnect; time out locally while the server move may still run. */
export function withMoveTimeout<T extends MoveStackRes>(request: Promise<T>, timeoutMs = MOVE_STACK_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(timeoutResult<T>("stacks.move.errors.timeout"));
        }, timeoutMs);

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
                resolve(timeoutResult<T>("stacks.move.errors.generic"));
            },
        );
    });
}

export function moveStack(input: MoveStackInput): Promise<MoveStackRes> {
    const payload: Record<string, unknown> = {
        stackName: input.stackName,
        source: input.source,
        target: input.target,
        copyData: input.copyData === true,
    };
    if (input.keepSource === true) {
        payload.keepSource = true;
    }
    if (Array.isArray(input.portRemap) && input.portRemap.length > 0) {
        payload.portRemap = input.portRemap;
    }
    // Any move touching another node may stream the stack directory and volumes (legacy
    // copyData or migration v2), so give it the long budget.
    const crossNode = input.source !== "" || input.target !== "";
    const longRunning = crossNode || input.copyData === true || input.keepSource === true;
    return withMoveTimeout(
        emitTopAck<MoveStackRes>("moveStack", payload),
        longRunning ? MOVE_STACK_DATA_TIMEOUT_MS : MOVE_STACK_TIMEOUT_MS,
    );
}

/** Destination choices: every node except the source; offline nodes stay visible but disabled. */
export function moveTargetOptions(nodes: MoveTargetNode[], source: string, localLabel: string): SelectOption[] {
    return nodes
        .filter((node) => node.endpoint !== source)
        .map((node) => ({
            value: node.endpoint,
            label: node.isLocal || node.endpoint === "" ? localLabel : node.name || node.endpoint,
            disabled: node.status !== undefined && node.status !== "online",
        }));
}

/** First selectable destination, or null when every node is excluded or offline. */
export function defaultMoveTarget(options: SelectOption[]): string | null {
    const first = options.find((option) => !option.disabled);
    return first ? first.value : null;
}
