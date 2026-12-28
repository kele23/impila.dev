import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    LIVE_PORTS_MAX_BUFFER,
    LIVE_PORTS_TIMEOUT_MS,
    MAX_LIVE_CONTAINERS,
    collectLivePortObservations,
    defaultComposeProjectName,
    parseComposeLabels,
    parseDockerPortEntry,
    parseDockerPortsText,
    parseDockerPsOutput,
    type LiveManagedStack,
    type LivePortRunner,
} from "./port-live";

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
});

function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "impila-live-"));
    tempDirs.push(dir);
    return dir;
}

function psLine(container: Record<string, unknown>): string {
    return JSON.stringify(container);
}

function composeLabels(project: string, service: string, extra = ""): string {
    return "com.docker.compose.project=" + project + ",com.docker.compose.service=" + service + (extra ? "," + extra : "");
}

function managedStack(name: string, projectName: string, directories: string[] = []): LiveManagedStack {
    return { name, projectName, directories };
}

const emptySuccessRunner: LivePortRunner = async () => ({ stdout: "", stderr: "", code: 0, signal: null });

describe("docker ps port parsing", () => {
    it("parses IPv4, IPv6, ranges and protocols and skips entries without a host binding", () => {
        expect(parseDockerPortEntry("0.0.0.0:8080->80/tcp")).toEqual({
            protocol: "tcp",
            hostIp: null,
            hostStart: 8080,
            hostEnd: 8080,
            hostPort: "8080",
        });
        expect(parseDockerPortEntry("[::]:8080->80/tcp")).toEqual({
            protocol: "tcp",
            hostIp: null,
            hostStart: 8080,
            hostEnd: 8080,
            hostPort: "8080",
        });
        expect(parseDockerPortEntry(":::8080->80/tcp")).toEqual({
            protocol: "tcp",
            hostIp: null,
            hostStart: 8080,
            hostEnd: 8080,
            hostPort: "8080",
        });
        expect(parseDockerPortEntry("127.0.0.1:9000->9000/udp")).toEqual({
            protocol: "udp",
            hostIp: "127.0.0.1",
            hostStart: 9000,
            hostEnd: 9000,
            hostPort: "9000",
        });
        expect(parseDockerPortEntry("[::1]:7000->7000/tcp")).toEqual({
            protocol: "tcp",
            hostIp: "::1",
            hostStart: 7000,
            hostEnd: 7000,
            hostPort: "7000",
        });
        expect(parseDockerPortEntry("0.0.0.0:8000-8005->80-85/tcp")).toEqual({
            protocol: "tcp",
            hostIp: null,
            hostStart: 8000,
            hostEnd: 8005,
            hostPort: "8000-8005",
        });
        expect(parseDockerPortEntry("0.0.0.0:9000->9000/sctp")).toEqual({
            protocol: "sctp",
            hostIp: null,
            hostStart: 9000,
            hostEnd: 9000,
            hostPort: "9000",
        });
        expect(parseDockerPortEntry("80/tcp")).toBeNull();
        expect(parseDockerPortEntry("0.0.0.0:8080->80")).toEqual({
            protocol: "tcp",
            hostIp: null,
            hostStart: 8080,
            hostEnd: 8080,
            hostPort: "8080",
        });
        expect(parseDockerPortEntry("0.0.0.0:8080->80/bogus")).toBeNull();
        expect(parseDockerPortEntry("0.0.0.0:notaport->80/tcp")).toBeNull();
        expect(parseDockerPortEntry("[::]:8080->80/tcp".slice(0, 6))).toBeNull();
    });

    it("collapses IPv4 and IPv6 wildcard duplicates of the same publish", () => {
        const observations = parseDockerPortsText("web", "app", "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 127.0.0.1:8080->80/tcp, 80/tcp");
        expect(observations).toEqual([
            {
                stackName: "web",
                service: "app",
                protocol: "tcp",
                hostIp: null,
                hostStart: 8080,
                hostEnd: 8080,
                hostPort: "8080",
            },
            {
                stackName: "web",
                service: "app",
                protocol: "tcp",
                hostIp: "127.0.0.1",
                hostStart: 8080,
                hostEnd: 8080,
                hostPort: "8080",
            },
        ]);
    });

    it("extracts compose project, service and working directory labels", () => {
        expect(parseComposeLabels(composeLabels("web", "app", "traefik.enable=true"))).toEqual({
            project: "web",
            service: "app",
            workingDir: null,
        });
        expect(parseComposeLabels(composeLabels("web", "app", "com.docker.compose.project.working_dir=/srv/stacks/web"))).toEqual({
            project: "web",
            service: "app",
            workingDir: "/srv/stacks/web",
        });
        expect(parseComposeLabels("com.docker.compose.service=app,com.docker.compose.project.working_dir=/srv/stacks/web")).toEqual({
            project: "",
            service: "app",
            workingDir: "/srv/stacks/web",
        });
        expect(parseComposeLabels("com.docker.compose.project=web")).toBeNull();
        expect(parseComposeLabels("com.docker.compose.service=app")).toBeNull();
        expect(parseComposeLabels("com.docker.compose.project.working_dir=/srv/stacks/web")).toBeNull();
        expect(parseComposeLabels("")).toBeNull();
        expect(parseComposeLabels(null)).toBeNull();
    });

    it("derives the default compose project name from the stack directory", () => {
        expect(defaultComposeProjectName("/srv/stacks/web")).toBe("web");
        expect(defaultComposeProjectName("/srv/stacks/My.Web.App")).toBe("mywebapp");
        expect(defaultComposeProjectName("/srv/stacks/-Web.App/")).toBe("webapp");
        expect(defaultComposeProjectName("/srv/stacks/_My Stack!")).toBe("mystack");
        expect(defaultComposeProjectName("")).toBe("");
    });

    it("parses docker ps JSON output, filters by managed stack project or directory and bounds containers", () => {
        const output = [
            psLine({
                Labels: composeLabels("web", "app"),
                Ports: "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 127.0.0.1:9000->9000/udp, 80/tcp",
                State: "running",
            }),
            psLine({
                Labels: composeLabels("web", "worker"),
                Ports: "0.0.0.0:8000-8005->80-85/tcp, [::1]:7000->7000/tcp",
            }),
            psLine({ Labels: composeLabels("other", "api"), Ports: "0.0.0.0:9999->99/tcp" }),
            psLine({ Labels: "foo=bar", Ports: "0.0.0.0:1234->1/tcp" }),
            psLine({ Labels: composeLabels("web", "stopped"), Ports: "0.0.0.0:5555->55/tcp", State: "exited" }),
            "not json",
            psLine({
                Labels: composeLabels("web", "bad"),
                Ports: "bad, 0.0.0.0:notaport->1/tcp, [::]:7777->77/tcp",
            }),
        ].join("\n");

        const managed = parseDockerPsOutput(output, { stacks: [managedStack("web", "web")] });
        expect(managed.map((entry) => [entry.stackName, entry.service, entry.hostPort, entry.protocol, entry.hostIp])).toEqual([
            ["web", "app", "8080", "tcp", null],
            ["web", "app", "9000", "udp", "127.0.0.1"],
            ["web", "worker", "8000-8005", "tcp", null],
            ["web", "worker", "7000", "tcp", "::1"],
            ["web", "bad", "7777", "tcp", null],
        ]);

        const all = parseDockerPsOutput(output);
        expect(all.some((entry) => entry.stackName === "other")).toBe(true);

        const limited = parseDockerPsOutput(output, { stacks: [managedStack("web", "web")], maxContainers: 1 });
        expect(limited.map((entry) => entry.service)).toEqual(["app", "app"]);

        expect(parseDockerPsOutput(output, { maxContainers: MAX_LIVE_CONTAINERS }).length).toBeGreaterThan(0);
        expect(parseDockerPsOutput("")).toEqual([]);
        expect(parseDockerPsOutput("not json")).toEqual([]);
    });

    it("maps containers by explicit compose project name, never by directory-derived stack name alone", () => {
        const output = [
            psLine({ Labels: composeLabels("customproj", "app"), Ports: "0.0.0.0:8080->80/tcp" }),
            psLine({ Labels: composeLabels("web", "app"), Ports: "0.0.0.0:9090->90/tcp" }),
        ].join("\n");
        const observations = parseDockerPsOutput(output, {
            stacks: [managedStack("web", "customproj", ["/srv/stacks/web"])],
        });
        expect(observations.map((entry) => [entry.stackName, entry.hostPort])).toEqual([["web", "8080"]]);
    });

    it("maps containers by normalized and realpath working directories", () => {
        const root = makeTempDir();
        const realDir = path.join(root, "real-web");
        const linkDir = path.join(root, "web-link");
        fs.mkdirSync(realDir, { recursive: true });
        fs.symlinkSync(realDir, linkDir);
        const output = [
            psLine({
                Labels: composeLabels("other", "app", "com.docker.compose.project.working_dir=" + linkDir + "/"),
                Ports: "0.0.0.0:8080->80/tcp",
            }),
            psLine({
                Labels: "com.docker.compose.service=app,com.docker.compose.project.working_dir=" + realDir,
                Ports: "0.0.0.0:9090->90/tcp",
            }),
        ].join("\n");
        const observations = parseDockerPsOutput(output, {
            stacks: [managedStack("web", "customproj", [linkDir])],
        });
        expect(observations.map((entry) => [entry.stackName, entry.service, entry.hostPort])).toEqual([
            ["web", "app", "8080"],
            ["web", "app", "9090"],
        ]);
    });

    it("maps multiple managed stacks correctly and ignores unmatched containers", () => {
        const output = [
            psLine({ Labels: composeLabels("proj-api", "app"), Ports: "0.0.0.0:8081->81/tcp" }),
            psLine({ Labels: composeLabels("proj-web", "app"), Ports: "0.0.0.0:8082->82/tcp" }),
            psLine({ Labels: composeLabels("unmanaged", "app"), Ports: "0.0.0.0:8083->83/tcp" }),
            psLine({ Labels: "com.docker.compose.service=app", Ports: "0.0.0.0:8084->84/tcp" }),
        ].join("\n");
        const observations = parseDockerPsOutput(output, {
            stacks: [managedStack("web", "proj-web", ["/srv/stacks/web"]), managedStack("api", "proj-api", ["/srv/stacks/api"])],
        });
        expect(observations.map((entry) => [entry.stackName, entry.hostPort])).toEqual([
            ["api", "8081"],
            ["web", "8082"],
        ]);
    });
});

