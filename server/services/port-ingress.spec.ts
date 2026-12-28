import { describe, expect, it } from "vitest";
import {
    extractIngressFromComposeConfig,
    extractIngressFromComposeText,
    isValidIngressHost,
    parseCaddyLabelHosts,
    parseTraefikRuleHosts,
} from "./port-ingress";

describe("Traefik rule host parsing", () => {
    it("reads every Host matcher and every argument with any supported quote style", () => {
        expect(parseTraefikRuleHosts("Host(`example.com`)")).toEqual(["example.com"]);
        expect(parseTraefikRuleHosts("Host('Example.COM.')")).toEqual(["example.com"]);
        expect(parseTraefikRuleHosts('Host("www.example.com")')).toEqual(["www.example.com"]);
        expect(parseTraefikRuleHosts("Host(`a.example.com`) || Host(`b.example.com`)")).toEqual(["a.example.com", "b.example.com"]);
        expect(
            parseTraefikRuleHosts("Host(`example.com`) || (Host(\"www.example.com\", 'api.example.com') && PathPrefix(`/api`))"),
        ).toEqual(["example.com", "www.example.com", "api.example.com"]);
        expect(parseTraefikRuleHosts("Host(`*.example.com`)")).toEqual(["*.example.com"]);
        expect(parseTraefikRuleHosts("Host(`example.com`, `example.com`)")).toEqual(["example.com"]);
    });

    it("ignores non-Host matchers and malformed or unsafe hostnames", () => {
        expect(parseTraefikRuleHosts("PathPrefix(`/api`) && HostRegexp(`[a-z]+\\.example\\.com`)")).toEqual([]);
        expect(parseTraefikRuleHosts("Host()")).toEqual([]);
        expect(parseTraefikRuleHosts("Host(``)")).toEqual([]);
        expect(parseTraefikRuleHosts("Host(`bad host`)")).toEqual([]);
        expect(parseTraefikRuleHosts("Host(`bad<script>`)")).toEqual([]);
        expect(parseTraefikRuleHosts('Host("unterminated)')).toEqual([]);
        expect(parseTraefikRuleHosts("Host(example.com:8080)")).toEqual([]);
        expect(parseTraefikRuleHosts("")).toEqual([]);
        expect(parseTraefikRuleHosts(null)).toEqual([]);
    });
});

describe("Caddy label host parsing", () => {
    it("parses comma-separated hosts and strips schemes and paths", () => {
        expect(parseCaddyLabelHosts("example.com, www.example.com")).toEqual(["example.com", "www.example.com"]);
        expect(parseCaddyLabelHosts("https://example.com/path, http://www.example.com/foo?x=1, *.example.com")).toEqual([
            "example.com",
            "www.example.com",
            "*.example.com",
        ]);
        expect(parseCaddyLabelHosts(" EXAMPLE.COM. , example.com/path ")).toEqual(["example.com"]);
        expect(parseCaddyLabelHosts("example.com")).toEqual(["example.com"]);
    });

    it("drops malformed or unsafe hosts", () => {
        expect(parseCaddyLabelHosts("")).toEqual([]);
        expect(parseCaddyLabelHosts("bad host, <script>, example.com:8080, https://")).toEqual([]);
        expect(parseCaddyLabelHosts("example.com, bad host")).toEqual(["example.com"]);
        expect(parseCaddyLabelHosts(null)).toEqual([]);
    });
});

describe("ingress hostname validation", () => {
    it("accepts normalized DNS names and leading wildcard hosts", () => {
        expect(isValidIngressHost("example.com")).toBe(true);
        expect(isValidIngressHost("sub.example.com")).toBe(true);
        expect(isValidIngressHost("*.example.com")).toBe(true);
        expect(isValidIngressHost("localhost")).toBe(true);
        expect(isValidIngressHost("EXAMPLE.COM.")).toBe(true);
    });

    it("rejects unsafe or malformed hosts", () => {
        expect(isValidIngressHost("")).toBe(false);
        expect(isValidIngressHost("bad host")).toBe(false);
        expect(isValidIngressHost("-bad.example.com")).toBe(false);
        expect(isValidIngressHost("bad-.example.com")).toBe(false);
        expect(isValidIngressHost("bad..example.com")).toBe(false);
        expect(isValidIngressHost("http://example.com")).toBe(false);
        expect(isValidIngressHost("example.com:8080")).toBe(false);
        expect(isValidIngressHost("*")).toBe(false);
        expect(isValidIngressHost("bad<script>")).toBe(false);
        expect(isValidIngressHost("a".repeat(64) + ".com")).toBe(false);
        expect(isValidIngressHost(null)).toBe(false);
    });
});

