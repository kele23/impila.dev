import { promises as fsAsync } from "node:fs";
import { hostname } from "node:os";
import { runCommand } from "./commands";

const HOSTNAME_MOUNT_PATTERN = /\/containers\/([0-9a-f]{12,64})\/hostname\b/;

/** Container ID candidates for this process, most specific first. */
export function ownContainerIdCandidates(hostnameValue: string, mountInfo?: string): string[] {
    const candidates: string[] = [];
    const add = (value: string | undefined) => {
        const candidate = value?.trim();
        if (candidate && !candidates.includes(candidate)) {
            candidates.push(candidate);
        }
    };

    // Docker bind-mounts /var/lib/docker/containers/<id>/hostname as /etc/hostname,
    // so this still identifies the container when the compose file sets a hostname.
    add(mountInfo?.match(HOSTNAME_MOUNT_PATTERN)?.[1]);
    add(hostnameValue);
    return candidates;
}

async function readMountInfo(): Promise<string | undefined> {
    try {
        return await fsAsync.readFile("/proc/self/mountinfo", "utf-8");
    } catch {
        return undefined;
    }
}

/**
 * Resolve the Compose project that runs this Impila instance. Returns undefined
 * when Impila does not run in a Docker container (for example during development).
 */
export async function detectOwnComposeProject(
    runner: typeof runCommand = runCommand,
    containerIds?: string[],
): Promise<string | undefined> {
    const ids = containerIds ?? ownContainerIdCandidates(hostname(), await readMountInfo());
    for (const id of ids) {
        try {
            const res = await runner("docker", ["inspect", "--format", '{{index .Config.Labels "com.docker.compose.project"}}', id], {
                timeoutMs: 5000,
            });
            if (res.error || res.code !== 0) {
                continue;
            }
            const project = res.stdout.trim();
            if (project) {
                return project;
            }
        } catch {
            // Try the next candidate
        }
    }
    return undefined;
}
