import { describe, expect, it } from "vitest";
import {
    MAX_PORT_REMAP_ENTRIES,
    bindingsConflict,
    findIngressConflicts,
    findPortConflicts,
    hasActiveIngressConflict,
    ingressHostsOverlap,
    isPublicIngressEntry,
    normalizeIngressHost,
    hasActiveConflict,
    isWildcardHostIp,
    normalizeHostIp,
    normalizePortProtocol,
    parseLongPortMapping,
    parsePortRangeText,
    parseShortPortMapping,
    suggestHostPort,
    validateRemapHostPort,
    type PortBinding,
    type PortIngressEntry,
    type PortIngressSource,
    type PortInventoryEntry,
} from "./ports";

function binding(partial: Partial<PortBinding> = {}): PortBinding {
    return {
        service: "app",
        protocol: "tcp",
        hostIp: null,
        hostStart: 8080,
        hostEnd: 8080,
        hostPort: "8080",
        ...partial,
    };
}

function entry(stackName: string, partial: Partial<PortInventoryEntry> = {}): PortInventoryEntry {
    return { ...binding(), stackName, running: false, ...partial };
}

function ingress(
    stackName: string,
    service: string,
    host: string,
    running = true,
    source: PortIngressSource = "traefik",
    nodeId?: string,
): { stackName: string; service: string; host: string; source: PortIngressSource; running: boolean; nodeId?: string } {
    const value: { stackName: string; service: string; host: string; source: PortIngressSource; running: boolean; nodeId?: string } = {
        stackName,
        service,
        host,
        source,
        running,
    };
    if (nodeId !== undefined) {
        value.nodeId = nodeId;
    }
    return value;
}

describe("port protocol and address helpers", () => {
    it("normalizes protocols and defaults missing values to tcp", () => {
        expect(normalizePortProtocol(undefined)).toBe("tcp");
        expect(normalizePortProtocol(null)).toBe("tcp");
        expect(normalizePortProtocol("")).toBe("tcp");
        expect(normalizePortProtocol(" UDP ")).toBe("udp");
        expect(normalizePortProtocol("sctp")).toBe("sctp");
        expect(normalizePortProtocol("icmp")).toBeNull();
        expect(normalizePortProtocol(42)).toBeNull();
    });

    it("normalizes bind addresses and recognizes wildcards", () => {
        expect(normalizeHostIp(null)).toBeNull();
        expect(normalizeHostIp("")).toBeNull();
        expect(normalizeHostIp("0.0.0.0")).toBeNull();
        expect(normalizeHostIp("::")).toBeNull();
        expect(normalizeHostIp("[::]")).toBeNull();
        expect(normalizeHostIp("[::1]")).toBe("::1");
        expect(normalizeHostIp("FE80::1")).toBe("fe80::1");
        expect(normalizeHostIp("127.0.0.1")).toBe("127.0.0.1");
        expect(normalizeHostIp(123)).toBeNull();
        expect(normalizeHostIp("0:0:0:0:0:0:0:0")).toBeNull();
        expect(normalizeHostIp("::0")).toBeNull();
        expect(normalizeHostIp("[0:0:0:0:0:0:0:0]")).toBeNull();
        expect(normalizeHostIp("2001:0DB8:0:0:0:0:0:1")).toBe("2001:db8::1");
        expect(normalizeHostIp("[2001:db8::1]")).toBe("2001:db8::1");
        expect(isWildcardHostIp(null)).toBe(true);
        expect(isWildcardHostIp("0.0.0.0")).toBe(true);
        expect(isWildcardHostIp("::")).toBe(true);
        expect(isWildcardHostIp("0:0:0:0:0:0:0:0")).toBe(true);
        expect(isWildcardHostIp("[0:0:0:0:0:0:0:0]")).toBe(true);
        expect(isWildcardHostIp("::0")).toBe(true);
        expect(isWildcardHostIp("0:0:0:0:0:0:0:1")).toBe(false);
        expect(isWildcardHostIp("127.0.0.1")).toBe(false);
    });

    it("parses bounded host port ranges", () => {
        expect(parsePortRangeText("8080")).toEqual({ start: 8080, end: 8080, text: "8080" });
        expect(parsePortRangeText(8080)).toEqual({ start: 8080, end: 8080, text: "8080" });
        expect(parsePortRangeText("8080-8085")).toEqual({ start: 8080, end: 8085, text: "8080-8085" });
        expect(parsePortRangeText("8080-8080")?.text).toBe("8080");
        expect(parsePortRangeText("0")).toBeNull();
        expect(parsePortRangeText("65536")).toBeNull();
        expect(parsePortRangeText("8085-8080")).toBeNull();
        expect(parsePortRangeText("80a")).toBeNull();
        expect(parsePortRangeText(80.5)).toBeNull();
    });
});