describe("resolved compose config ingress extraction", () => {
    it("extracts Traefik and Caddy labels from map and list forms, deduping per stack/service/host/source", () => {
        const config = {
            services: {
                app: {
                    labels: {
                        "traefik.http.routers.app.rule": "Host(`app.example.com`) || Host(`shared.example.com`)",
                        "traefik.http.routers.app.tls": "true",
                        caddy: "app.example.com, www.example.com",
                        caddy_0: "https://alt.example.com/path",
                        "caddy.reverse_proxy": "{{upstreams 80}}",
                        "traefik.http.routers.other.rule": "Host(`app.example.com`)",
                    },
                },
                worker: {
                    labels: ["caddy=worker.example.com", "traefik.http.routers.worker.rule=Host(`worker.example.com`)"],
                },
                disabled: { ports: ["80"] },
            },
        };
        const entries = extractIngressFromComposeConfig(config, { stackName: "web", running: true });
        expect(entries.map((entry) => [entry.stackName, entry.service, entry.host, entry.source, entry.running])).toEqual([
            ["web", "app", "app.example.com", "traefik", true],
            ["web", "app", "shared.example.com", "traefik", true],
            ["web", "app", "app.example.com", "caddy", true],
            ["web", "app", "www.example.com", "caddy", true],
            ["web", "app", "alt.example.com", "caddy", true],
            ["web", "worker", "worker.example.com", "caddy", true],
            ["web", "worker", "worker.example.com", "traefik", true],
        ]);
        expect(entries.filter((entry) => entry.service === "app" && entry.source === "traefik").map((entry) => entry.host)).toEqual([
            "app.example.com",
            "shared.example.com",
        ]);
    });

    it("tolerates malformed configs and non-string labels", () => {
        expect(extractIngressFromComposeConfig(null, { stackName: "web" })).toEqual([]);
        expect(extractIngressFromComposeConfig({ services: [] }, { stackName: "web" })).toEqual([]);
        expect(
            extractIngressFromComposeConfig(
                {
                    services: {
                        app: { labels: { caddy: 5, "traefik.http.routers.app.rule": null } },
                        broken: { labels: "caddy=example.com" },
                        bad: { labels: { caddy: "bad host" } },
                    },
                },
                { stackName: "web" },
            ),
        ).toEqual([]);
    });
});

describe("static compose YAML ingress fallback", () => {
    it("reads map and list labels with environment expansion", () => {
        const compose = [
            "services:",
            "  app:",
            "    labels:",
            "      traefik.http.routers.app.rule: 'Host(`${APP_HOST}`)'",
            "      caddy: '${CADDY_HOSTS:-fallback.example.com}, second.example.com'",
            "      other: value",
            "  worker:",
            "    labels:",
            "      - 'caddy=worker.example.com'",
            "      - 'traefik.http.routers.worker.rule=Host(`${WORKER_HOST}`)'",
            "",
        ].join("\n");
        const env = {
            APP_HOST: "app.example.com",
            CADDY_HOSTS: "caddy.example.com",
            WORKER_HOST: "worker.example.com",
        };
        const entries = extractIngressFromComposeText(compose, env, { stackName: "web", running: false });
        expect(entries.map((entry) => [entry.service, entry.host, entry.source, entry.running])).toEqual([
            ["app", "app.example.com", "traefik", false],
            ["app", "caddy.example.com", "caddy", false],
            ["app", "second.example.com", "caddy", false],
            ["worker", "worker.example.com", "caddy", false],
            ["worker", "worker.example.com", "traefik", false],
        ]);
    });

    it("falls back to defaults and ignores unparsable YAML", () => {
        const entries = extractIngressFromComposeText(
            "services:\n  app:\n    labels:\n      caddy: '${MISSING:-default.example.com}'\n",
            {},
            { stackName: "web", running: true },
        );
        expect(entries).toEqual([{ stackName: "web", service: "app", host: "default.example.com", source: "caddy", running: true }]);
        expect(extractIngressFromComposeText("services: [\n", {}, { stackName: "web" })).toEqual([]);
        expect(extractIngressFromComposeText("", {}, { stackName: "web" })).toEqual([]);
        expect(extractIngressFromComposeText("services: 5", {}, { stackName: "web" })).toEqual([]);
    });
});

describe("ingress entry node identity", () => {
    it("writes nodeId on every extracted entry when provided", () => {
        const config = {
            services: { app: { labels: { caddy: "example.com", "traefik.http.routers.app.rule": "Host(`www.example.com`)" } } },
        };
        expect(extractIngressFromComposeConfig(config, { stackName: "web", running: true, nodeId: "node-a" })).toEqual([
            {
                stackName: "web",
                service: "app",
                host: "example.com",
                source: "caddy",
                running: true,
                nodeId: "node-a",
            },
            {
                stackName: "web",
                service: "app",
                host: "www.example.com",
                source: "traefik",
                running: true,
                nodeId: "node-a",
            },
        ]);
        const text = "services:\n  app:\n    labels:\n      caddy: 'example.com'\n";
        expect(extractIngressFromComposeText(text, {}, { stackName: "web", nodeId: "node-b" })).toEqual([
            { stackName: "web", service: "app", host: "example.com", source: "caddy", running: false, nodeId: "node-b" },
        ]);
    });
});
