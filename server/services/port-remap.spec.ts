import { describe, expect, it } from "vitest";
import { extractComposePortBindings } from "./port-inventory";
import { PortRemapError, applyPortRemapToCompose, applyPortRemapToFiles, parsePortRemapInput } from "./port-remap";

describe("parsePortRemapInput", () => {
    it("defaults missing input to an empty list and normalizes entries", () => {
        expect(parsePortRemapInput(undefined)).toEqual([]);
        expect(parsePortRemapInput(null)).toEqual([]);
        expect(parsePortRemapInput([])).toEqual([]);
        expect(
            parsePortRemapInput([
                { service: "web", hostPort: "8080", newHostPort: "9090" },
                { service: "dns", protocol: "UDP", hostPort: "53-54", newHostPort: "153-154" },
            ]),
        ).toEqual([
            { service: "web", protocol: "tcp", hostPort: "8080", newHostPort: "9090" },
            { service: "dns", protocol: "udp", hostPort: "53-54", newHostPort: "153-154" },
        ]);
    });

    it("rejects malformed input, limits and duplicates", () => {
        expect(() => parsePortRemapInput("8080")).toThrow(PortRemapError);
        expect(() => parsePortRemapInput("8080")).toThrow(/must be an array/);
        expect(() => parsePortRemapInput([null])).toThrow(/must be an object/);
        expect(() => parsePortRemapInput([[]])).toThrow(/must be an object/);
        expect(() => parsePortRemapInput([{ service: "web", hostPort: "8080", newHostPort: "9090", extra: 1 }])).toThrow(
            /unknown field 'extra'/,
        );
        expect(() => parsePortRemapInput([{ service: "", hostPort: "8080", newHostPort: "9090" }])).toThrow(/service/);
        expect(() => parsePortRemapInput([{ service: "web", protocol: "icmp", hostPort: "8080", newHostPort: "9090" }])).toThrow(
            /protocol must be tcp, udp or sctp/,
        );
        expect(() => parsePortRemapInput([{ service: "web", hostPort: 8080, newHostPort: "9090" }])).toThrow(/hostPort must be a string/);
        expect(() => parsePortRemapInput([{ service: "web", hostPort: "0", newHostPort: "9090" }])).toThrow(/valid port or range/);
        expect(() => parsePortRemapInput([{ service: "web", hostPort: "8080-8082", newHostPort: "9090" }])).toThrow(/same number of ports/);
        expect(() =>
            parsePortRemapInput([
                { service: "web", hostPort: "8080", newHostPort: "9090" },
                { service: "web", hostPort: "8080", newHostPort: "9091" },
            ]),
        ).toThrow(/Duplicate portRemap entry/);
        expect(() =>
            parsePortRemapInput([
                { service: "web", hostPort: "8080", newHostPort: "9090" },
                { service: "web", hostPort: "8081", newHostPort: "9090" },
            ]),
        ).toThrow(/Duplicate portRemap target/);
        const tooMany = Array.from({ length: 51 }, (_value, index) => ({
            service: "svc" + index,
            hostPort: "8080",
            newHostPort: "9090",
        }));
        expect(() => parsePortRemapInput(tooMany)).toThrow(/at most 50 entries/);
    });
});

