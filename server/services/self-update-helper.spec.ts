import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildCreateBody, parseArgs, performSelfUpdate } from "../../scripts/self-update-helper.mjs";
import type { DockerApiRequest, DockerApiResponse } from "../../scripts/self-update-helper.mjs";

const OLD_ID = "a".repeat(64);
const NEW_ID = "b".repeat(64);
const T0 = new Date("2026-01-01T00:00:00.000Z");

function containerInspect(): Record<string, unknown> {
    return {
        Id: OLD_ID,
        Name: "/impila",
        Image: "sha256:oldimage",
        State: { Running: true, Status: "running" },
        Config: {
            Hostname: OLD_ID.slice(0, 12),
            Image: "ghcr.io/kele23/impila.dev:latest",
            Env: ["PATH=/usr/bin", "HOSTNAME=" + OLD_ID.slice(0, 12), "IMPILA_DATA_DIR=/app/data"],
            Labels: {
                "com.docker.compose.project": "dockge",
                "com.docker.compose.service": "impila",
                "com.docker.compose.image": "sha256:oldimage",
            },
            MacAddress: "02:42:ac:11:00:02",
        },
        HostConfig: {
            NetworkMode: "dockge_default",
            RestartPolicy: { Name: "unless-stopped" },
            Binds: ["/home/user/dockge/data:/app/data", "/var/run/docker.sock:/var/run/docker.sock"],
            AutoRemove: false,
        },
        NetworkSettings: {
            Networks: {
                dockge_default: {
                    Aliases: ["impila"],
                    IPAMConfig: { IPv4Address: "172.18.0.2" },
                    DriverOpts: {},
                    MacAddress: "02:42:ac:12:00:02",
                },
            },
        },
    };
}

function response(status: number, body?: unknown): DockerApiResponse {
    return { status, body, text: body === undefined ? "" : JSON.stringify(body) };
}

