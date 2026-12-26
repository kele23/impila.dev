import semver from "semver";
import { isDev, sleep, type LooseObject } from "../../common/util-common";
import { log } from "../log";
import { AgentService, agentEndpoint } from "./agents";

/**
 * Minimal session surface the AgentManager pushes to. Implemented by the WS
 * ClientSession; keeps remote-agent logic transport-neutral.
 */
export interface AgentManagerSession {
    id: string;
    endpoint: string;
    isConnected(): boolean;
    sendEvent(event: string, ...args: unknown[]): void;
    sendAgentEvent(event: string, ...args: unknown[]): void;
}

interface RpcFrame {
    t?: string;
    id?: number;
    endpoint?: string;
    event?: string;
    args?: unknown[];
}

function parseFrame(raw: unknown): RpcFrame | null {
    let text: string | null = null;
    if (typeof raw === "string") {
        text = raw;
    } else if (raw instanceof ArrayBuffer) {
        text = new TextDecoder().decode(raw);
    } else if (ArrayBuffer.isView(raw)) {
        text = new TextDecoder().decode(raw);
    }
    if (text === null) {
        return null;
    }
    try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === "object") {
            return parsed as RpcFrame;
        }
    } catch {
        // ignore malformed remote frames
    }
    return null;
}

export function buildAgentWebSocketUrl(url: string, endpoint: string): string {
    const parsed = new URL(url);
    const protocol = parsed.protocol === "https:" || parsed.protocol === "wss:" ? "wss:" : "ws:";
    const target = new URL(protocol + "//" + parsed.host + "/ws");
    target.searchParams.set("endpoint", endpoint);
    return target.toString();
}

function decodeMessage(data: unknown): RpcFrame | null {
    return parseFrame(data);
}

/**
 * One persistent outbound Dockge-to-Dockge WebSocket connection.
 * Implements the native WS RPC envelope (login call, callAgent proxy,
 * agentEvent forwarding) with reconnect + readiness handling.
 */
class RemoteAgentClient {
    loggedIn = false;
    connected = false;

    private ws?: WebSocket;
    private intentionalClose = false;
    private reconnectTimer?: ReturnType<typeof setTimeout>;
    private reconnectAttempts = 0;
    private nextId = 1;
    private pending = new Map<number, (...ackArgs: unknown[]) => void>();

    constructor(
        private manager: AgentManager,
        readonly endpoint: string,
        private url: string,
        private username: string,
        private password: string,
    ) {}

    get isReady(): boolean {
        return this.connected && this.loggedIn;
    }

    start() {
        this.intentionalClose = false;
        this.open();
    }

    private open() {
        if (this.intentionalClose) {
            return;
        }

        let ws: WebSocket;
        try {
            ws = new WebSocket(buildAgentWebSocketUrl(this.url, this.endpoint));
        } catch (error) {
            log.error("agent-manager", "Failed to connect to the socket server: " + this.endpoint);
            this.manager.emitStatus(this.endpoint, "offline");
            this.scheduleReconnect();
            return;
        }
        this.ws = ws;

        ws.addEventListener("open", () => {
            if (ws !== this.ws) {
                return;
            }
            this.connected = true;
            this.reconnectAttempts = 0;
            log.info("agent-manager", "Connected to the socket server: " + this.endpoint);
            this.login();
        });

        ws.addEventListener("message", (event) => {
            if (ws !== this.ws) {
                return;
            }
            const frame = decodeMessage(event.data);
            if (frame) {
                this.handleFrame(frame);
            }
        });

        ws.addEventListener("error", () => {
            if (ws !== this.ws) {
                return;
            }
            log.error("agent-manager", "Error from the socket server: " + this.endpoint);
            this.connected = false;
            this.loggedIn = false;
            this.manager.emitStatus(this.endpoint, "offline");
        });

        ws.addEventListener("close", () => {
            if (ws !== this.ws) {
                return;
            }
            log.info("agent-manager", "Disconnected from the socket server: " + this.endpoint);
            this.connected = false;
            this.loggedIn = false;
            this.pending.clear();
            this.ws = undefined;
            this.manager.emitStatus(this.endpoint, "offline");
            if (!this.intentionalClose) {
                this.scheduleReconnect();
            }
        });
    }

