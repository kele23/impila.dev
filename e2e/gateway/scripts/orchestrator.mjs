// Gateway end-to-end orchestrator. Runs inside the node-a container (Node 24),
// drives both Impila nodes over their browser WebSocket RPC, and acts as the
// external HTTPS client through node B's gateway.
import { readFileSync } from "node:fs";
import { RpcClient, describe, httpGet, httpsGet, log, prepareNode, waitFor } from "./lib.mjs";

const NODE_A_HTTP = "http://10.213.0.10:5001";
const NODE_B_HTTP = "http://10.213.0.11:5001";
const NODE_A_WS = "ws://10.213.0.10:5001/ws";
const NODE_B_WS = "ws://10.213.0.11:5001/ws";
const NODE_A_IP = "10.213.0.10";
const NODE_B_IP = "10.213.0.11";
const PEBBLE_HOST = "10.213.0.20";
const PEBBLE_ACME_PORT = 14000;
const PEBBLE_MGMT_PORT = 15000;
const PEBBLE_DIRECTORY = "https://" + PEBBLE_HOST + ":" + PEBBLE_ACME_PORT + "/dir";

const GATEWAY_IMAGE = process.env.E2E_GATEWAY_IMAGE || "ghcr.io/kele23/impila-gateway:e2e";
const NODE_IMAGE = process.env.E2E_NODE_IMAGE || "impila-e2e-node:local";
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD || "E2e-harness-Password-2026";

const REMOTE_HOST = "app.e2e.test";
const LOCAL_HOST = "local.e2e.test";
const STACK_A = "web-a";
const STACK_B = "web-b";
const TARGET_PORT = 8080;

function assert(condition, message) {
    if (!condition) {
        throw new Error("assertion failed: " + message);
    }
}

function stackYaml(image, marker) {
    const script =
        "require('http').createServer((req,res)=>{res.setHeader('content-type','text/plain');res.end('" +
        marker +
        "')}).listen(" +
        TARGET_PORT +
        ")";
    return [
        "services:",
        "  web:",
        "    image: " + JSON.stringify(image),
        "    command: " + JSON.stringify(["node", "-e", script]),
        "    expose:",
        "      - \"" + TARGET_PORT + "\"",
        "",
    ].join("\n");
}

async function pebbleGet(path, port, ca) {
    return httpsGet({
        host: PEBBLE_HOST,
        port,
        path,
        servername: "pebble",
        ca,
        // Pebble rejects ACME requests without a User-Agent (RFC 8555 requires one).
        headers: { "user-agent": "impila-gateway-e2e/1" },
        timeoutMs: 10000,
    });
}

async function waitForHealth(label, url) {
    await waitFor(
        label,
        async () => {
            const response = await fetch(url);
            return response.ok ? response : null;
        },
        { timeoutMs: 180000, intervalMs: 1000, logEvery: 10 },
    );
}

async function settleGateway(client, label) {
    return waitFor(
        label + " gateway running",
        async () => {
            const overview = (await client.call("getGatewayOverview", [])).overview;
            if (!overview.gateway?.running) {
                return null;
            }
            if (overview.dataPlane && overview.dataPlane.ready !== true) {
                return null;
            }
            return overview;
        },
        { timeoutMs: 240000, intervalMs: 2000, logEvery: 5 },
    );
}

async function waitForRouteApplied(client, label, routeId) {
    return waitFor(
        label + " route applied",
        async () => {
            const overview = (await client.call("getGatewayOverview", [])).overview;
            const route = overview.routes.find((entry) => entry.id === routeId);
            if (!route || route.enabled !== true || route.applied !== true) {
                return null;
            }
            if (overview.error) {
                throw new Error(label + " gateway error: " + overview.error);
            }
            return overview;
        },
        { timeoutMs: 120000, intervalMs: 2000, logEvery: 5 },
    );
}

async function waitForStackRunning(client, label, name) {
    await waitFor(
        label + " stack " + name + " running",
        async () => {
            const response = await client.callAgentRaw("", "getStack", [name]);
            return response?.ok === true && response.stack?.status === 3 ? response : null;
        },
        { timeoutMs: 120000, intervalMs: 1000, logEvery: 10 },
    );
}

