import { describe, expect, it } from "vitest";
import type { CommandResult } from "./commands";
import type { GatewayCommandRunner } from "./gateway-stack";
import {
    composeServiceExists,
    detectComposeServicePorts,
    discoverRouteTargets,
    parseInspectedContainers,
    selectRouteTargets,
} from "./gateway-targets";

function result(overrides: Partial<CommandResult> = {}): CommandResult {
    return { stdout: "", stderr: "", code: 0, signal: null, ...overrides };
}

const emptyContainers: GatewayCommandRunner = async (_file, args) => (args[0] === "ps" ? result({ stdout: "\n" }) : result());
const failingContainers: GatewayCommandRunner = async () => result({ code: 1, stderr: "docker down" });

function container(overrides: Record<string, unknown> = {}) {
    return {
        Id: "abc123456789",
        Name: "/app-web-1",
        State: { Status: "running" },
        Config: { Labels: { "com.docker.compose.service": "web" }, ExposedPorts: { "3000/tcp": {} } },
        NetworkSettings: { Networks: { "app_default": { IPAddress: "10.0.0.5" } } },
        ...overrides,
    };
}

describe("detectComposeServicePorts", () => {
    it("collects container ports from short, long and expose syntax", () => {
        const compose = [
            "services:",
            "  web:",
            "    ports:",
            "      - '8080:3000'",
            "      - '127.0.0.1:9090:9091/tcp'",
            "      - target: 4000",
            "        published: '4001'",
            "      - '5000-5001:6000-6001'",
            "      - '${HOST_PORT}:7000'",
            "    expose:",
            "      - '8000'",
            "      - 3000",
            "  sidecar:",
            "    image: busybox",
            "  api:",
            "    ports:",
            "      - '8443:443/udp'",
        ].join("\n");
        expect(detectComposeServicePorts(compose)).toEqual([
            { service: "api", containerPorts: [443] },
            { service: "sidecar", containerPorts: [] },
            { service: "web", containerPorts: [3000, 4000, 6000, 6001, 7000, 8000, 9091] },
        ]);
        expect(composeServiceExists(compose, "web")).toBe(true);
        expect(composeServiceExists(compose, "missing")).toBe(false);
        expect(detectComposeServicePorts("not: [valid")).toEqual([]);
    });
});

describe("parseInspectedContainers and selectRouteTargets", () => {
    it("selects running replicas of the service and prefers a shared network", () => {
        const inspected = [
            container({
                Id: "c1",
                Name: "/web-1",
                NetworkSettings: { Networks: { znet: { IPAddress: "10.1.0.5" }, app_default: { IPAddress: "10.0.0.5" } } },
            }),
            container({ Id: "c2", Name: "/web-2", NetworkSettings: { Networks: { app_default: { IPAddress: "10.0.0.6" } } } }),
            container({ Id: "c3", Name: "/web-3", State: { Status: "exited" } }),
            container({ Id: "c4", Name: "/other-1", Config: { Labels: { "com.docker.compose.service": "other" } } }),
        ];
        const parsed = parseInspectedContainers(JSON.stringify(inspected));
        expect(parsed).toHaveLength(4);
        expect(parsed[0]).toMatchObject({ id: "c1", name: "web-1", service: "web", running: true, exposedPorts: [3000] });
        const selection = selectRouteTargets(parsed, "web", 3000);
        expect(selection.networks).toEqual(["app_default"]);
        expect(selection.targets.map((target) => target.address)).toEqual(["10.0.0.5:3000", "10.0.0.6:3000"]);
        expect(selection.targets.every((target) => target.network === "app_default")).toBe(true);
        expect(selection.targets[0]).toMatchObject({
            containerId: "c1",
            containerName: "web-1",
            health: "unknown",
            requests: null,
            fails: null,
        });
        expect(selectRouteTargets(parsed, "missing", 3000)).toEqual({ targets: [], networks: [] });
        expect(parseInspectedContainers("garbage")).toEqual([]);
    });

    it("uses per-container networks when no network is shared", () => {
        const parsed = parseInspectedContainers(
            JSON.stringify([
                container({ Id: "c1", Name: "/web-1", NetworkSettings: { Networks: { a: { IPAddress: "10.0.0.5" } } } }),
                container({ Id: "c2", Name: "/web-2", NetworkSettings: { Networks: { b: { IPAddress: "10.0.0.6" } } } }),
            ]),
        );
        const selection = selectRouteTargets(parsed, "web", 3000);
        expect(selection.networks).toEqual(["a", "b"]);
        expect(selection.targets.map((target) => target.address)).toEqual(["10.0.0.5:3000", "10.0.0.6:3000"]);
    });
});

describe("discoverRouteTargets", () => {
    it("queries containers by compose working directory and service", async () => {
        const calls: string[][] = [];
        const runner: GatewayCommandRunner = async (_file, args) => {
            calls.push(args);
            if (args[0] === "ps") {
                return result({ stdout: "c1\nc2\n" });
            }
            return result({ stdout: JSON.stringify([container({ Id: "c1" }), container({ Id: "c2", Name: "/web-2" })]) });
        };
        const selection = await discoverRouteTargets(runner, { stackPath: "/stacks/app", service: "web", targetPort: 3000 });
        expect(selection.targets).toHaveLength(2);
        expect(calls[0]).toContain("label=com.docker.compose.project.working_dir=/stacks/app");
        expect(calls[0]).toContain("label=com.docker.compose.service=web");
        expect(calls[1]).toEqual(["inspect", "c1", "c2"]);
    });

    it("returns no targets for an empty container list and throws on docker failures", async () => {
        expect(await discoverRouteTargets(emptyContainers, { stackPath: "/stacks/app", service: "web", targetPort: 3000 })).toEqual({
            targets: [],
            networks: [],
        });
        await expect(
            discoverRouteTargets(failingContainers, { stackPath: "/stacks/app", service: "web", targetPort: 3000 }),
        ).rejects.toThrow(/docker down/);
    });
});
