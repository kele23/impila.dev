import { describe, expect, it } from "vitest";
import { extractComposePortBindings } from "./port-inventory";
import {
    PortRemapError,
    applyPortRemap,
    applyPortRemapToCompose,
    applyPortRemapToFiles,
    parsePortRemapEnvironment,
    parsePortRemapCarriedEnvironment,
    parsePortRemapInput,
    parsePortRemapTransfer,
    resolvePortRemapEnvironment,
} from "./port-remap";

function composeWithShort(mapping: string): string {
    return ["services:", "  web:", "    ports:", '      - "' + mapping + '"', ""].join("\n");
}

function composeWithLongPublished(published: string): string {
    return ["services:", "  web:", "    ports:", "      - target: 80", "        published: " + published, ""].join("\n");
}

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

    it("rejects unresolved variables, non-matching entries and invalid ranges", () => {
        const shortVariable = composeWithShort("${PORT}:80");
        expect(() => applyPortRemapToCompose(shortVariable, [{ service: "web", hostPort: "8080", newHostPort: "9090" }])).toThrow(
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

describe("variable-driven and mixed port remaps", () => {
    const remap = [{ service: "web", protocol: "tcp" as const, hostPort: "8080", newHostPort: "9090" }];

    it("remaps short-syntax single variable expressions through the stack .env", () => {
        for (const mapping of ["${PORT}:80", "127.0.0.1:${PORT}:80", "$PORT:80", "${PORT:-8080}:80"]) {
            const result = applyPortRemap(composeWithShort(mapping), remap, {
                envText: "PORT=8080\n",
                processEnvironment: {},
            });
            expect(result.compose).toBe(composeWithShort(mapping));
            expect(result.compose).not.toContain("9090");
            expect(result.env).toBe("PORT=9090\n");
            expect(result.envChanged).toBe(true);
        }
    });

    it("remaps long-syntax published variable expressions and creates .env for defaults", () => {
        for (const published of ['"${PORT}"', '"${PORT:-8080}"', '"$PORT"']) {
            const result = applyPortRemap(composeWithLongPublished(published), remap, {
                envText: "PORT=8080\n",
                processEnvironment: {},
            });
            expect(result.compose).toBe(composeWithLongPublished(published));
            expect(result.env).toBe("PORT=9090\n");
        }
        const defaultOnly = applyPortRemap(composeWithLongPublished("${PORT:-8080}"), remap, {
            envText: null,
            processEnvironment: {},
        });
        expect(defaultOnly.compose).toBe(composeWithLongPublished("${PORT:-8080}"));
        expect(defaultOnly.env).toBe("PORT=9090\n");
        expect(defaultOnly.envChanged).toBe(true);
    });

    it("updates existing .env lines preserving comments, ordering, export prefix and quotes", () => {
        const envText = '# keep this comment\nOTHER=1\nexport PORT="8080" # inline comment\n';
        const result = applyPortRemap(composeWithShort("${PORT}:80"), remap, { envText, processEnvironment: {} });
        expect(result.env).toBe('# keep this comment\nOTHER=1\nexport PORT="9090" # inline comment\n');
        const plain = applyPortRemap(composeWithShort("${PORT}:80"), remap, {
            envText: "PORT=8080 # note\n",
            processEnvironment: {},
        });
        expect(plain.env).toBe("PORT=9090 # note\n");
    });

    it("refuses to remap a variable locked in the server process environment", () => {
        expect(() =>
            applyPortRemap(composeWithShort("${PORT}:80"), remap, {
                envText: "PORT=8080\n",
                processEnvironment: { PORT: "8080" },
            }),
        ).toThrow(/compose variable 'PORT'.*locked in the server process environment/);
    });

    it("writes variable-driven host ports literally in literalHostPorts mode for old peers", () => {
        const shortResult = applyPortRemap(composeWithShort("${PORT}:80"), remap, {
            envText: "PORT=8080\n",
            processEnvironment: {},
            lockEnvironment: { PORT: "8080" },
            literalHostPorts: true,
        });
        expect(shortResult.compose).toBe(composeWithShort("9090:80"));
        expect(shortResult.env).toBe("PORT=9090\n");
        expect(shortResult.envChanged).toBe(true);

        const withBindIp = applyPortRemap(composeWithShort("127.0.0.1:${PORT}:80"), remap, {
            envText: "PORT=8080\n",
            processEnvironment: {},
            literalHostPorts: true,
        });
        expect(withBindIp.compose).toBe(composeWithShort("127.0.0.1:9090:80"));

        const longResult = applyPortRemap(composeWithLongPublished('"${PORT}"'), remap, {
            envText: "PORT=8080\n",
            processEnvironment: {},
            literalHostPorts: true,
        });
        expect(longResult.compose).toContain("9090");
        expect(longResult.compose).not.toContain("PORT");
        expect(longResult.compose).not.toContain("8080");
        expect(longResult.env).toBe("PORT=9090\n");

        const mixed = ["services:", "  web:", "    ports:", '      - "8080:80"', '      - "${PORT}:81"', ""].join("\n");
        const mixedResult = applyPortRemap(mixed, remap, {
            envText: "PORT=8080\n",
            processEnvironment: {},
            literalHostPorts: true,
        });
        expect(mixedResult.compose.match(/9090/g)).toHaveLength(2);
        expect(mixedResult.compose).not.toContain("PORT");
        expect(mixedResult.compose).not.toContain("8080");
        expect(mixedResult.env).toBe("PORT=9090\n");

        // Other safety rules still apply in literal mode.
        const shared = ["services:", "  web:", "    environment:", '      - "X=${PORT}"', "    ports:", '      - "${PORT}:80"', ""].join(
            "\n",
        );
        expect(() =>
            applyPortRemap(shared, remap, {
                envText: "PORT=8080\n",
                processEnvironment: {},
                literalHostPorts: true,
            }),
        ).toThrow(/also referenced outside/);
    });

    it("rejects compound and unsupported variable host-port expressions", () => {
        for (const mapping of ["${A}-${B}:80", "${A}0:80", "${A:+x}:80", "${A?err}:80", "${A}${B}:80"]) {
            expect(() =>
                applyPortRemap(composeWithShort(mapping), remap, {
                    envText: "A=8080\nB=9090\n",
                    processEnvironment: {},
                }),
            ).toThrow(/Unsupported compose variable expression/);
        }
    });

    it("rejects the same variable name elsewhere in the entry but allows independent variables", () => {
        expect(() =>
            applyPortRemap(composeWithShort("${PORT}:${PORT}"), remap, {
                envText: "PORT=8080\n",
                processEnvironment: {},
            }),
        ).toThrow(/also referenced elsewhere/);
        const longSame = ["services:", "  web:", "    ports:", '      - target: "${PORT}"', '        published: "${PORT}"', ""].join("\n");
        expect(() =>
            applyPortRemap(longSame, remap, {
                envText: "PORT=8080\n",
                processEnvironment: {},
            }),
        ).toThrow(/also referenced elsewhere/);

        const allowedShort = applyPortRemap(composeWithShort("${BIND}:${PORT}:80"), remap, {
            envText: "BIND=127.0.0.1\nPORT=8080\n",
            processEnvironment: {},
        });
        expect(allowedShort.compose).toBe(composeWithShort("${BIND}:${PORT}:80"));
        expect(allowedShort.env).toBe("BIND=127.0.0.1\nPORT=9090\n");

        const longIndependent = [
            "services:",
            "  web:",
            "    ports:",
            "      - target: 80",
            '        published: "${PORT}"',
            '        host_ip: "${BIND}"',
            "",
        ].join("\n");
        const allowedLong = applyPortRemap(longIndependent, remap, {
            envText: "BIND=127.0.0.1\nPORT=8080\n",
            processEnvironment: {},
        });
        expect(allowedLong.compose).toBe(longIndependent);
        expect(allowedLong.env).toBe("BIND=127.0.0.1\nPORT=9090\n");
    });

    it("requires every binding using a shared variable to be remapped to the same value", () => {
        const shared = [
            "services:",
            "  web:",
            "    ports:",
            '      - "${SHARED}:80"',
            "  api:",
            "    ports:",
            '      - "${SHARED}:81"',
            "",
        ].join("\n");
        expect(() =>
            applyPortRemap(shared, [{ service: "web", hostPort: "8080", newHostPort: "9090" }], {
                envText: "SHARED=8080\n",
                processEnvironment: {},
            }),
        ).toThrow(/compose variable 'SHARED' is used by another host port binding/);

        const sameTarget = applyPortRemap(
            shared,
            [
                { service: "web", hostPort: "8080", newHostPort: "9090" },
                { service: "api", hostPort: "8080", newHostPort: "9090" },
            ],
            { envText: "SHARED=8080\n", processEnvironment: {} },
        );
        expect(sameTarget.env).toBe("SHARED=9090\n");
        expect(sameTarget.compose).toBe(shared);

        expect(() =>
            applyPortRemap(
                shared,
                [
                    { service: "web", hostPort: "8080", newHostPort: "9090" },
                    { service: "api", hostPort: "8080", newHostPort: "9091" },
                ],
                { envText: "SHARED=8080\n", processEnvironment: {} },
            ),
        ).toThrow(/multiple host port bindings and must be remapped to the same host port/);
    });

    it("rewrites mixed literal and variable bindings of the same host port together", () => {
        const mixed = ["services:", "  web:", "    ports:", '      - "8080:80"', '      - "${PORT}:81"', ""].join("\n");
        const result = applyPortRemap(mixed, remap, { envText: "PORT=8080\n", processEnvironment: {} });
        expect(result.compose).toContain("9090:80");
        expect(result.compose).toContain("${PORT}:81");
        expect(result.env).toBe("PORT=9090\n");
        const bindings = extractComposePortBindings(result.compose, resolvePortRemapEnvironment(result.env)).bindings;
        expect(bindings.filter((item) => item.service === "web").map((item) => item.hostPort)).toEqual(["9090", "9090"]);
    });

    it("updates or creates .env in the files map returned by applyPortRemapToFiles", () => {
        const created = applyPortRemapToFiles({ "compose.yaml": composeWithShort("${PORT:-8080}:80") }, remap, {
            processEnvironment: {},
        });
        expect(created["compose.yaml"]).toBe(composeWithShort("${PORT:-8080}:80"));
        expect(created[".env"]).toBe("PORT=9090\n");

        const updated = applyPortRemapToFiles({ "compose.yaml": composeWithShort("${PORT}:80"), ".env": "# keep\nPORT=8080\n" }, remap, {
            processEnvironment: {},
        });
        expect(updated[".env"]).toBe("# keep\nPORT=9090\n");
        expect(updated["compose.yaml"]).toBe(composeWithShort("${PORT}:80"));
    });

    it("resolves the environment with process > stack .env > global.env precedence", () => {
        expect(resolvePortRemapEnvironment("A=stack\nB=stack\n", "A=global\nB=global\nC=global\n", { C: "process" })).toEqual({
            A: "stack",
            B: "stack",
            C: "process",
        });
        expect(resolvePortRemapEnvironment("A=stack\n", "A=global\n", { A: "process" })).toEqual({ A: "process" });
    });
});

describe("remap environment payloads and variable reference safety", () => {
    const remap = [{ service: "web", protocol: "tcp" as const, hostPort: "8080", newHostPort: "9090" }];

    it("resolves quoted values, export prefixes, tabs and CRLF like the shared dotenv parser", () => {
        const exported = applyPortRemap(composeWithShort("${PORT}:80"), remap, {
            envText: 'export\tPORT="8080" # comment\n',
            processEnvironment: {},
        });
        expect(exported.env).toBe('export\tPORT="9090" # comment\n');
        const tabs = applyPortRemap(composeWithShort("${PORT}:80"), remap, {
            envText: "PORT\t=\t'8080' # note\n",
            processEnvironment: {},
        });
        expect(tabs.env).toBe("PORT\t=\t'9090' # note\n");
        const crlf = applyPortRemap(composeWithShort("${PORT}:80"), remap, {
            envText: "PORT=8080\r\n",
            processEnvironment: {},
        });
        expect(crlf.env).toBe("PORT=9090\r\n");
    });

    it("rejects a variable referenced anywhere else in the compose document", () => {
        const cases = [
            ["services:", "  web:", "    ports:", '      - "${PORT}:80"', "  api:", "    environment:", '      PORT: "${PORT}"', ""].join(
                "\n",
            ),
            ["services:", "  web:", "    ports:", '      - "${PORT}:80"', "    command: 'echo ${PORT}'", ""].join("\n"),
            ["services:", "  web:", "    ports:", '      - "${PORT}:80"', "    labels:", '      demo: "port=${PORT}"', ""].join("\n"),
            ["services:", "  web:", "    ports:", '      - "${PORT}:${PORT}:80"', ""].join("\n"),
            ["services:", "  web:", "    ports:", '      - "${PORT}:80"', "  api:", "    ports:", '      - "${PORT}:81"', ""].join("\n"),
        ];
        for (let index = 0; index < cases.length; index += 1) {
            const compose = cases[index];
            expect(() => applyPortRemap(compose, remap, { envText: "PORT=8080\n", processEnvironment: {} }), "case " + index).toThrow(
                /compose variable 'PORT'/,
            );
        }
    });

    it("ignores $$-escaped variable references while still rejecting real references", () => {
        const escaped = [
            "services:",
            "  web:",
            "    ports:",
            '      - "${PORT}:80"',
            "    command: 'echo $$PORT'",
            "    environment:",
            '      LITERAL: "$$PORT"',
            '      BRACED: "$${PORT}"',
            "    labels:",
            '      demo: "$$PORT"',
            "",
        ].join("\n");
        const result = applyPortRemap(escaped, remap, { envText: "PORT=8080\n", processEnvironment: {} });
        expect(result.compose).toBe(escaped);
        expect(result.env).toBe("PORT=9090\n");

        for (const reference of ["$$$PORT", "$$${PORT}"]) {
            const compose = ["services:", "  web:", "    ports:", '      - "${PORT}:80"', "    command: 'echo " + reference + "'", ""].join(
                "\n",
            );
            expect(() => applyPortRemap(compose, remap, { envText: "PORT=8080\n", processEnvironment: {} })).toThrow(
                /compose variable 'PORT'/,
            );
        }
    });

    it("returns the source-resolved values of touched variables and applies carried values without target global.env", () => {
        const fromGlobal = applyPortRemap(composeWithShort("${PORT}:80"), remap, {
            envText: null,
            globalEnvText: "PORT=8080\n",
            processEnvironment: {},
        });
        expect(fromGlobal.env).toBe("PORT=9090\n");
        expect(fromGlobal.carriedEnv).toEqual({ PORT: "8080" });

        const carried = applyPortRemap(composeWithShort("${PORT}:80"), remap, {
            envText: null,
            globalEnvText: "PORT=7070\n",
            environment: { PORT: "8080" },
            processEnvironment: {},
            lockEnvironment: {},
        });
        expect(carried.env).toBe("PORT=9090\n");
        expect(carried.carriedEnv).toEqual({ PORT: "8080" });
        expect(() =>
            applyPortRemap(composeWithShort("${PORT}:80"), remap, {
                envText: null,
                environment: { PORT: "8080" },
                processEnvironment: {},
                lockEnvironment: { PORT: "8080" },
            }),
        ).toThrow(/compose variable 'PORT'.*locked in the server process environment/);
        const unlocked = applyPortRemap(composeWithShort("${PORT}:80"), remap, {
            envText: "PORT=8080\n",
            processEnvironment: {},
            lockEnvironment: { OTHER: "1" },
        });
        expect(unlocked.env).toBe("PORT=9090\n");
    });

    it("validates bounded remap environment and transfer payloads", () => {
        expect(parsePortRemapEnvironment(undefined)).toEqual({});
        expect(parsePortRemapEnvironment({ PORT: "8080" })).toEqual({ PORT: "8080" });
        expect(() => parsePortRemapEnvironment("8080")).toThrow(/plain object/);
        expect(() => parsePortRemapEnvironment([])).toThrow(/plain object/);
        expect(() => parsePortRemapEnvironment({ PORT: 80 })).toThrow(/Invalid value for variable 'PORT'/);
        expect(() => parsePortRemapEnvironment({ PORT: "x".repeat(4097) })).toThrow(/Invalid value for variable 'PORT'/);
        expect(() => parsePortRemapEnvironment({ "1BAD": "8080" })).toThrow(/Invalid variable name/);
        const tooMany = Object.fromEntries(Array.from({ length: 201 }, (_v, i) => ["VAR_" + i, "1"]));
        expect(() => parsePortRemapEnvironment(tooMany)).toThrow(/at most 200 variables/);

        expect(parsePortRemapTransfer(undefined)).toBeNull();
        expect(parsePortRemapTransfer([])).toBeNull();
        expect(parsePortRemapTransfer([{ service: "web", hostPort: "8080", newHostPort: "9090" }])).toEqual({
            portRemap: [{ service: "web", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }],
            env: {},
        });
        expect(
            parsePortRemapTransfer({
                portRemap: [{ service: "web", hostPort: "8080", newHostPort: "9090" }],
                env: { PORT: "8080" },
            }),
        ).toEqual({
            portRemap: [{ service: "web", protocol: "tcp", hostPort: "8080", newHostPort: "9090" }],
            env: { PORT: "8080" },
        });
        expect(() => parsePortRemapTransfer({ portRemap: [], env: {}, extra: 1 })).toThrow(/Unknown field 'extra'/);
        expect(() => parsePortRemapTransfer("8080")).toThrow(/object or an array/);

        expect(parsePortRemapCarriedEnvironment({ env: { PORT: "8080" } })).toEqual({ PORT: "8080" });
        expect(parsePortRemapCarriedEnvironment({ PORT: "8080" })).toEqual({ PORT: "8080" });
        expect(() => parsePortRemapCarriedEnvironment({ env: { PORT: "8080" }, other: 1 })).toThrow(/Unknown field 'other'/);
    });
});