async function assertHttps(client, label, servername, expectedBody, ca) {
    const result = await waitFor(
        label + " HTTPS " + servername,
        async () => {
            try {
                return await httpsGet({
                    host: NODE_B_IP,
                    port: 443,
                    path: "/",
                    servername,
                    ca,
                    timeoutMs: 10000,
                });
            } catch (error) {
                const response = await client.callRaw("getGatewayOverview", []);
                const certificates = response?.overview?.certificates?.map((cert) => ({
                    hostnames: cert.hostnames,
                    issuer: cert.issuer,
                    source: cert.source,
                }));
                throw new Error(
                    "TLS request failed: " +
                        error.message +
                        " certificates=" +
                        describe(certificates) +
                        " gatewayError=" +
                        describe(response?.overview?.error),
                    { cause: error },
                );
            }
        },
        { timeoutMs: 180000, intervalMs: 2000, logEvery: 5 },
    );
    assert(result.statusCode === 200, label + ": expected HTTP 200, got " + result.statusCode);
    assert(result.body === expectedBody, label + ": expected body " + JSON.stringify(expectedBody) + ", got " + JSON.stringify(result.body));
    const hsts = result.headers["strict-transport-security"];
    assert(typeof hsts === "string" && hsts.includes("max-age=31536000"), label + ": missing HSTS header, got " + describe(hsts));
    const issuer = result.certificate?.issuer?.CN ?? describe(result.certificate?.issuer);
    assert(/pebble/i.test(String(issuer)), label + ": certificate issuer is not Pebble: " + issuer);
    log(label + " HTTPS ok (body=" + result.body + ", issuer=" + issuer + ")");
}

async function waitOnline(client, label) {
    return waitFor(
        label + " sees its peer online",
        async () => {
            const response = await client.call("peerList", []);
            const peer = response.peers.find(
                (entry) =>
                    entry.status === "online" &&
                    Array.isArray(entry.capabilities) &&
                    entry.capabilities.includes("gateway-v1") &&
                    entry.capabilities.includes("gateway-data-v1"),
            );
            return peer || null;
        },
        { timeoutMs: 120000, intervalMs: 1000, logEvery: 10 },
    );
}

async function assertHttpRedirect(label, hostname) {
    const result = await waitFor(
        label + " HTTP->HTTPS redirect",
        async () => {
            try {
                return await httpGet({
                    host: NODE_B_IP,
                    port: 80,
                    path: "/",
                    headers: { host: hostname },
                    timeoutMs: 10000,
                });
            } catch (error) {
                throw new Error("HTTP request failed: " + error.message, { cause: error });
            }
        },
        { timeoutMs: 60000, intervalMs: 1000, logEvery: 10 },
    );
    assert(result.statusCode === 308, label + ": expected 308 redirect, got " + result.statusCode);
    const location = String(result.headers.location ?? "");
    assert(location === "https://" + hostname + "/", label + ": unexpected redirect location " + location);
    log(label + " HTTP redirect ok (" + result.statusCode + " -> " + location + ")");
}

async function assertBackendNotPublic(ca) {
    let exposed = null;
    try {
        const result = await httpsGet({
            host: NODE_A_IP,
            port: 443,
            path: "/",
            servername: REMOTE_HOST,
            ca,
            timeoutMs: 10000,
        });
        exposed = result;
    } catch {
        exposed = null;
    }
    if (exposed && exposed.statusCode === 200 && exposed.body.includes("node-a")) {
        throw new Error("backend route is publicly served by node A's gateway");
    }
    log("backend route is not publicly served by node A");
}

