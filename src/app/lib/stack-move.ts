import { emitTopAck } from "./socket";
import type { MoveStackInput, MoveStackRes, PeerStatus, SelectOption } from "./types";

/** Moving a stack stops it, copies files, starts it on the target and deletes the source. */
export const MOVE_STACK_TIMEOUT_MS = 10 * 60 * 1000;
/** Data streaming can transfer up to 1 GiB in 1 MiB chunks, so allow more time. */
export const MOVE_STACK_DATA_TIMEOUT_MS = 30 * 60 * 1000;

export interface MoveTargetNode {
    endpoint: string;
    name: string;
    isLocal?: boolean;
    status?: PeerStatus;
}

function timeoutResult<T extends MoveStackRes>(key: string): T {
    return {
        ok: false,
        msg: key,
        msgi18n: true,
    } as T;
}

/** The socket drops pending acks on disconnect; never leave a multi-minute move spinning forever. */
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
    return withMoveTimeout(
        emitTopAck<MoveStackRes>("moveStack", {
            stackName: input.stackName,
            source: input.source,
            target: input.target,
            copyData: input.copyData === true,
        }),
        input.copyData === true ? MOVE_STACK_DATA_TIMEOUT_MS : MOVE_STACK_TIMEOUT_MS,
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
