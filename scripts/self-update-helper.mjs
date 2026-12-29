#!/usr/bin/env node
/**
 * Detached helper that recreates the Impila container with a newly pulled image.
 * Runs inside a short-lived container launched by the Impila app with the Docker
 * socket mounted, so it survives the stop/removal of the application container.
 * Speaks the Docker Engine API over the Unix socket directly (no CLI needed).
 */
import http from "node:http";
import { rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_SOCKET_PATH = "/var/run/docker.sock";
const RESULT_FILE = "self-update-result.json";
const RESULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Parse `--key value` and `--flag` arguments. */
export function parseArgs(argv) {
    const args = {};
    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (!arg.startsWith("--")) {
            continue;
        }
        const key = arg.slice(2);
        const next = argv[index + 1];
        if (next === undefined || next.startsWith("--")) {
            args[key] = true;
            continue;
        }
        args[key] = next;
        index++;
    }
    return args;
}

/** Minimal JSON client for the Docker Engine API over a Unix socket. */
export function createDockerClient(socketPath = DEFAULT_SOCKET_PATH) {
    return function request(method, apiPath, body, timeoutMs = 120_000) {
        return new Promise((resolve, reject) => {
            const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
            const req = http.request(
                {
                    socketPath,
                    path: apiPath,
                    method,
                    timeout: timeoutMs,
                    headers: payload
                        ? { "Content-Type": "application/json", "Content-Length": payload.length }
                        : {},
                },
                (res) => {
                    const chunks = [];
                    res.on("data", (chunk) => chunks.push(chunk));
                    res.on("end", () => {
                        const text = Buffer.concat(chunks).toString("utf8");
                        let json;
                        try {
                            json = text.length > 0 ? JSON.parse(text) : undefined;
                        } catch {
                            json = undefined;
                        }
                        resolve({ status: res.statusCode ?? 0, body: json, text });
                    });
                },
            );
            req.on("timeout", () => req.destroy(new Error("Docker API request timed out")));
            req.on("error", reject);
            if (payload) {
                req.write(payload);
            }
            req.end();
        });
    };
}

function toEndpointConfig(endpoint) {
    if (!endpoint || typeof endpoint !== "object") {
        return {};
    }
    const config = {};
    if (Array.isArray(endpoint.Aliases) && endpoint.Aliases.length > 0) {
        config.Aliases = endpoint.Aliases;
    }
    if (Array.isArray(endpoint.Links) && endpoint.Links.length > 0) {
        config.Links = endpoint.Links;
    }
    if (endpoint.DriverOpts && typeof endpoint.DriverOpts === "object" && Object.keys(endpoint.DriverOpts).length > 0) {
        config.DriverOpts = endpoint.DriverOpts;
    }
    if (endpoint.IPAMConfig && typeof endpoint.IPAMConfig === "object") {
        const ipam = {};
        for (const key of ["IPv4Address", "IPv6Address", "LinkLocalIPs"]) {
            const value = endpoint.IPAMConfig[key];
            if (value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0)) {
                ipam[key] = value;
            }
        }
        if (Object.keys(ipam).length > 0) {
            config.IPAMConfig = ipam;
        }
    }
    return config;
}

function buildNetworkingConfig(inspect, hostConfig) {
    const mode = typeof hostConfig.NetworkMode === "string" ? hostConfig.NetworkMode : "";
    if (mode === "host" || mode === "none" || mode.startsWith("container:")) {
        return undefined;
    }
    const networks = inspect.NetworkSettings?.Networks;
    if (!networks || typeof networks !== "object") {
        return undefined;
    }
    const endpoints = {};
    for (const [name, endpoint] of Object.entries(networks)) {
        if (name === "host" || name === "none") {
            continue;
        }
        // The default bridge rejects aliases; it is attached through NetworkMode.
        if (mode === "bridge" && name === "bridge") {
            continue;
        }
        endpoints[name] = toEndpointConfig(endpoint);
    }
    if (Object.keys(endpoints).length === 0) {
        return undefined;
    }
    return { EndpointsConfig: endpoints };
}

/**
 * Build the `POST /containers/create` body that clones an inspected container
 * configuration, replacing the image and dropping the identity of the old
 * container (hostname, MAC address, compose image label).
 */
