export interface DockerApiResponse {
    status: number;
    body: any;
    text: string;
}

export type DockerApiRequest = (
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
) => Promise<DockerApiResponse>;

export function parseArgs(argv: string[]): Record<string, string | boolean>;
export function createDockerClient(socketPath?: string): DockerApiRequest;
export function buildCreateBody(
    inspect: unknown,
    options: { imageRef: string; imageId?: string | null },
): Record<string, unknown>;
export function performSelfUpdate(
    options: {
        containerId: string;
        imageRef: string;
        imageId?: string | null;
        dataDir?: string;
        delayMs?: number;
        fromVersion?: string | null;
        toVersion?: string | null;
    },
    deps?: {
        request?: DockerApiRequest;
        sleep?: (ms: number) => Promise<void>;
        now?: () => Date;
        socketPath?: string;
    },
): Promise<{
    status: "success" | "failed";
    at: string;
    fromImageId: string | null;
    toImageId: string | null;
    fromVersion: string | null;
    toVersion: string | null;
    message: string | null;
}>;
export function pruneStaleResult(dataDir: string | undefined, nowMs?: number): Promise<void>;