describe("compose port mapping parser", () => {
    it("parses short syntax, IPv6, ranges, protocols and host IPs", () => {
        expect(parseShortPortMapping("8080:80")).toEqual({
            protocol: "tcp",
            hostIp: null,
            hostStart: 8080,
            hostEnd: 8080,
            hostPort: "8080",
            containerStart: 80,
            containerEnd: 80,
        });
        expect(parseShortPortMapping("127.0.0.1:8080:80")?.hostIp).toBe("127.0.0.1");
        expect(parseShortPortMapping("[::1]:8080:80")?.hostIp).toBe("::1");
        expect(parseShortPortMapping("[::]:8080:80")?.hostIp).toBeNull();
        expect(parseShortPortMapping("8080-8082:80-82/udp")).toEqual({
            protocol: "udp",
            hostIp: null,
            hostStart: 8080,
            hostEnd: 8082,
            hostPort: "8080-8082",
            containerStart: 80,
            containerEnd: 82,
        });
        expect(parseShortPortMapping("53:53/sctp")?.protocol).toBe("sctp");
        expect(parseShortPortMapping(" 9090:80 ")?.hostPort).toBe("9090");
    });

    it("skips container-only and ephemeral mappings and rejects malformed ones", () => {
        expect(parseShortPortMapping("80")).toBeNull();
        expect(parseShortPortMapping("8080")).toBeNull();
        expect(parseShortPortMapping(80)).toBeNull();
        expect(parseShortPortMapping("127.0.0.1::80")).toBeNull();
        expect(parseShortPortMapping("[::1]::80")).toBeNull();
        expect(parseShortPortMapping("abc:80")).toBeNull();
        expect(parseShortPortMapping("8080:80/bad")).toBeNull();
        expect(parseShortPortMapping("0:80")).toBeNull();
        expect(parseShortPortMapping("70000:80")).toBeNull();
        expect(parseShortPortMapping("8085-8080:80")).toBeNull();
        expect(parseShortPortMapping("[::1:8080:80")).toBeNull();
        expect(parseShortPortMapping({})).toBeNull();
    });

    it("parses long syntax with numbers, ranges and protocols", () => {
        expect(parseLongPortMapping({ target: 80, published: "8080" })).toEqual({
            protocol: "tcp",
            hostIp: null,
            hostStart: 8080,
            hostEnd: 8080,
            hostPort: "8080",
            containerStart: 80,
            containerEnd: 80,
        });
        expect(
            parseLongPortMapping({
                target: "80-82",
                published: 8080,
                protocol: "UDP",
                host_ip: "0.0.0.0",
            }),
        ).toEqual({
            protocol: "udp",
            hostIp: null,
            hostStart: 8080,
            hostEnd: 8080,
            hostPort: "8080",
            containerStart: 80,
            containerEnd: 82,
        });
        expect(parseLongPortMapping({ target: 80, published: "8080-8085", host_ip: "[::1]" })).toMatchObject({
            hostIp: "::1",
            hostStart: 8080,
            hostEnd: 8085,
            hostPort: "8080-8085",
        });
    });

    it("ignores long entries without a published host port and rejects malformed ones", () => {
        expect(parseLongPortMapping({ target: 80 })).toBeNull();
        expect(parseLongPortMapping({ target: 80, published: "" })).toBeNull();
        expect(parseLongPortMapping({ target: 80, published: null })).toBeNull();
        expect(parseLongPortMapping({ target: 80, published: "abc" })).toBeNull();
        expect(parseLongPortMapping({ published: "8080" })).toBeNull();
        expect(parseLongPortMapping({ target: 80, published: "8080", protocol: "icmp" })).toBeNull();
        expect(parseLongPortMapping("8080:80")).toBeNull();
        expect(parseLongPortMapping([])).toBeNull();
    });
});