export function buildCreateBody(inspect, options) {
    const config = { ...inspect.Config };
    const hostConfig = { ...inspect.HostConfig };
    const containerId = typeof inspect.Id === "string" ? inspect.Id : "";

    if (typeof config.Hostname === "string" && config.Hostname.length > 0 && containerId.startsWith(config.Hostname)) {
        // Docker defaults the hostname to the container ID; let the new container get its own.
        config.Hostname = "";
    }
    if (Array.isArray(config.Env)) {
        config.Env = config.Env.filter((entry) => {
            if (typeof entry !== "string" || !entry.startsWith("HOSTNAME=")) {
                return true;
            }
            const value = entry.slice("HOSTNAME=".length);
            return !(value.length > 0 && containerId.startsWith(value));
        });
    }
    delete config.MacAddress;

    config.Image = options.imageRef;
    if (config.Labels && typeof config.Labels === "object" && "com.docker.compose.image" in config.Labels) {
        config.Labels = { ...config.Labels, "com.docker.compose.image": options.imageId };
    }

    const body = { ...config, HostConfig: hostConfig };
    const networking = buildNetworkingConfig(inspect, hostConfig);
    if (networking) {
        body.NetworkingConfig = networking;
    }
    return body;
}

function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}

async function writeResult(dataDir, result) {
    if (!dataDir) {
        return;
    }
    const target = path.join(dataDir, RESULT_FILE);
    const temp = path.join(dataDir, RESULT_FILE + "." + process.pid + ".tmp");
    try {
        await writeFile(temp, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
        await rename(temp, target);
    } catch (error) {
        console.error("Failed to write self-update result: " + errorMessage(error));
    }
}

async function requestOk(label, promise, accepted = [200, 201, 204, 304]) {
    const res = await promise;
    if (!accepted.includes(res.status)) {
        const detail = (res.body && (res.body.message || res.text)) || res.text || "";
        throw new Error(label + " failed (HTTP " + res.status + ")" + (detail ? ": " + detail : ""));
    }
    return res;
}

async function waitForRunning(request, containerId, timeoutMs, sleep) {
    const deadline = Date.now() + timeoutMs;
    const stabilityDelayMs = 1500;
    let sawRunning = false;
    for (;;) {
        const res = await request("GET", "/containers/" + encodeURIComponent(containerId) + "/json");
        const status = res.body?.State?.Status;
        if (status === "running") {
            if (sawRunning) {
                return true;
            }
            sawRunning = true;
            if (Date.now() + stabilityDelayMs > deadline) {
                return true;
            }
            // Verify the new container stays up instead of counting a crash loop as success.
            await sleep(stabilityDelayMs);
            continue;
        }
        if (sawRunning || status === "exited" || status === "dead" || status === "removing") {
            return false;
        }
        if (Date.now() >= deadline) {
            return false;
        }
        await sleep(500);
    }
}

/**
 * Replace the given container with a new one created from its configuration and
 * the target image. Rolls back to the original container if creation or start
 * fails. Writes the outcome to `<dataDir>/self-update-result.json`.
 */
export async function performSelfUpdate(options, deps = {}) {
    const request = deps.request ?? createDockerClient(deps.socketPath ?? DEFAULT_SOCKET_PATH);
    const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const now = deps.now ?? (() => new Date());
    const delayMs = Math.max(0, Number(options.delayMs ?? 0));
    if (delayMs > 0) {
        await sleep(delayMs);
    }

    const containerId = options.containerId;
    const imageRef = options.imageRef;
    const imageId = options.imageId ?? null;
    const dataDir = options.dataDir;
    const baseResult = {
        at: now().toISOString(),
        fromImageId: null,
        toImageId: imageId,
        fromVersion: options.fromVersion ?? null,
        toVersion: options.toVersion ?? null,
    };

    let inspect;
    try {
        const res = await request("GET", "/containers/" + encodeURIComponent(containerId) + "/json");
        if (res.status !== 200 || !res.body) {
            throw new Error("Unable to inspect the Impila container (HTTP " + res.status + ")");
        }
        inspect = res.body;
        baseResult.fromImageId = inspect.Image ?? null;
    } catch (error) {
        const message = errorMessage(error);
        const result = { ...baseResult, status: "failed", message };
        await writeResult(dataDir, result);
        return result;
    }

    const originalName = String(inspect.Name ?? "").replace(/^\//, "");
    if (originalName.length === 0) {
        const message = "Unable to determine the Impila container name";
        const result = { ...baseResult, status: "failed", message };
        await writeResult(dataDir, result);
        return result;
    }

    const wasRunning = inspect.State?.Running !== false;
    const backupName = originalName + "-self-update-backup-" + now().getTime();
    let renamed = false;
    let newContainerId = null;

    try {
        await requestOk(
            "Renaming the current container",
            request("POST", "/containers/" + encodeURIComponent(containerId) + "/rename?name=" + encodeURIComponent(backupName)),
            [204],
        );
        renamed = true;

        if (wasRunning) {
            await requestOk(
                "Stopping the current container",
                request("POST", "/containers/" + encodeURIComponent(containerId) + "/stop?t=10"),
            );
        }

        const createBody = buildCreateBody(inspect, { imageRef, imageId });
        const created = await requestOk(
            "Creating the updated container",
            request("POST", "/containers/create?name=" + encodeURIComponent(originalName), createBody),
            [201],
        );
        newContainerId = created.body?.Id;
        if (!newContainerId) {
            throw new Error("Docker did not return the new container ID");
        }

        await requestOk(
            "Starting the updated container",
            request("POST", "/containers/" + encodeURIComponent(newContainerId) + "/start"),
        );
        const running = await waitForRunning(request, newContainerId, 10_000, sleep);
        if (!running) {
            throw new Error("The updated Impila container did not stay running");
        }

        // Success: the old container is no longer needed.
        try {
            await request("DELETE", "/containers/" + encodeURIComponent(containerId) + "?force=1");
        } catch (error) {
            console.error("Failed to remove the previous container: " + errorMessage(error));
        }

        const result = {
            ...baseResult,
            status: "success",
            message: "Recreated " + originalName + " with image " + imageRef,
        };
        await writeResult(dataDir, result);
        console.log(result.message);
        return result;
    } catch (error) {
        const failure = errorMessage(error);
        let rollbackError = null;
        try {
            if (newContainerId) {
                await request("DELETE", "/containers/" + encodeURIComponent(newContainerId) + "?force=1");
            }
            if (renamed) {
                await requestOk(
                    "Restoring the previous container name",
                    request(
                        "POST",
                        "/containers/" + encodeURIComponent(containerId) + "/rename?name=" + encodeURIComponent(originalName),
                    ),
                    [204],
                );
                if (wasRunning) {
                    await requestOk(
                        "Restarting the previous container",
                        request("POST", "/containers/" + encodeURIComponent(containerId) + "/start"),
                    );
                }
            }
        } catch (rollbackFailure) {
            rollbackError = errorMessage(rollbackFailure);
        }
        const message = rollbackError
            ? failure + "; rollback failed: " + rollbackError
            : failure + "; the previous container was restored";
        const result = { ...baseResult, status: "failed", message };
        await writeResult(dataDir, result);
        console.error(message);
        return result;
    }
}

/** Remove a stale result file that no UI would read anymore. */
export async function pruneStaleResult(dataDir, nowMs = Date.now()) {
    if (!dataDir) {
        return;
    }
    try {
        const { readFile, rm } = await import("node:fs/promises");
        const target = path.join(dataDir, RESULT_FILE);
        const parsed = JSON.parse(await readFile(target, "utf8"));
        const at = Date.parse(parsed?.at ?? "");
        if (Number.isFinite(at) && nowMs - at > RESULT_RETENTION_MS) {
            await rm(target, { force: true });
        }
    } catch {
        // No result or unreadable: nothing to prune.
    }
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const containerId = args.container;
    const imageRef = args.image;
    if (typeof containerId !== "string" || typeof imageRef !== "string") {
        console.error("Usage: self-update-helper.mjs --container <id> --image <ref> --image-id <id> [--data-dir <dir>]");
        process.exitCode = 2;
        return;
    }
    const delaySeconds = Number(args["delay-seconds"] ?? 2);
    const result = await performSelfUpdate({
        containerId,
        imageRef,
        imageId: typeof args["image-id"] === "string" ? args["image-id"] : null,
        dataDir: typeof args["data-dir"] === "string" ? args["data-dir"] : undefined,
        delayMs: (Number.isFinite(delaySeconds) ? Math.max(0, delaySeconds) : 2) * 1000,
        fromVersion: typeof args["from-version"] === "string" ? args["from-version"] : null,
        toVersion: typeof args["to-version"] === "string" ? args["to-version"] : null,
    });
    process.exitCode = result.status === "success" ? 0 : 1;
}

const executedPath = process.argv[1];
if (executedPath && import.meta.url === pathToFileURL(executedPath).href) {
    main().catch((error) => {
        console.error(errorMessage(error));
        process.exitCode = 1;
    });
}