    private scheduleReconnect() {
        if (this.intentionalClose) {
            return;
        }
        clearTimeout(this.reconnectTimer);
        const delay = Math.min(1000 * 2 ** Math.min(this.reconnectAttempts, 3), 5000);
        this.reconnectAttempts += 1;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            if (this.intentionalClose) {
                return;
            }
            log.debug("agent-manager", `${this.endpoint}: reconnecting...`);
            this.open();
        }, delay);
    }

    private login() {
        this.sendCall("login", [{ username: this.username, password: this.password }], (...ackArgs) => {
            const res = ackArgs[0] as LooseObject | undefined;
            if (res?.ok) {
                log.info("agent-manager", "Logged in to the socket server: " + this.endpoint);
                this.loggedIn = true;
                this.manager.emitStatus(this.endpoint, "online");
            } else {
                log.error("agent-manager", "Failed to login to the socket server: " + this.endpoint);
                this.loggedIn = false;
                this.manager.emitStatus(this.endpoint, "offline");
            }
        });
    }

    private send(frame: RpcFrame) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            return;
        }
        try {
            this.ws.send(JSON.stringify(frame));
        } catch (error) {
            if (error instanceof Error) {
                log.debug("agent-manager", "Failed to send frame: " + error.message);
            }
        }
    }

    sendCall(eventName: string, args: unknown[], onAck?: (...args: unknown[]) => void) {
        const id = this.nextId++;
        if (onAck) {
            this.pending.set(id, onAck);
        }
        this.send({ t: "call", id, event: eventName, args });
    }

    sendCallAgent(endpoint: string, eventName: string, args: unknown[], onAck?: (...args: unknown[]) => void) {
        const id = this.nextId++;
        if (onAck) {
            this.pending.set(id, onAck);
        }
        this.send({ t: "callAgent", id, endpoint, event: eventName, args });
    }

    private handleFrame(frame: RpcFrame) {
        if (frame.t === "ack") {
            if (typeof frame.id !== "number") {
                return;
            }
            const callback = this.pending.get(frame.id);
            if (callback) {
                this.pending.delete(frame.id);
                callback(...(Array.isArray(frame.args) ? frame.args : []));
            }
            return;
        }

        if (frame.t === "event") {
            if (frame.event === "info") {
                this.handleInfo(Array.isArray(frame.args) ? frame.args[0] : undefined);
            }
            return;
        }

        if (frame.t === "agentEvent") {
            if (typeof frame.event === "string") {
                this.manager.session.sendAgentEvent(frame.event, ...(Array.isArray(frame.args) ? frame.args : []));
            }
        }
    }

    private handleInfo(res: unknown) {
        log.debug("agent-manager", res);

        const version = (res as LooseObject | undefined)?.version;
        if (typeof version !== "string" || isDev) {
            return;
        }

        // Disconnect if the version is lower than 1.4.0
        let unsupported = false;
        try {
            unsupported = semver.satisfies(version, "< 1.4.0");
        } catch {
            unsupported = false;
        }

        if (unsupported) {
            this.manager.emitStatus(this.endpoint, "offline", `${this.endpoint}: Unsupported version: ` + version);
            this.disconnect();
        }
    }

    disconnect() {
        this.intentionalClose = true;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
        const ws = this.ws;
        this.ws = undefined;
        this.connected = false;
        this.loggedIn = false;
        this.pending.clear();
        try {
            ws?.close();
        } catch {
            // ignore close errors
        }
        this.manager.emitStatus(this.endpoint, "offline");
    }
}

/**
 * Dockge Instance Manager
 * One AgentManager per client session.
 */
export class AgentManager {
    protected agentSocketList: Record<string, RemoteAgentClient> = {};
    protected _firstConnectTime: number = Date.now();

    constructor(
        readonly session: AgentManagerSession,
        private agentService: AgentService,
    ) {}

    get firstConnectTime(): number {
        return this._firstConnectTime;
    }

    emitStatus(endpoint: string, status: "connecting" | "online" | "offline", msg?: string) {
        const payload: LooseObject = { endpoint, status };
        if (msg) {
            payload.msg = msg;
        }
        this.session.sendEvent("agentStatus", payload);
    }