describe("collectLivePortObservations", () => {
    it("runs one bounded docker ps call and returns managed observations", async () => {
        const runner = vi.fn<LivePortRunner>(async () => ({
            stdout: [
                psLine({ Labels: composeLabels("customproj", "app"), Ports: "0.0.0.0:8080->80/tcp" }),
                psLine({ Labels: composeLabels("other", "api"), Ports: "0.0.0.0:9090->90/tcp" }),
            ].join("\n"),
            stderr: "",
            code: 0,
            signal: null,
        }));
        const result = await collectLivePortObservations({
            runner,
            stacks: [managedStack("web", "customproj", ["/srv/stacks/web"])],
        });
        expect(result).toEqual({
            failed: false,
            bindings: [
                {
                    stackName: "web",
                    service: "app",
                    protocol: "tcp",
                    hostIp: null,
                    hostStart: 8080,
                    hostEnd: 8080,
                    hostPort: "8080",
                },
            ],
        });
        expect(runner).toHaveBeenCalledTimes(1);
        expect(runner).toHaveBeenCalledWith("docker", ["ps", "--format", "{{json .}}"], {
            timeoutMs: LIVE_PORTS_TIMEOUT_MS,
            maxBuffer: LIVE_PORTS_MAX_BUFFER,
        });
        expect(LIVE_PORTS_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
        expect(LIVE_PORTS_TIMEOUT_MS).toBeGreaterThan(0);
    });

    it("honors a timeout override and container limit", async () => {
        const runner = vi.fn<LivePortRunner>(async () => ({
            stdout: [
                psLine({ Labels: composeLabels("web", "one"), Ports: "0.0.0.0:8081->81/tcp" }),
                psLine({ Labels: composeLabels("web", "two"), Ports: "0.0.0.0:8082->82/tcp" }),
            ].join("\n"),
            stderr: "",
            code: 0,
            signal: null,
        }));
        const result = await collectLivePortObservations({
            runner,
            timeoutMs: 1_000,
            maxContainers: 1,
            stacks: [managedStack("web", "web")],
        });
        expect(result.failed).toBe(false);
        expect(result.bindings.map((entry) => entry.service)).toEqual(["one"]);
        expect(runner.mock.calls[0]?.[2]?.timeoutMs).toBe(1_000);
    });

    it("returns failed: false for a successful empty docker ps output", async () => {
        await expect(collectLivePortObservations({ runner: emptySuccessRunner })).resolves.toEqual({
            bindings: [],
            failed: false,
        });
    });

    it("reports failed: true when Docker is unavailable, fails, times out or errors", async () => {
        const failureCases: LivePortRunner[] = [
            async () => ({ stdout: "", stderr: "Cannot connect", code: 1, signal: null }),
            async () => ({ stdout: "", stderr: "", code: null, signal: null, error: new Error("spawn docker ENOENT") }),
            async () => ({ stdout: "", stderr: "", code: null, signal: "SIGKILL", timedOut: true }),
            async () => {
                throw new Error("unexpected runner failure");
            },
        ];
        for (const runner of failureCases) {
            await expect(collectLivePortObservations({ runner })).resolves.toEqual({ bindings: [], failed: true });
        }
    });
});
