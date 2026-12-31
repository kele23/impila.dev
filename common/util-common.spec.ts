import { describe, expect, it } from "vitest";
import {
    getCombinedTerminalName,
    getComposeTerminalName,
    getContainerExecTerminalName,
    getContainerTerminalName,
    parseDockerPort,
} from "./util-common";

describe("terminal name helpers", () => {
    it("scopes terminal names by endpoint and stack or container", () => {
        expect(getComposeTerminalName("", "web")).toBe("compose--web");
        expect(getComposeTerminalName("peer-a", "web")).toBe("compose-peer-a-web");
        expect(getCombinedTerminalName("peer-a", "web")).toBe("combined-peer-a-web");
        expect(getContainerTerminalName("", "web-1")).toBe("container--web-1");
        expect(getContainerExecTerminalName("peer-a", "web", "api", 2)).toBe("container-exec-peer-a-web-api-2");
    });

    it("keeps each terminal kind distinct for the same endpoint and stack", () => {
        const names = new Set([
            getComposeTerminalName("peer-a", "web"),
            getCombinedTerminalName("peer-a", "web"),
            getContainerTerminalName("peer-a", "web"),
            getContainerExecTerminalName("peer-a", "web", "api", 0),
            getContainerExecTerminalName("peer-a", "web", "api", 1),
        ]);
        expect(names.size).toBe(5);
    });
});

describe("parseDockerPort", () => {
    it("builds browser URLs and displays from compose and docker ps port forms", () => {
        expect(parseDockerPort("8080:80", "localhost")).toEqual({ url: "http://localhost:8080", display: "8080" });
        expect(parseDockerPort("443:443", "localhost")).toEqual({ url: "https://localhost:443", display: "443" });
        expect(parseDockerPort("6060:6060/udp", "localhost")).toEqual({ url: "udp://localhost:6060", display: "6060" });
        expect(parseDockerPort("127.0.0.1:8001:8001", "localhost")).toEqual({
            url: "http://127.0.0.1:8001",
            display: "127.0.0.1:8001",
        });
        expect(parseDockerPort("0.0.0.0:8080->8080/tcp", "localhost")).toEqual({ url: "http://localhost:8080", display: "8080" });
        expect(parseDockerPort("8000-9000:80", "localhost")).toEqual({ url: "http://localhost:8000", display: "8000-9000" });
        expect(parseDockerPort("3000-3005", "localhost")).toEqual({ url: "http://localhost:3000", display: "3000-3005" });
    });
});
