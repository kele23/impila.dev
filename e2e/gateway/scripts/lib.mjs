// Shared helpers for the gateway e2e harness (Node 24, no npm dependencies).
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { checkServerIdentity } from "node:tls";

export function log(message) {
    process.stdout.write(`[gateway-e2e] ${message}\n`);
}

export function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export function describe(value) {
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

/** Poll until check() returns a truthy value (or throw after timeout). */
export async function waitFor(label, check, options = {}) {
    const timeoutMs = options.timeoutMs ?? 180000;
    const intervalMs = options.intervalMs ?? 2000;
    const logEvery = options.logEvery ?? 0;
    const started = Date.now();
    let lastError;
    let attempts = 0;
    while (Date.now() - started < timeoutMs) {
        attempts += 1;
        try {
            const value = await check();
            if (value) {
                return value;
            }
            lastError = undefined;
        } catch (error) {
            lastError = error;
        }
        if (logEvery > 0 && attempts % logEvery === 0) {
            const elapsed = Math.round((Date.now() - started) / 1000);
            const detail = lastError ? `: ${lastError.message}` : "";
            log(`${label}: still waiting (${elapsed}s)${detail}`);
        }
        await sleep(intervalMs);
    }
    throw new Error(`${label} timed out after ${timeoutMs}ms${lastError ? `: ${lastError.message}` : ""}`);
}

async function frameText(event) {
    const data = event.data;
    if (typeof data === "string") {
        return data;
    }
    if (data instanceof ArrayBuffer) {
        return Buffer.from(data).toString("utf8");
    }
    if (ArrayBuffer.isView(data)) {
        return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
    }
    if (data && typeof data.text === "function") {
        return await data.text();
    }
    return String(data);
}

/** Minimal browser WebSocket RPC client for Impila's {t:"call"|"callAgent"} frames. */
export class RpcClient {
    constructor(url, name) {
        this.url = url;
        this.name = name;
        this.nextId = 1;
        this.pending = new Map();
        this.ws = null;
        this.password = null;
        this.stepUpToken = null;
    }

    async connect() {
        const ws = new WebSocket(this.url);
        this.ws = ws;
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`${this.name}: WebSocket connect timeout`)), 20000);
            const onOpen = () => {
                clearTimeout(timer);
                resolve();
            };
            const onError = () => {
                clearTimeout(timer);
                reject(new Error(`${this.name}: WebSocket connection failed (${this.url})`));
            };
            ws.addEventListener("open", onOpen, { once: true });
            ws.addEventListener("error", onError, { once: true });
        });
        ws.addEventListener("message", (event) => {
            void this.onMessage(event);
        });
        ws.addEventListener("close", () => {
            for (const pending of this.pending.values()) {
                clearTimeout(pending.timer);
                pending.reject(new Error(`${this.name}: WebSocket closed while waiting for ${pending.eventName}`));
            }
            this.pending.clear();
        });
    }

    async onMessage(event) {
        let frame;
        try {
            frame = JSON.parse(await frameText(event));
        } catch {
            return;
        }
        if (!frame || frame.t !== "ack" || typeof frame.id !== "number") {
            return;
        }
        const pending = this.pending.get(frame.id);
        if (!pending) {
            return;
        }
        this.pending.delete(frame.id);
        clearTimeout(pending.timer);
        pending.resolve(Array.isArray(frame.args) ? frame.args[0] : undefined);
    }

    callFrame(frame, eventName, timeoutMs) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error(`${this.name}: WebSocket is not open`));
        }
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`${this.name}: ${eventName} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer, eventName });
            this.ws.send(JSON.stringify({ ...frame, id }));
        });
    }

    callRaw(eventName, args = [], timeoutMs = 180000) {
        return this.invokeFrame({ t: "call", event: eventName, args }, eventName, timeoutMs);
    }

    callAgentRaw(endpoint, eventName, args = [], timeoutMs = 180000) {
        return this.invokeFrame({ t: "callAgent", endpoint, event: eventName, args }, eventName, timeoutMs);
    }

    isStepUpRequired(response) {
        return (
            response?.stepUpRequired === true ||
            response?.code === "STEP_UP_REQUIRED" ||
            response?.msg === "stepUp.required"
        );
    }

    /** Complete a password step-up for this WebSocket session and cache the grant. */
    async ensureStepUp() {
        if (!this.password) {
            throw new Error(`${this.name}: a password is required to complete step-up`);
        }
        const response = await this.callFrame(
            { t: "call", event: "completePasswordStepUp", args: [{ password: this.password }] },
            "completePasswordStepUp",
            30000,
        );
        if (!response || response.ok !== true || typeof response.stepUpToken !== "string") {
            throw new Error(`${this.name}: completePasswordStepUp failed: ${describe(response)}`);
        }
        this.stepUpToken = response.stepUpToken;
        return this.stepUpToken;
    }

    /** Send one frame, retrying once with a fresh grant when step-up is required. */
    async invokeFrame(frame, eventName, timeoutMs) {
        const send = () =>
            this.callFrame(
                this.stepUpToken ? { ...frame, stepUpGrant: this.stepUpToken } : frame,
                eventName,
                timeoutMs,
            );
        let response = await send();
        if (this.isStepUpRequired(response)) {
            await this.ensureStepUp();
            response = await send();
        }
        return response;
    }

    async call(eventName, args = [], timeoutMs = 180000) {
        const response = await this.callRaw(eventName, args, timeoutMs);
        if (!response || response.ok !== true) {
            throw new Error(`${this.name}: ${eventName} failed: ${describe(response)}`);
        }
        return response;
    }

    async callAgent(endpoint, eventName, args = [], timeoutMs = 180000) {
        const response = await this.callAgentRaw(endpoint, eventName, args, timeoutMs);
        if (!response || response.ok !== true) {
            throw new Error(`${this.name}: ${eventName} failed: ${describe(response)}`);
        }
        return response;
    }

    close() {
        try {
            this.ws?.close();
        } catch {
            // ignore
        }
    }
}

/** Create the admin account (or tolerate an already initialized node) and log in. */
export async function prepareNode(client, password) {
    const setup = await client.callRaw("setup", ["admin", password]);
    if (!setup || setup.ok !== true) {
        const message = String(setup?.msg ?? describe(setup));
        if (!/initialized/i.test(message)) {
            throw new Error(`${client.name}: setup failed: ${message}`);
        }
    }
    const login = await client.callRaw("login", [{ username: "admin", password }]);
    if (!login || login.ok !== true) {
        throw new Error(`${client.name}: login failed: ${describe(login)}`);
    }
    client.password = password;
    await waitFor(
        `${client.name} admin session`,
        async () => {
            const response = await client.callRaw("getGatewayOverview", []);
            return response?.ok === true;
        },
        { timeoutMs: 60000, intervalMs: 250 },
    );
}

function request({ mod, options, timeoutMs }) {
    return new Promise((resolve, reject) => {
        const req = mod(options, (res) => {
            // Capture the peer certificate while the response socket is still attached.
            let certificate = null;
            try {
                const socket = res.socket ?? req.socket;
                certificate = typeof socket?.getPeerCertificate === "function" ? socket.getPeerCertificate(true) : null;
            } catch {
                certificate = null;
            }
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => {
                resolve({
                    statusCode: res.statusCode ?? 0,
                    headers: res.headers,
                    body: Buffer.concat(chunks).toString("utf8"),
                    certificate,
                });
            });
            res.on("error", reject);
        });
        req.on("error", reject);
        req.setTimeout(timeoutMs, () => req.destroy(new Error("request timed out")));
        req.end();
    });
}

/** HTTPS request that connects to an explicit IP/port with a chosen SNI name and CA bundle. */
export function httpsGet({ host, port, path = "/", servername, ca, headers = {}, timeoutMs = 15000 }) {
    return request({
        mod: httpsRequest,
        timeoutMs,
        options: {
            host,
            port,
            path,
            method: "GET",
            servername,
            ca,
            rejectUnauthorized: true,
            checkServerIdentity: (_hostname, certificate) => checkServerIdentity(servername, certificate),
            headers: { host: servername, ...headers },
        },
    });
}

export function httpGet({ host, port, path = "/", headers = {}, timeoutMs = 15000 }) {
    return request({
        mod: httpRequest,
        timeoutMs,
        options: {
            host,
            port,
            path,
            method: "GET",
            headers,
        },
    });
}
