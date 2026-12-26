import { log } from "../log";
import { runCommand } from "./commands";

export type DockerMode = "rootless" | "rootful" | "unavailable" | "unknown";

export interface DockerModeResult {
    mode: DockerMode;
    error?: string;
}

/** Derive the daemon mode from `docker info` SecurityOptions. */
export function dockerModeFromSecurityOptions(raw: unknown): DockerMode {
    if (!Array.isArray(raw)) {
        return "unknown";
    }
    const options = raw.filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase());
    if (options.length === 0 && raw.length > 0) {
        return "unknown";
    }
    return options.some((item) => item.includes("rootless")) ? "rootless" : "rootful";
}

/**
 * Ask the Docker CLI whether the reachable daemon runs in rootless mode. Missing
 * binaries, permission errors and unreachable daemons are reported as unavailable
 * instead of throwing so the app can keep running without Docker visibility.
 */
export async function detectDockerMode(runner: typeof runCommand = runCommand): Promise<DockerModeResult> {
    try {
        const res = await runner("docker", ["info", "--format", "{{json .SecurityOptions}}"], { timeoutMs: 5000 });
        if (res.error) {
            return { mode: "unavailable", error: res.error.message };
        }
        if (res.code !== 0) {
            return { mode: "unavailable", error: res.stderr.trim() || "docker info exited with code " + res.code };
        }
        const raw = res.stdout.trim();
        if (!raw) {
            return { mode: "unknown", error: "docker info returned no security options" };
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            return { mode: "unknown", error: "docker info returned unexpected output" };
        }
        return { mode: dockerModeFromSecurityOptions(parsed) };
    } catch (error) {
        return { mode: "unavailable", error: error instanceof Error ? error.message : String(error) };
    }
}

export async function getDockerNetworkList(): Promise<string[]> {
    const res = await runCommand("docker", ["network", "ls", "--format", "{{.Name}}"]);

    if (res.error) {
        throw res.error;
    }
    if (res.code !== 0) {
        throw new Error(res.stderr.trim() || "Failed to list docker networks (exit code " + res.code + ")");
    }
    if (!res.stdout) {
        return [];
    }

    let list = res.stdout.split("\n");
    list = list.filter((item) => item !== "").sort((a, b) => a.localeCompare(b));
    return list;
}

export async function getDockerStats(): Promise<Record<string, object>> {
    const stats: Record<string, object> = {};

    try {
        const res = await runCommand("docker", ["stats", "--format", "json", "--no-stream"]);

        if (res.error || res.code !== 0 || !res.stdout) {
            return stats;
        }

        for (const line of res.stdout.split("\n")) {
            try {
                const obj = JSON.parse(line) as { Name?: string };
                if (obj.Name) {
                    stats[obj.Name] = obj;
                }
            } catch {
                // ignore non-JSON lines
            }
        }

        return stats;
    } catch (e) {
        log.error("getDockerStats", e);
        return stats;
    }
}