    /**
     * Temporary connection to verify credentials without persisting anything.
     */
    test(url: string, username: string, password: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const obj = new URL(url);
            const endpoint = obj.host;

            if (!endpoint) {
                reject(new Error("Invalid impila URL"));
                return;
            }

            if (this.agentSocketList[endpoint]) {
                reject(new Error("The impila URL already exists"));
                return;
            }

            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let ws: WebSocket | undefined;

            const finish = (error?: Error) => {
                if (settled) {
                    return;
                }
                settled = true;
                if (timer) {
                    clearTimeout(timer);
                }
                try {
                    ws?.close();
                } catch {
                    // ignore
                }
                if (error) {
                    reject(error);
                } else {
                    resolve();
                }
            };

            try {
                ws = new WebSocket(buildAgentWebSocketUrl(url, endpoint));
            } catch {
                reject(new Error("Unable to connect to the impila instance"));
                return;
            }

            timer = setTimeout(() => {
                finish(new Error("Unable to connect to the impila instance"));
            }, 10000);

            ws.addEventListener("open", () => {
                try {
                    ws?.send(
                        JSON.stringify({
                            t: "call",
                            id: 1,
                            event: "login",
                            args: [{ username, password }],
                        }),
                    );
                } catch {
                    finish(new Error("Unable to connect to the impila instance"));
                }
            });

            ws.addEventListener("message", (event) => {
                const frame = decodeMessage(event.data);
                if (!frame || frame.t !== "ack" || frame.id !== 1) {
                    return;
                }
                const res = (Array.isArray(frame.args) ? frame.args[0] : undefined) as LooseObject | undefined;
                if (res?.ok) {
                    finish();
                } else {
                    finish(new Error(String(res?.msg ?? "Login failed")));
                }
            });

            ws.addEventListener("error", () => {
                finish(new Error("Unable to connect to the impila instance"));
            });

            ws.addEventListener("close", () => {
                if (!settled) {
                    finish(new Error("Unable to connect to the impila instance"));
                }
            });
        });
    }

    async add(url: string, username: string, password: string, name: string) {
        return this.agentService.add(url, username, password, name);
    }

    async remove(url: string) {
        const agent = this.agentService.remove(url);
        const endpoint = agentEndpoint(agent.url);
        this.disconnect(endpoint);
        await this.sendAgentList();
        delete this.agentSocketList[endpoint];
    }

    async update(url: string, updatedName: string) {
        this.agentService.update(url, updatedName);
    }

    connect(url: string, username: string, password: string) {
        const obj = new URL(url);
        const endpoint = obj.host;

        this.emitStatus(endpoint, "connecting");

        if (!endpoint) {
            log.error("agent-manager", "Invalid endpoint: " + endpoint + " URL: " + url);
            return;
        }

        if (this.agentSocketList[endpoint]) {
            log.debug("agent-manager", "Already connected to the socket server: " + endpoint);
            return;
        }

        log.info("agent-manager", "Connecting to the socket server: " + endpoint);
        const client = new RemoteAgentClient(this, endpoint, url, username, password);
        this.agentSocketList[endpoint] = client;
        client.start();
    }

    disconnect(endpoint: string) {
        const client = this.agentSocketList[endpoint];
        client?.disconnect();
    }

    async connectAll() {
        this._firstConnectTime = Date.now();

        if (this.session.endpoint) {
            log.info("agent-manager", "This connection is connected as an agent, skip connectAll()");
            return;
        }

        const list = this.agentService.listAgents();

        if (Object.keys(list).length !== 0) {
            log.info("agent-manager", "Connecting to all instance socket server(s)...");
        }

        for (const endpoint in list) {
            const agent = list[endpoint];
            this.connect(agent.url, agent.username, agent.password);
        }
    }

    disconnectAll() {
        for (const endpoint in this.agentSocketList) {
            this.disconnect(endpoint);
        }
        this.agentSocketList = {};
    }

    async emitToEndpoint(endpoint: string, eventName: string, args: unknown[], onAck?: (...ackArgs: unknown[]) => void): Promise<void> {
        log.debug("agent-manager", "Emitting event to endpoint: " + endpoint);
        const client = this.agentSocketList[endpoint];

        if (!client) {
            log.error("agent-manager", "Socket client not found for endpoint: " + endpoint);
            throw new Error("Socket client not found for endpoint: " + endpoint);
        }

        if (!client.isReady) {
            // Maybe the request is too quick, the socket is not connected yet;
            // retry for up to 10 seconds after the first connect attempt.
            let diff = Math.floor((Date.now() - this.firstConnectTime) / 1000);
            log.debug("agent-manager", endpoint + ": diff: " + diff);
            let ok = false;
            while (diff < 10) {
                if (!this.session.isConnected()) {
                    break;
                }
                if (client.isReady) {
                    log.debug("agent-manager", `${endpoint}: Connected & Logged in`);
                    ok = true;
                    break;
                }
                log.debug("agent-manager", endpoint + ": not ready yet, retrying in 1 second...");
                await sleep(1000);
                diff = Math.floor((Date.now() - this.firstConnectTime) / 1000);
            }

            if (!ok && client.isReady) {
                ok = true;
            }

            if (!ok) {
                log.error("agent-manager", `${endpoint}: Socket client not connected`);
                throw new Error("Socket client not connected for endpoint: " + endpoint);
            }
        }

        client.sendCallAgent(endpoint, eventName, args, onAck);
    }

    emitToAllEndpoints(eventName: string, args: unknown[]) {
        log.debug("agent-manager", "Emitting event to all endpoints");
        for (const endpoint in this.agentSocketList) {
            this.emitToEndpoint(endpoint, eventName, args).catch((e) => {
                if (e instanceof Error) {
                    log.warn("agent-manager", e.message);
                }
            });
        }
    }

    async sendAgentList() {
        const list = this.agentService.listAgents();
        const result: Record<string, LooseObject> = {};

        // Myself
        result[""] = {
            url: "",
            username: "",
            endpoint: "",
            name: "",
            updatedName: "",
        };

        for (const endpoint in list) {
            result[endpoint] = this.agentService.toJSON(list[endpoint]);
        }

        this.session.sendEvent("agentList", {
            ok: true,
            agentList: result,
        });
    }
}
