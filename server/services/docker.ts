import { log } from "../log";
import { runCommand } from "./commands";

export async function getDockerNetworkList(): Promise<string[]> {
    const res = await runCommand("docker", [ "network", "ls", "--format", "{{.Name}}" ]);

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
        const res = await runCommand("docker", [ "stats", "--format", "json", "--no-stream" ]);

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