async function main() {
    const caPem = readFileSync("/e2e-certs/pebble-ca.crt", "utf8");

    await waitFor(
        "pebble ACME directory",
        async () => {
            const response = await pebbleGet("/dir", PEBBLE_ACME_PORT, caPem);
            if (response.statusCode !== 200) {
                throw new Error(
                    "unexpected status " +
                        response.statusCode +
                        " body=" +
                        JSON.stringify(response.body.slice(0, 200)) +
                        " headers=" +
                        describe(response.headers),
                );
            }
            return response;
        },
        { timeoutMs: 60000, intervalMs: 1000, logEvery: 5 },
    );
    const rootsResponse = await pebbleGet("/roots/0", PEBBLE_MGMT_PORT, caPem);
    assert(rootsResponse.statusCode === 200, "pebble /roots/0 returned " + rootsResponse.statusCode);
    const intermediatesResponse = await pebbleGet("/intermediates/0", PEBBLE_MGMT_PORT, caPem);
    const trustBundle = [rootsResponse.body.trim()];
    if (intermediatesResponse.statusCode === 200 && intermediatesResponse.body.trim()) {
        trustBundle.push(intermediatesResponse.body.trim());
    }
    log("pebble roots fetched (" + trustBundle.length + " PEM bundle(s))");

    await waitForHealth("node A health", NODE_A_HTTP + "/api/health");
    await waitForHealth("node B health", NODE_B_HTTP + "/api/health");

    const a = new RpcClient(NODE_A_WS, "node-a");
    const b = new RpcClient(NODE_B_WS, "node-b");
    try {
        await a.connect();
        await b.connect();
        await prepareNode(a, ADMIN_PASSWORD);
        await prepareNode(b, ADMIN_PASSWORD);

        const localA = (await a.call("peerList", [])).local;
        const localB = (await b.call("peerList", [])).local;
        log("nodes: A=" + localA.nodeId + " B=" + localB.nodeId);

        // Configure gateways before pairing so gateway settings and ACME trust are ready.
        await b.call("saveGatewaySettings", [
            {
                enabled: true,
                image: GATEWAY_IMAGE,
                acmeDirectory: PEBBLE_DIRECTORY,
                acmeTrustedRootPem: caPem,
                acmeDisableTlsAlpn: true,
            },
        ]);
        await a.call("saveGatewaySettings", [{ enabled: true, image: GATEWAY_IMAGE }]);
        log("gateway settings saved (image=" + GATEWAY_IMAGE + ", ACME=" + PEBBLE_DIRECTORY + ")");

        // Pair node B with node A using the ordinary invite flow.
        const invite = (await a.call("createPeerInvite", [{ baseUrl: NODE_A_HTTP, scopes: ["read", "write", "admin"] }])).invite;
        assert(typeof invite?.secret === "string" && invite.secret.length > 0, "invite secret missing");
        const paired = await b.call("consumePeerInvite", [
            {
                url: NODE_A_HTTP,
                kind: "secret",
                credential: invite.secret,
                myUrl: NODE_B_HTTP,
                grantScopes: ["read", "write", "admin"],
            },
        ]);
        log("paired node B with node A (sas=" + paired.sas + ")");

        await waitOnline(a, "node A");
        await waitOnline(b, "node B");
        log("peer tunnel online on both nodes");

        // Deploy one backend service per node.
        const deployA = await a.callAgent("", "deployStack", [STACK_A, stackYaml(NODE_IMAGE, "node-a"), "", true]);
        assert(deployA.ok === true, "deploy web-a failed");
        await waitForStackRunning(a, "node A", STACK_A);
        const deployB = await b.callAgent("", "deployStack", [STACK_B, stackYaml(NODE_IMAGE, "node-b"), "", true]);
        assert(deployB.ok === true, "deploy web-b failed");
        await waitForStackRunning(b, "node B", STACK_B);
        log("stacks deployed on both nodes");

        // Publish the node A service as an internal backend route; this creates
        // node A's managed gateway and announces the route to paired peers.
        const backendResponse = await a.call("saveGatewayRoute", [
            STACK_A,
            {
                stack: STACK_A,
                service: "web",
                targetPort: TARGET_PORT,
                role: "backend",
                ingressMode: "hostname",
                hostnames: [REMOTE_HOST],
                tlsMode: "acme",
                enabled: true,
            },
        ]);
        const routeId = backendResponse.route.id;
        log("backend route created on node A: " + routeId);
        await settleGateway(a, "node A");
        await waitForRouteApplied(a, "node A", routeId);

        // Wait until node B has joined node A's announcement, nudging A to
        // re-announce if its descriptor arrived after the first broadcast.
        let lastNudge = Date.now();
        await waitFor(
            "backend route announced to node B",
            async () => {
                const overview = (await b.call("getGatewayOverview", [])).overview;
                const remote = overview.remoteRoutes.find((entry) => entry.id === routeId && entry.joinable === true);
                if (remote) {
                    return remote;
                }
                if (Date.now() - lastNudge > 15000) {
                    lastNudge = Date.now();
                    await a.call("saveGatewayRoute", [STACK_A, { id: routeId, enabled: true }]);
                }
                return null;
            },
            { timeoutMs: 150000, intervalMs: 3000, logEvery: 5 },
        );
        log("node B received backend announcement " + routeId);

        // Join the backend as an entry route on node B; this creates node B's
        // managed gateway, which terminates TLS through Pebble ACME.
        const entryResponse = await b.call("saveGatewayRoute", [
            STACK_A,
            {
                joinRouteId: routeId,
                role: "entry",
                stack: STACK_A,
                service: "web",
                targetPort: TARGET_PORT,
                enabled: true,
            },
        ]);
        assert(entryResponse.route.role === "entry", "entry route role mismatch");
        await settleGateway(b, "node B");
        await waitForRouteApplied(b, "node B", routeId);
        log("entry route created on node B for " + routeId);

        // The entry gateway must know node A's data-plane credential; wait until
        // A has stored B's descriptor (proved by B's entry announcement), then
        // rerender A's gateway so it accepts B's peer connection.
        await waitFor(
            "entry route announced to node A",
            async () => {
                const overview = (await a.call("getGatewayOverview", [])).overview;
                return overview.remoteRoutes.find((entry) => entry.id === routeId && entry.peerNodeId === localB.nodeId) || null;
            },
            { timeoutMs: 120000, intervalMs: 2000, logEvery: 5 },
        );
        await a.call("saveGatewayRoute", [STACK_A, { id: routeId, enabled: true }]);
        await waitForRouteApplied(a, "node A", routeId);
        log("node A gateway refreshed with node B peer descriptor");

        // A local (non-shared) ACME route on node B verifies the node B service.
        const localResponse = await b.call("saveGatewayRoute", [
            STACK_B,
            {
                stack: STACK_B,
                service: "web",
                targetPort: TARGET_PORT,
                role: "local",
                ingressMode: "hostname",
                hostnames: [LOCAL_HOST],
                tlsMode: "acme",
                enabled: true,
            },
        ]);
        const localRouteId = localResponse.route.id;
        await waitForRouteApplied(b, "node B", localRouteId);
        log("local route created on node B: " + localRouteId);

        const certificates = await waitFor(
            "ACME certificates issued through Pebble",
            async () => {
                const overview = (await b.call("getGatewayOverview", [])).overview;
                const remoteCert = overview.certificates.find(
                    (cert) => cert.source === "acme" && cert.hostnames.includes(REMOTE_HOST),
                );
                const localCert = overview.certificates.find(
                    (cert) => cert.source === "acme" && cert.hostnames.includes(LOCAL_HOST),
                );
                if (!remoteCert || !localCert) {
                    return null;
                }
                return { remoteCert, localCert };
            },
            { timeoutMs: 240000, intervalMs: 3000, logEvery: 5 },
        );
        assert(/pebble/i.test(certificates.remoteCert.issuer), "remote cert issuer is not Pebble: " + certificates.remoteCert.issuer);
        assert(/pebble/i.test(certificates.localCert.issuer), "local cert issuer is not Pebble: " + certificates.localCert.issuer);
        log("ACME certificates: remote=" + certificates.remoteCert.issuer + ", local=" + certificates.localCert.issuer);

        const replicated = await waitFor(
            "ACME certificate replicated to node A certificate store",
            async () => {
                const overview = (await a.call("getGatewayOverview", [])).overview;
                return (
                    overview.certificates.find(
                        (cert) => cert.source === "acme" && cert.hostnames.includes(REMOTE_HOST),
                    ) || null
                );
            },
            { timeoutMs: 120000, intervalMs: 3000, logEvery: 5 },
        );
        log("certificate visible on node A (holders=" + replicated.holders.length + ", shared=" + replicated.shared + ")");

        // Client assertions through node B's gateway.
        await assertHttps(b, "remote entry route", REMOTE_HOST, "node-a", trustBundle);
        await assertHttps(b, "local route", LOCAL_HOST, "node-b", trustBundle);
        await assertHttpRedirect("remote entry route", REMOTE_HOST);
        await assertHttpRedirect("local route", LOCAL_HOST);
        await assertBackendNotPublic(trustBundle);

        log(
            "PASS " +
                JSON.stringify({
                    nodes: { a: localA.nodeId, b: localB.nodeId },
                    routes: { backend: routeId, entry: routeId, local: localRouteId },
                    certificates: {
                        remote: certificates.remoteCert,
                        local: certificates.localCert,
                        replicatedToA: replicated.shared,
                    },
                    checks: [
                        "setup/login on both nodes",
                        "invite pairing online with gateway capabilities",
                        "gateway stack on both nodes with custom image",
                        "backend and entry publication across nodes",
                        "ACME HTTP-01 issuance through Pebble",
                        "certificate store replication to node A",
                        "HTTPS to node A service through node B gateway",
                        "HTTPS to node B local service",
                        "HTTP 308 redirect and HSTS header",
                        "backend route not publicly served on node A",
                    ],
                }),
        );
    } finally {
        a.close();
        b.close();
    }
}

main().catch((error) => {
    process.stderr.write("[gateway-e2e] FAILED: " + (error && error.stack ? error.stack : String(error)) + "\n");
    process.exitCode = 1;
});