describe("applyPortRemapToCompose", () => {
    it("rewrites short syntax host sides and preserves comments and other services", () => {
        const compose = [
            "services:",
            "  # web frontend",
            "  web:",
            "    image: nginx",
            "    ports:",
            "      # main http",
            '      - "8080:80" # inline comment',
            '      - "127.0.0.1:8443:443/tcp"',
            '      - "[::1]:9000-9001:9000-9001/udp"',
            "  api:",
            "    image: node",
            "    ports:",
            '      - "8080:80"',
            "",
        ].join("\n");
        const result = applyPortRemapToCompose(compose, [
            { service: "web", protocol: "tcp", hostPort: "8080", newHostPort: "9090" },
            { service: "web", protocol: "tcp", hostPort: "8443", newHostPort: "9443" },
            { service: "web", protocol: "udp", hostPort: "9000-9001", newHostPort: "9100-9101" },
        ]);
        expect(result).toContain("# web frontend");
        expect(result).toContain("# main http");
        expect(result).toContain("# inline comment");
        expect(result).toContain('"9090:80"');
        expect(result).toContain("127.0.0.1:9443:443/tcp");
        expect(result).toContain("[::1]:9100-9101:9000-9001/udp");
        expect(result).toContain('- "8080:80"');
        const bindings = extractComposePortBindings(result).bindings;
        expect(bindings.filter((item) => item.service === "web").map((item) => item.hostPort)).toEqual(["9090", "9443", "9100-9101"]);
        expect(bindings.filter((item) => item.service === "api").map((item) => item.hostPort)).toEqual(["8080"]);
    });

    it("rewrites long syntax string and numeric published values preserving comments", () => {
        const compose = [
            "services:",
            "  web:",
            "    image: nginx",
            "    ports:",
            "      # published string",
            "      - target: 80",
            '        published: "8080"',
            "        protocol: tcp",
            "        host_ip: 127.0.0.1 # keep me",
            "      - target: 443",
            "        published: 8443",
            "        protocol: tcp",
            "",
        ].join("\n");
        const result = applyPortRemapToCompose(compose, [
            { service: "web", protocol: "tcp", hostPort: "8080", newHostPort: "9090" },
            { service: "web", protocol: "tcp", hostPort: "8443", newHostPort: "9443" },
        ]);
        expect(result).toContain("# published string");
        expect(result).toContain("# keep me");
        expect(result).toContain('published: "9090"');
        expect(result).toContain("published: 9443");
        expect(result).not.toContain('published: "9443"');
        expect(result).toContain("host_ip: 127.0.0.1");
        const bindings = extractComposePortBindings(result).bindings;
        expect(bindings.map((item) => item.hostPort)).toEqual(["9090", "9443"]);
    });

    it("rewrites long syntax ranges with the same length", () => {
        const compose = [
            "services:",
            "  web:",
            "    ports:",
            "      - target: 80-82",
            "        published: 8080-8082",
            "        protocol: tcp",
            "",
        ].join("\n");
        const result = applyPortRemapToCompose(compose, [
            { service: "web", protocol: "tcp", hostPort: "8080-8082", newHostPort: "9090-9092" },
        ]);
        expect(result).toContain("published: 9090-9092");
        expect(extractComposePortBindings(result).bindings[0]).toMatchObject({ hostStart: 9090, hostEnd: 9092 });
    });

    it("does not chain a rewritten port into a later remap entry", () => {
        const compose = ["services:", "  web:", "    ports:", '      - "8080:80"', '      - "9090:90"', ""].join("\n");
        const result = applyPortRemapToCompose(compose, [
            { service: "web", protocol: "tcp", hostPort: "8080", newHostPort: "9090" },
            { service: "web", protocol: "tcp", hostPort: "9090", newHostPort: "9990" },
        ]);
        expect(result).toContain("9090:80");
        expect(result).toContain("9990:90");
        expect(extractComposePortBindings(result).bindings.map((item) => item.hostPort)).toEqual(["9090", "9990"]);
    });

    it("rejects variable-driven entries, non-matching entries and invalid ranges", () => {
        const shortVariable = 'services:\n  web:\n    ports:\n      - "${PORT}:80"\n';
        expect(() => applyPortRemapToCompose(shortVariable, [{ service: "web", hostPort: "8080", newHostPort: "9090" }])).toThrow(
            /compose variable/,
        );
        const longVariable = "services:\n  web:\n    ports:\n      - target: 80\n        published: ${WEB_PORT:-8080}\n";
        expect(() => applyPortRemapToCompose(longVariable, [{ service: "web", hostPort: "8080", newHostPort: "9090" }])).toThrow(
            /compose variable/,
        );
        const compose = 'services:\n  web:\n    ports:\n      - "8080:80"\n';
        expect(() => applyPortRemapToCompose(compose, [{ service: "web", hostPort: "8081", newHostPort: "9090" }])).toThrow(
            /does not match any port/,
        );
        expect(() => applyPortRemapToCompose(compose, [{ service: "missing", hostPort: "8080", newHostPort: "9090" }])).toThrow(
            /was not found in the compose file/,
        );
        expect(() => applyPortRemapToCompose(compose, [{ service: "web", hostPort: "8080", newHostPort: "9090-9092" }])).toThrow(
            /same number of ports/,
        );
        expect(() => applyPortRemapToCompose("services: [\n", [{ service: "web", hostPort: "8080", newHostPort: "9090" }])).toThrow(
            /Unable to parse the compose file/,
        );
        expect(() =>
            applyPortRemapToCompose("services:\n  db:\n    image: redis\n", [{ service: "web", hostPort: "8080", newHostPort: "9090" }]),
        ).toThrow(/was not found in the compose file/);
        expect(() =>
            applyPortRemapToCompose(compose, [
                { service: "web", hostPort: "8080", newHostPort: "9090" },
                { service: "web", hostPort: "80", newHostPort: "9091" },
            ]),
        ).toThrow(PortRemapError);
    });

    it("rewrites every matching binding of the service regardless of host IP and item order", () => {
        const composeOrders = [
            ["services:", "  web:", "    ports:", '      - "127.0.0.1:8080:80"', '      - "[::1]:8080:81"', ""].join("\n"),
            ["services:", "  web:", "    ports:", '      - "[::1]:8080:81"', '      - "127.0.0.1:8080:80"', ""].join("\n"),
        ];
        for (const compose of composeOrders) {
            const result = applyPortRemapToCompose(compose, [{ service: "web", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }]);
            expect(result).toContain("127.0.0.1:9090:80");
            expect(result).toContain("[::1]:9090:81");
            expect(result).not.toContain(":8080:");
            const bindings = extractComposePortBindings(result).bindings.filter((item) => item.service === "web");
            expect(bindings.map((item) => item.hostPort)).toEqual(["9090", "9090"]);
            expect(bindings.map((item) => item.hostIp).sort()).toEqual(["127.0.0.1", "::1"]);
        }
    });

    it("rewrites every matching long-syntax binding with different host_ip values", () => {
        const compose = [
            "services:",
            "  web:",
            "    ports:",
            "      - target: 80",
            '        published: "8080"',
            "        host_ip: 127.0.0.1",
            "      - target: 81",
            '        published: "8080"',
            '        host_ip: "::1"',
            "",
        ].join("\n");
        const result = applyPortRemapToCompose(compose, [{ service: "web", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }]);
        expect(result).not.toContain('published: "8080"');
        expect(result.match(/published: "9090"/g)).toHaveLength(2);
        expect(result).toContain("host_ip: 127.0.0.1");
        expect(result).toContain('host_ip: "::1"');
        const bindings = extractComposePortBindings(result).bindings;
        expect(bindings.map((item) => item.hostPort)).toEqual(["9090", "9090"]);
    });
    it("returns the input unchanged for an empty remap", () => {
        const compose = 'services:\n  web:\n    ports:\n      - "8080:80"\n';
        expect(applyPortRemapToCompose(compose, [])).toBe(compose);
    });
});

describe("applyPortRemapToFiles", () => {
    it("rewrites only the canonical root compose file and leaves other files untouched", () => {
        const files = {
            "compose.yaml": 'services:\n  web:\n    ports:\n      - "8080:80"\n',
            "docker-compose.yml": 'services:\n  web:\n    ports:\n      - "8080:80"\n',
            "sub/compose.yaml": 'services:\n  web:\n    ports:\n      - "8080:80"\n',
            ".env": "A=1\n",
        };
        const result = applyPortRemapToFiles(files, [{ service: "web", hostPort: "8080", newHostPort: "9090" }]);
        expect(result["compose.yaml"]).toContain("9090:80");
        expect(result["docker-compose.yml"]).toBe(files["docker-compose.yml"]);
        expect(result["sub/compose.yaml"]).toBe(files["sub/compose.yaml"]);
        expect(result[".env"]).toBe(files[".env"]);
        expect(files["compose.yaml"]).toContain("8080:80");
        expect(applyPortRemapToFiles(files, [])).toBe(files);
        expect(() =>
            applyPortRemapToFiles({ "sub/compose.yaml": "services: {}\n" }, [{ service: "web", hostPort: "8080", newHostPort: "9090" }]),
        ).toThrow(/no root compose file/);
    });
});
