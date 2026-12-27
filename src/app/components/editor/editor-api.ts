/**
 * Typed wrappers over the stack file API. Requests go through the agent
 * envelope so they follow the selected endpoint: "" is the local node,
 * a peer nodeId is proxied over the peer tunnel.
 */
import { agentAck } from "../../lib/socket";
import type { BaseRes } from "../../lib/types";
import type { FileMutationRes, ListStackDirRes, ReadStackFileRes, WriteStackFileRes } from "./editor-types";

/** Socket.IO buffers while disconnected; never leave the UI spinning forever. */
const FILE_REQUEST_TIMEOUT_MS = 15000;

type RawReply = BaseRes & {
    code?: string;
    message?: string;
    msg?: string;
    msgi18n?: boolean;
    type?: string;
};

/** Map agent/peer failures ({ ok: false, msg }) onto the file API error shape. */
function classifyAgentMessage(message: string): string {
    const text = message.toLowerCase();
    if (/offline|disconnected|unknown node|time[ds]? ?out|unreachable/.test(text)) {
        return "unavailable";
    }
    if (/access|forbidden|permission|scope|not allowed|denied|not logged in|admin/.test(text)) {
        return "forbidden";
    }
    return "error";
}

function normalizeFileReply<T extends BaseRes>(res: T): T {
    if (!res || typeof res !== "object" || res.ok === true) {
        return res;
    }
    const raw = res as RawReply;
    const explicitCode = typeof raw.code === "string" && raw.code.length > 0 ? raw.code : "";
    const message = typeof raw.message === "string" ? raw.message : typeof raw.msg === "string" ? raw.msg : "";
    if (explicitCode) {
        // Local file handlers already return { ok: false, code, message }.
        if (typeof raw.message !== "string" && message) {
            return { ...res, message } as T;
        }
        return res;
    }
    return {
        ...res,
        code: classifyAgentMessage(message),
        message: message || "The request failed",
    } as T;
}

function withTimeout<T extends BaseRes>(request: Promise<T>): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve({ ok: false, code: "timeout", message: "The server did not respond" } as unknown as T);
        }, FILE_REQUEST_TIMEOUT_MS);
        request.then(
            (res) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(normalizeFileReply(res));
            },
            () => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve({ ok: false, code: "error", message: "The request failed" } as unknown as T);
            },
        );
    });
}

export function listStackDir(stackName: string, subPath: string, endpoint: string): Promise<ListStackDirRes> {
    return withTimeout(agentAck<ListStackDirRes>(endpoint, "listStackDir", stackName, subPath));
}

export function readStackFile(stackName: string, relPath: string, endpoint: string): Promise<ReadStackFileRes> {
    return withTimeout(agentAck<ReadStackFileRes>(endpoint, "readStackFile", stackName, relPath));
}

/** expectedMtimeMs null asks the backend to skip the conflict check (overwrite). */
export function writeStackFile(
    stackName: string,
    relPath: string,
    content: string,
    expectedMtimeMs: number | null,
    endpoint: string,
): Promise<WriteStackFileRes> {
    return withTimeout(agentAck<WriteStackFileRes>(endpoint, "writeStackFile", stackName, relPath, content, expectedMtimeMs));
}

export function createStackFile(stackName: string, relPath: string, endpoint: string): Promise<FileMutationRes> {
    return withTimeout(agentAck<FileMutationRes>(endpoint, "createStackFile", stackName, relPath));
}

export function renameStackFile(stackName: string, fromRel: string, toRel: string, endpoint: string): Promise<FileMutationRes> {
    return withTimeout(agentAck<FileMutationRes>(endpoint, "renameStackFile", stackName, fromRel, toRel));
}

export function deleteStackFile(stackName: string, relPath: string, endpoint: string): Promise<FileMutationRes> {
    return withTimeout(agentAck<FileMutationRes>(endpoint, "deleteStackFile", stackName, relPath));
}
