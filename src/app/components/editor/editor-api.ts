/**
 * Typed wrappers over the top-level stack file API. All events are local
 * endpoint only (the backend file handlers are not agent-proxied).
 */
import { emitTopAck } from "../../lib/socket";
import type { BaseRes } from "../../lib/types";
import type {
    FileMutationRes,
    ListStackDirRes,
    ReadStackFileRes,
    WriteStackFileRes,
} from "./editor-types";

/** Socket.IO buffers while disconnected; never leave the UI spinning forever. */
const FILE_REQUEST_TIMEOUT_MS = 15000;

function withTimeout<T extends BaseRes>(request: Promise<T>): Promise<T> {
    return new Promise<T>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            resolve({ ok: false,
                code: "timeout",
                message: "The server did not respond" } as unknown as T);
        }, FILE_REQUEST_TIMEOUT_MS);
        request.then((res) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(res);
        });
    });
}

export function listStackDir(stackName: string, subPath: string): Promise<ListStackDirRes> {
    return withTimeout(emitTopAck<ListStackDirRes>("listStackDir", stackName, subPath));
}

export function readStackFile(stackName: string, relPath: string): Promise<ReadStackFileRes> {
    return withTimeout(emitTopAck<ReadStackFileRes>("readStackFile", stackName, relPath));
}

/** expectedMtimeMs null asks the backend to skip the conflict check (overwrite). */
export function writeStackFile(stackName: string, relPath: string, content: string, expectedMtimeMs: number | null): Promise<WriteStackFileRes> {
    return withTimeout(emitTopAck<WriteStackFileRes>("writeStackFile", stackName, relPath, content, expectedMtimeMs));
}

export function createStackFile(stackName: string, relPath: string): Promise<FileMutationRes> {
    return withTimeout(emitTopAck<FileMutationRes>("createStackFile", stackName, relPath));
}

export function renameStackFile(stackName: string, fromRel: string, toRel: string): Promise<FileMutationRes> {
    return withTimeout(emitTopAck<FileMutationRes>("renameStackFile", stackName, fromRel, toRel));
}

export function deleteStackFile(stackName: string, relPath: string): Promise<FileMutationRes> {
    return withTimeout(emitTopAck<FileMutationRes>("deleteStackFile", stackName, relPath));
}