describe("conflict rules", () => {
    it("compares ranges, protocols and bind addresses", () => {
        expect(bindingsConflict(binding(), binding())).toBe(true);
        expect(bindingsConflict(binding({ hostStart: 8080, hostEnd: 8082 }), binding({ hostStart: 8082, hostEnd: 8084 }))).toBe(true);
        expect(bindingsConflict(binding({ hostStart: 8080, hostEnd: 8082 }), binding({ hostStart: 8083, hostEnd: 8084 }))).toBe(false);
        expect(bindingsConflict(binding(), binding({ protocol: "udp" }))).toBe(false);
        expect(bindingsConflict(binding(), binding({ hostIp: "127.0.0.1" }))).toBe(true);
        expect(bindingsConflict(binding({ hostIp: "127.0.0.1" }), binding({ hostIp: "192.168.1.2" }))).toBe(false);
        expect(bindingsConflict(binding({ hostIp: "127.0.0.1" }), binding({ hostIp: "127.0.0.1" }))).toBe(true);
        expect(bindingsConflict(binding({ hostIp: "::1" }), binding({ hostIp: "[::1]" }))).toBe(true);
        expect(bindingsConflict(binding({ hostIp: "2001:0db8::1" }), binding({ hostIp: "2001:db8:0:0:0:0:0:1" }))).toBe(true);
        expect(bindingsConflict(binding({ hostIp: "2001:db8::1" }), binding({ hostIp: "2001:db8::2" }))).toBe(false);
    });

    it("finds conflicts across stacks, consolidates rows and suggests a port", () => {
        const target = [
            entry("web", { running: true }),
            entry("old", { running: false }),
            entry("other", { service: "db", hostStart: 9090, hostEnd: 9090, hostPort: "9090", running: false }),
        ];
        const source = [binding({ hostStart: 8080, hostEnd: 8081, hostPort: "8080-8081" })];
        const conflicts = findPortConflicts(source, target, {
            suggest: (item, occupied) => suggestHostPort(item, occupied),
        });
        expect(conflicts).toHaveLength(1);
        expect(conflicts[0]).toMatchObject({
            service: "app",
            protocol: "tcp",
            hostPort: "8080-8081",
            conflicts: [
                { stackName: "web", service: "app", hostPort: "8080", hostIp: null, running: true },
                { stackName: "old", service: "app", hostPort: "8080", hostIp: null, running: false },
            ],
        });
        expect(conflicts[0].suggestedPort).toBe("8081-8082");
        expect(hasActiveConflict(conflicts)).toBe(true);

        const declaredOnly = findPortConflicts([binding()], [entry("old", { running: false })]);
        expect(declaredOnly).toHaveLength(1);
        expect(hasActiveConflict(declaredOnly)).toBe(false);

        expect(findPortConflicts([binding()], [entry("web", { running: true })], { excludeStack: "web" })).toEqual([]);
        expect(findPortConflicts([binding({ service: "cache" })], [entry("web")])).toHaveLength(1);
    });

    it("suggests free ports keeping the range length and bind address semantics", () => {
        expect(suggestHostPort(binding(), [entry("web", { running: true })])).toBe("8081");
        expect(suggestHostPort(binding(), [entry("web"), entry("other", { hostPort: "8081", hostStart: 8081, hostEnd: 8081 })])).toBe(
            "8082",
        );
        expect(
            suggestHostPort(binding({ hostStart: 8080, hostEnd: 8081, hostPort: "8080-8081" }), [
                entry("web", { hostStart: 8081, hostEnd: 8082, hostPort: "8081-8082" }),
            ]),
        ).toBe("8083-8084");
        // A specific source IP only conflicts with a wildcard or the same IP.
        expect(suggestHostPort(binding({ hostIp: "127.0.0.1" }), [entry("web", { hostIp: "192.168.1.2" })])).toBe("8081");
        expect(suggestHostPort(binding({ hostIp: "127.0.0.1" }), [entry("web", { hostIp: "0.0.0.0" })])).toBe("8081");
        // Another protocol on the same port does not block the suggestion.
        expect(suggestHostPort(binding(), [entry("web", { protocol: "udp" })])).toBe("8081");
        expect(suggestHostPort(binding({ hostStart: 1, hostEnd: 1001, hostPort: "1-1001" }), [])).toBeNull();
    });

    it("validates remap host ranges and exposes the entry limit", () => {
        expect(validateRemapHostPort("8080", "9090")).toEqual({ ok: true, range: { start: 9090, end: 9090, text: "9090" } });
        expect(validateRemapHostPort("8080-8082", "9090-9092")).toEqual({
            ok: true,
            range: { start: 9090, end: 9092, text: "9090-9092" },
        });
        expect(validateRemapHostPort("8080-8082", "9090").ok).toBe(false);
        expect(validateRemapHostPort("8080", "9090-9091").ok).toBe(false);
        expect(validateRemapHostPort("8080", "70000").ok).toBe(false);
        expect(validateRemapHostPort("bad", "9090").ok).toBe(false);
        expect(MAX_PORT_REMAP_ENTRIES).toBe(50);
    });

    it("normalizes ingress hosts and finds duplicate hosts across stacks", () => {
        expect(normalizeIngressHost(" Example.COM. ")).toBe("example.com");
        expect(normalizeIngressHost(undefined)).toBe("");
        const conflicts = findIngressConflicts(
            [ingress("app", "web", "Example.com."), ingress("app", "web", "example.com")],
            [
                ingress("media", "jellyfin", "example.com"),
                ingress("media", "jellyfin", "other.example.com", true, "caddy"),
                ingress("app", "web", "example.com"),
            ],
            { excludeStack: "app" },
        );
        expect(conflicts).toHaveLength(1);
        expect(conflicts[0]).toEqual({
            stackName: "app",
            service: "web",
            host: "example.com",
            source: "traefik",
            conflicts: [{ stackName: "media", service: "jellyfin", host: "example.com", running: true }],
        });
        expect(hasActiveIngressConflict(conflicts)).toBe(true);
        // Wildcard hosts now overlap the exact subdomain one label below them.
        expect(findIngressConflicts([ingress("app", "web", "*.example.com")], [ingress("media", "web", "api.example.com")])).toEqual([
            {
                stackName: "app",
                service: "web",
                host: "*.example.com",
                source: "traefik",
                conflicts: [{ stackName: "media", service: "web", host: "api.example.com", running: true }],
            },
        ]);
    });

    it("defines single-label wildcard host overlap symmetrically", () => {
        // A leading `*.` matches exactly one subdomain label; apex and deeper names do not overlap.
        expect(ingressHostsOverlap("*.example.com", "foo.example.com")).toBe(true);
        expect(ingressHostsOverlap("foo.example.com", "*.example.com")).toBe(true);
        expect(ingressHostsOverlap("*.example.com", "example.com")).toBe(false);
        expect(ingressHostsOverlap("example.com", "*.example.com")).toBe(false);
        expect(ingressHostsOverlap("*.example.com", "foo.bar.example.com")).toBe(false);
        expect(ingressHostsOverlap("*.example.com", "*.example.com")).toBe(true);
        expect(ingressHostsOverlap("*.example.com", "*.sub.example.com")).toBe(false);
        expect(ingressHostsOverlap("*.sub.example.com", "*.example.com")).toBe(false);
        expect(ingressHostsOverlap("*.example.com", "*.other.com")).toBe(false);
        expect(ingressHostsOverlap("foo.example.com", "foo.example.com")).toBe(true);
        expect(ingressHostsOverlap("foo.example.com", "bar.example.com")).toBe(false);
        expect(ingressHostsOverlap("*.Example.COM.", "FOO.example.com.")).toBe(true);
        expect(ingressHostsOverlap("", "example.com")).toBe(false);
        expect(ingressHostsOverlap("*", "example.com")).toBe(false);
        expect(ingressHostsOverlap("**.example.com", "foo.bar.example.com")).toBe(false);
    });

    it("reports wildcard and exact ingress conflicts symmetrically with resolved target hosts", () => {
        // Wildcard source against exact target.
        expect(findIngressConflicts([ingress("app", "web", "*.example.com")], [ingress("media", "cdn", "api.example.com", false)])).toEqual(
            [
                {
                    stackName: "app",
                    service: "web",
                    host: "*.example.com",
                    source: "traefik",
                    conflicts: [{ stackName: "media", service: "cdn", host: "api.example.com", running: false }],
                },
            ],
        );
        // Exact source against wildcard target (symmetric, and target keeps its declared wildcard).
        expect(findIngressConflicts([ingress("app", "web", "api.example.com")], [ingress("media", "cdn", "*.example.com")])).toEqual([
            {
                stackName: "app",
                service: "web",
                host: "api.example.com",
                source: "traefik",
                conflicts: [{ stackName: "media", service: "cdn", host: "*.example.com", running: true }],
            },
        ]);
        // Apex and multi-label names do not collide with a single-label wildcard.
        expect(
            findIngressConflicts(
                [ingress("app", "web", "*.example.com")],
                [ingress("media", "apex", "example.com"), ingress("media", "deep", "a.b.example.com")],
            ),
        ).toEqual([]);
        // Nested wildcards are distinct sets under single-label proxy matching.
        expect(findIngressConflicts([ingress("app", "web", "*.example.com")], [ingress("media", "sub", "*.sub.example.com")])).toEqual([]);
        // Same wildcard on two stacks conflicts; the same stack never conflicts with itself.
        expect(findIngressConflicts([ingress("app", "web", "*.example.com")], [ingress("media", "web", "*.example.com")])).toHaveLength(1);
        expect(
            findIngressConflicts([ingress("app", "web", "*.example.com")], [ingress("app", "web", "foo.example.com")], {
                excludeStack: "app",
            }),
        ).toEqual([]);
        // Backend gateway routes stay out of wildcard matching defensively.
        const backend: PortIngressEntry = {
            stackName: "app",
            service: "web",
            host: "foo.example.com",
            source: "gateway",
            running: true,
            gatewayRouteId: "route-1",
            gatewayRouteRole: "backend",
        };
        expect(findIngressConflicts([ingress("app", "web", "*.example.com")], [backend])).toEqual([]);
    });

    it("keeps ingress identities and proxy sources separate across nodes", () => {
        // Same stack name on two nodes is a real duplicate (e.g. a keepSource clone).
        const acrossNodes = findIngressConflicts(
            [ingress("app", "web", "example.com", true, "traefik", "node-a")],
            [
                ingress("app", "web", "example.com", true, "traefik", "node-b"),
                ingress("app", "web", "example.com", true, "traefik", "node-a"),
            ],
        );
        expect(acrossNodes).toEqual([
            {
                stackName: "app",
                nodeId: "node-a",
                service: "web",
                host: "example.com",
                source: "traefik",
                conflicts: [{ stackName: "app", nodeId: "node-b", service: "web", host: "example.com", running: true }],
            },
        ]);
        // Traefik and Caddy labels for the same host stay separate rows with the right target source service.
        const bySource = findIngressConflicts(
            [
                ingress("app", "web", "example.com", true, "traefik", "node-a"),
                ingress("app", "web", "example.com", true, "caddy", "node-a"),
            ],
            [
                ingress("media", "jellyfin", "example.com", true, "traefik", "node-b"),
                ingress("media", "jellyfin", "example.com", true, "caddy", "node-b"),
            ],
        );
        expect(bySource).toHaveLength(2);
        expect(bySource.map((row) => row.source).sort()).toEqual(["caddy", "traefik"]);
        expect(bySource.every((row) => row.conflicts.length === 1)).toBe(true);
    });

    it("includes gateway route ingress in conflicts and ignores internal backend routes", () => {
        const conflicts = findIngressConflicts(
            [ingress("app", "web", "example.com", true, "gateway", "node-a")],
            [
                ingress("media", "jellyfin", "example.com", true, "traefik", "node-b"),
                ingress("app", "web", "example.com", true, "gateway", "node-a"),
            ],
        );
        expect(conflicts).toEqual([
            {
                stackName: "app",
                nodeId: "node-a",
                service: "web",
                host: "example.com",
                source: "gateway",
                conflicts: [{ stackName: "media", nodeId: "node-b", service: "jellyfin", host: "example.com", running: true }],
            },
        ]);
        const backend: PortIngressEntry = {
            stackName: "app",
            service: "web",
            host: "example.com",
            source: "gateway",
            running: true,
            nodeId: "node-a",
            gatewayRouteId: "route-backend",
            gatewayRouteRole: "backend",
            gatewayRouteKind: "stack",
        };
        expect(isPublicIngressEntry(backend)).toBe(false);
        expect(isPublicIngressEntry({ source: "gateway", gatewayRouteRole: "entry" })).toBe(true);
        expect(findIngressConflicts([backend], [ingress("media", "web", "example.com", true, "traefik", "node-b")])).toEqual([]);
        expect(findIngressConflicts([ingress("media", "web", "example.com", true, "traefik", "node-b")], [backend])).toEqual([]);
    });
});