describe("self-update helper", () => {
    it("parses value and flag arguments", () => {
        expect(parseArgs(["--container", "abc", "--flag", "--image", "ghcr.io/x/y:latest"])).toEqual({
            container: "abc",
            flag: true,
            image: "ghcr.io/x/y:latest",
        });
    });

    it("clones the container configuration, swapping image and identity", () => {
        const inspect = containerInspect();
        const body = buildCreateBody(inspect, { imageRef: "ghcr.io/kele23/impila.dev:latest", imageId: NEW_ID });
        expect(body.Image).toBe("ghcr.io/kele23/impila.dev:latest");
        expect(body.Hostname).toBe("");
        expect(body.Env).toEqual(["PATH=/usr/bin", "IMPILA_DATA_DIR=/app/data"]);
        expect(body.MacAddress).toBeUndefined();
        expect((body.Labels as Record<string, string>)["com.docker.compose.project"]).toBe("dockge");
        expect((body.Labels as Record<string, string>)["com.docker.compose.image"]).toBe(NEW_ID);
        expect((body.HostConfig as Record<string, unknown>).NetworkMode).toBe("dockge_default");
        expect((body.HostConfig as Record<string, unknown>).Binds).toEqual(
            inspect.HostConfig && (inspect.HostConfig as Record<string, unknown>).Binds,
        );
        const networking = body.NetworkingConfig as {
            EndpointsConfig: Record<string, { Aliases?: string[]; IPAMConfig?: { IPv4Address?: string } }>;
        };
        expect(networking.EndpointsConfig.dockge_default.Aliases).toEqual(["impila"]);
        expect(networking.EndpointsConfig.dockge_default.IPAMConfig?.IPv4Address).toBe("172.18.0.2");
    });

    it("preserves a custom hostname and skips the default bridge in networking", () => {
        const inspect = containerInspect();
        const config = inspect.Config as Record<string, unknown>;
        const hostConfig = inspect.HostConfig as Record<string, unknown>;
        config.Hostname = "my-impila";
        hostConfig.NetworkMode = "bridge";
        (inspect.NetworkSettings as Record<string, unknown>).Networks = {
            bridge: { Aliases: null, IPAMConfig: null, DriverOpts: null },
            custom: { Aliases: ["impila"], IPAMConfig: null, DriverOpts: null },
        };
        const body = buildCreateBody(inspect, { imageRef: "ghcr.io/kele23/impila.dev:latest", imageId: NEW_ID });
        expect(body.Hostname).toBe("my-impila");
        const networking = body.NetworkingConfig as { EndpointsConfig: Record<string, unknown> };
        expect(Object.keys(networking.EndpointsConfig)).toEqual(["custom"]);
    });

    it("omits networking for host/none network mode", () => {
        const inspect = containerInspect();
        (inspect.HostConfig as Record<string, unknown>).NetworkMode = "host";
        const body = buildCreateBody(inspect, { imageRef: "ref", imageId: NEW_ID });
        expect(body.NetworkingConfig).toBeUndefined();
    });

    it("recreates the container in order and removes the previous one", async () => {
        const calls: Array<{ method: string; path: string; body?: unknown }> = [];
        const request: DockerApiRequest = vi.fn(async (method: string, apiPath: string, body?: unknown) => {
            calls.push({ method, path: apiPath, body });
            if (method === "GET" && apiPath === "/containers/" + OLD_ID + "/json") {
                return response(200, containerInspect());
            }
            if (method === "POST" && apiPath.startsWith("/containers/" + OLD_ID + "/rename")) {
                return response(204);
            }
            if (method === "POST" && apiPath.startsWith("/containers/" + OLD_ID + "/stop")) {
                return response(204);
            }
            if (method === "POST" && apiPath.startsWith("/containers/create")) {
                return response(201, { Id: NEW_ID });
            }
            if (method === "POST" && apiPath === "/containers/" + NEW_ID + "/start") {
                return response(204);
            }
            if (method === "GET" && apiPath === "/containers/" + NEW_ID + "/json") {
                return response(200, { State: { Status: "running" } });
            }
            if (method === "DELETE" && apiPath.startsWith("/containers/" + OLD_ID)) {
                return response(204);
            }
            return response(404, { message: "unexpected " + method + " " + apiPath });
        });
        const sleep = vi.fn(async () => {});
        const result = await performSelfUpdate(
            {
                containerId: OLD_ID,
                imageRef: "ghcr.io/kele23/impila.dev:latest",
                imageId: NEW_ID,
                delayMs: 1500,
                fromVersion: "1.5.0",
                toVersion: "1.6.0",
            },
            { request, sleep, now: () => T0 },
        );
        expect(result.status).toBe("success");
        expect(result.fromImageId).toBe("sha256:oldimage");
        expect(result.toImageId).toBe(NEW_ID);
        expect(result.fromVersion).toBe("1.5.0");
        expect(result.toVersion).toBe("1.6.0");
        expect(sleep).toHaveBeenCalledWith(1500);
        expect(calls.map((call) => call.method + " " + call.path.split("?")[0].replace(NEW_ID, "<new>").replace(OLD_ID, "<old>"))).toEqual([
            "GET /containers/<old>/json",
            "POST /containers/<old>/rename",
            "POST /containers/<old>/stop",
            "POST /containers/create",
            "POST /containers/<new>/start",
            "GET /containers/<new>/json",
            "GET /containers/<new>/json",
            "DELETE /containers/<old>",
        ]);
        const renameCall = calls.find((call) => call.path.includes("/rename"));
        expect(renameCall?.path).toContain("name=impila-self-update-backup-");
        const createCall = calls.find((call) => call.path.startsWith("/containers/create"));
        expect(createCall?.path).toContain("name=impila");
        const createBody = (createCall as { body?: Record<string, unknown> } | undefined)?.body ?? {};
        expect(createBody.Image).toBe("ghcr.io/kele23/impila.dev:latest");
        expect(createBody.Id).toBeUndefined();
    });

    it("rolls back to the previous container when the new container fails to start", async () => {
        const calls: Array<{ method: string; path: string }> = [];
        const request: DockerApiRequest = vi.fn(async (method: string, apiPath: string) => {
            calls.push({ method, path: apiPath });
            if (method === "GET" && apiPath === "/containers/" + OLD_ID + "/json") {
                return response(200, containerInspect());
            }
            if (method === "POST" && apiPath.startsWith("/containers/" + OLD_ID + "/rename")) {
                return response(204);
            }
            if (method === "POST" && apiPath.startsWith("/containers/" + OLD_ID + "/stop")) {
                return response(204);
            }
            if (method === "POST" && apiPath.startsWith("/containers/create")) {
                return response(201, { Id: NEW_ID });
            }
            if (method === "POST" && apiPath === "/containers/" + NEW_ID + "/start") {
                return response(500, { message: "boom" });
            }
            if (method === "DELETE" && apiPath.startsWith("/containers/" + NEW_ID)) {
                return response(204);
            }
            if (method === "POST" && apiPath.startsWith("/containers/" + OLD_ID + "/start")) {
                return response(204);
            }
            return response(204);
        });
        const dataDir = await mkdtemp(path.join(tmpdir(), "impila-helper-"));
        const result = await performSelfUpdate(
            {
                containerId: OLD_ID,
                imageRef: "ghcr.io/kele23/impila.dev:latest",
                imageId: NEW_ID,
                dataDir,
            },
            { request, sleep: async () => {}, now: () => T0 },
        );
        expect(result.status).toBe("failed");
        expect(result.message).toContain("Starting the updated container failed");
        expect(result.message).toContain("previous container was restored");
        expect(calls.some((call) => call.method === "DELETE" && call.path.startsWith("/containers/" + NEW_ID))).toBe(true);
        expect(calls.some((call) => call.path.includes("/containers/" + OLD_ID + "/rename?name=impila"))).toBe(true);
        expect(calls.some((call) => call.method === "POST" && call.path === "/containers/" + OLD_ID + "/start")).toBe(true);
        const saved = JSON.parse(await readFile(path.join(dataDir, "self-update-result.json"), "utf8"));
        expect(saved.status).toBe("failed");
        expect(saved.fromImageId).toBe("sha256:oldimage");
    });

    it("records an inspect failure instead of throwing", async () => {
        const dataDir = await mkdtemp(path.join(tmpdir(), "impila-helper-"));
        const request: DockerApiRequest = vi.fn(async () => response(404, { message: "no such container" }));
        const result = await performSelfUpdate(
            { containerId: OLD_ID, imageRef: "ref", imageId: NEW_ID, dataDir },
            { request, sleep: async () => {}, now: () => T0 },
        );
        expect(result.status).toBe("failed");
        expect(result.message).toContain("Unable to inspect the Impila container");
        const saved = JSON.parse(await readFile(path.join(dataDir, "self-update-result.json"), "utf8"));
        expect(saved.status).toBe("failed");
    });

    it("rolls back when the new container exits after starting", async () => {
        const calls: Array<{ method: string; path: string }> = [];
        const request: DockerApiRequest = vi.fn(async (method: string, apiPath: string) => {
            calls.push({ method, path: apiPath });
            if (method === "GET" && apiPath === "/containers/" + OLD_ID + "/json") {
                return response(200, containerInspect());
            }
            if (method === "POST" && apiPath.startsWith("/containers/" + OLD_ID + "/rename")) {
                return response(204);
            }
            if (method === "POST" && apiPath.startsWith("/containers/" + OLD_ID + "/stop")) {
                return response(204);
            }
            if (method === "POST" && apiPath.startsWith("/containers/create")) {
                return response(201, { Id: NEW_ID });
            }
            if (method === "POST" && apiPath === "/containers/" + NEW_ID + "/start") {
                return response(204);
            }
            if (method === "GET" && apiPath === "/containers/" + NEW_ID + "/json") {
                return response(200, { State: { Status: "exited" } });
            }
            return response(204);
        });
        const result = await performSelfUpdate(
            { containerId: OLD_ID, imageRef: "ref", imageId: NEW_ID },
            { request, sleep: async () => {}, now: () => T0 },
        );
        expect(result.status).toBe("failed");
        expect(result.message).toContain("did not stay running");
        expect(calls.some((call) => call.method === "DELETE" && call.path.includes(NEW_ID))).toBe(true);
        expect(calls.some((call) => call.method === "POST" && call.path === "/containers/" + OLD_ID + "/start")).toBe(true);
    });
});
