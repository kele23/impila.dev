import { createHash, hkdfSync, randomBytes } from "node:crypto";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import type { LocalPeerIdentity, PeerPublicIdentity } from "./crypto";

export type { LocalPeerIdentity, PeerPublicIdentity } from "./crypto";

export interface PeerTransport {
    send(text: string): void;
    close(code?: number, reason?: string): void;
}

export interface PeerRpcFrame {
    t: string;
    [key: string]: unknown;
}

export interface PeerTunnelCloseInfo {
    reason: string;
    code?: number;
}

export interface PeerTunnelOptions {
    transport: PeerTransport;
    local: LocalPeerIdentity;
    /** Outbound dial: the pinned peer identity. Exactly one of initiator/responder is required. */
    initiator?: { peer: PeerPublicIdentity };
    /** Inbound connection: look up the pinned peer by nodeId. */
    responder?: { resolvePeer(nodeId: string): PeerPublicIdentity | undefined };
    onReady(peer: PeerPublicIdentity & { initiator: boolean }): void;
    onFrame(frame: PeerRpcFrame): void;
    onClose(info: PeerTunnelCloseInfo): void;
    handshakeTimeoutMs?: number;
    rekeyAfterFrames?: number;
}

export interface PeerTunnelStats {
    framesSent: number;
    framesReceived: number;
    rekeyCount: number;
    sendSequence: number;
    receiveSequence: number;
}

export const PEER_MAX_FRAME_BYTES = 16 * 1024 * 1024;

const PEER_HELLO_VERSION = 1;
const PEER_DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const PEER_DEFAULT_REKEY_AFTER_FRAMES = 1_000_000;
const PEER_HELLO_NONCE_BYTES = 16;
const PEER_KEY_BYTES = 32;
const PEER_SIGNATURE_BYTES = 64;
const PEER_MAX_PENDING_FRAMES = 1024;
const PEER_CLOSE_CODE_NORMAL = 1000;
const PEER_CLOSE_CODE_PROTOCOL_ERROR = 1002;
const PEER_CLOSE_CODE_POLICY_VIOLATION = 1008;
const PEER_CLOSE_CODE_TOO_LARGE = 1009;
const PEER_CLOSE_CODE_INTERNAL = 1011;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

type TunnelRole = "initiator" | "responder";
type TunnelState = "idle" | "handshake" | "waiting-ready" | "ready" | "closed";

interface PeerHelloData {
    nodeId: string;
    edPub: string;
    xPub: string;
    ephPub: string;
    nonce: string;
}

interface RekeyKeys {
    keyI2R: Uint8Array;
    keyR2I: Uint8Array;
}

export interface MemoryPeerTransport extends PeerTransport {
    /** Wire texts sent through this transport, in order. */
    readonly sent: string[];
    /** Arguments passed to close(), if this side was closed. */
    closedInfo: { code?: number; reason?: string } | null;
    /** When set, receives frames sent by the other transport of the pair. */
    onmessage: ((raw: unknown) => void) | null;
}

/**
 * In-memory transport pair for tests: frames sent by `a` are delivered synchronously
 * (in order) to `b.onmessage` and vice versa. Leave onmessage unset to drive manually.
 */
export function createMemoryTransportPair(): { a: MemoryPeerTransport; b: MemoryPeerTransport } {
    const state: { a?: MemoryPeerTransport; b?: MemoryPeerTransport } = {};
    const create = (other: () => MemoryPeerTransport | undefined): MemoryPeerTransport => {
        const transport: MemoryPeerTransport = {
            sent: [],
            closedInfo: null,
            onmessage: null,
            send(text: string) {
                transport.sent.push(text);
                other()?.onmessage?.(text);
            },
            close(code?: number, reason?: string) {
                transport.closedInfo = { code, reason };
            },
        };
        return transport;
    };
    const a = create(() => state.b);
    const b = create(() => state.a);
    state.a = a;
    state.b = b;
    return { a, b };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAllZero(bytes: Uint8Array): boolean {
    for (const byte of bytes) {
        if (byte !== 0) {
            return false;
        }
    }
    return true;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
    return new Uint8Array(Buffer.concat(parts));
}

function sha256(data: Uint8Array): Uint8Array {
    return new Uint8Array(createHash("sha256").update(data).digest());
}

function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: string, length: number): Uint8Array {
    const derived = hkdfSync("sha256", Buffer.from(ikm), Buffer.from(salt), Buffer.from(info, "utf8"), length);
    return new Uint8Array(derived);
}

function base64UrlEncode(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString("base64url");
}

function base64UrlDecode(value: unknown): Uint8Array | null {
    if (typeof value !== "string" || value.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(value)) {
        return null;
    }
    return new Uint8Array(Buffer.from(value, "base64url"));
}

function decodeFixed(value: unknown, length: number): Uint8Array | null {
    const bytes = base64UrlDecode(value);
    if (!bytes || bytes.length !== length) {
        return null;
    }
    return bytes;
}

function isFixedBase64Url(value: unknown, length: number): value is string {
    return decodeFixed(value, length) !== null;
}

function decodeRawMessage(raw: unknown): string | null {
    if (typeof raw === "string") {
        return raw;
    }
    try {
        if (raw instanceof Uint8Array) {
            return decoder.decode(raw);
        }
        if (raw instanceof ArrayBuffer) {
            return decoder.decode(new Uint8Array(raw));
        }
        if (ArrayBuffer.isView(raw)) {
            return decoder.decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
        }
    } catch {
        return null;
    }
    return null;
}

function frameNonce(seq: number): Uint8Array {
    const nonce = new Uint8Array(12);
    const view = new DataView(nonce.buffer);
    view.setBigUint64(4, BigInt(seq), false);
    return nonce;
}

function frameAad(seq: number): Uint8Array {
    return encoder.encode("impila-peer-frame-v1|" + String(seq));
}

function helloSigningString(role: TunnelRole, hello: PeerHelloData): string {
    return ["impila-peer-hello-v1", role, hello.nodeId, hello.edPub, hello.xPub, hello.ephPub, hello.nonce].join("|");
}

function buildTranscript(initiatorHello: PeerHelloData, responderHello: PeerHelloData): string {
    return [
        "impila-peer-tunnel-v1",
        "1",
        initiatorHello.nodeId,
        initiatorHello.edPub,
        initiatorHello.xPub,
        initiatorHello.ephPub,
        initiatorHello.nonce,
        responderHello.nodeId,
        responderHello.edPub,
        responderHello.xPub,
        responderHello.ephPub,
        responderHello.nonce,
    ].join("|");
}

export class PeerTunnel {
    readonly role: "initiator" | "responder";

    private readonly options: PeerTunnelOptions;
    private readonly transport: PeerTransport;
    private readonly local: LocalPeerIdentity;
    private readonly handshakeTimeoutMs: number;
    private readonly rekeyAfterFrames: number;

    private state: TunnelState = "idle";
    private started = false;
    private peerIdentity: PeerPublicIdentity | undefined;
    private handshakeTimer: ReturnType<typeof setTimeout> | undefined;
    private rekeyTimer: ReturnType<typeof setTimeout> | undefined;

    private localEphemeralSecretKey: Uint8Array | undefined;
    private localHello: PeerHelloData | undefined;
    private localHelloSignature = "";
    private remoteHello: PeerHelloData | undefined;
    private transcript: string | undefined;
    private readyWireSent = false;
    private receivedReady = false;
    private readyNotified = false;

    private keyI2R: Uint8Array | undefined;
    private keyR2I: Uint8Array | undefined;
    private sendKey: Uint8Array | undefined;
    private recvKey: Uint8Array | undefined;
    private sendSeq = 0;
    private recvSeq = 0;

    private rekeyPending = false;
    private rekeyNewEphemeral: { secretKey: Uint8Array; publicKey: Uint8Array } | undefined;
    private rekeyCounter = 0;
    private sentFramesSinceRekey = 0;
    private sendPaused = false;
    private sendQueue: PeerRpcFrame[] = [];

    private framesSent = 0;
    private framesReceived = 0;

    constructor(options: PeerTunnelOptions) {
        if (!options || !options.transport || !options.local) {
            throw new Error("PeerTunnel requires a transport and a local identity");
        }
        const hasInitiator = options.initiator !== undefined;
        const hasResponder = options.responder !== undefined;
        if (hasInitiator === hasResponder) {
            throw new Error("PeerTunnel requires exactly one of initiator or responder");
        }
        this.options = options;
        this.transport = options.transport;
        this.local = options.local;
        this.role = hasInitiator ? "initiator" : "responder";
        if (options.initiator) {
            this.peerIdentity = { ...options.initiator.peer };
        }
        const timeout = options.handshakeTimeoutMs;
        this.handshakeTimeoutMs =
            typeof timeout === "number" && Number.isFinite(timeout) && timeout >= 0 ? timeout : PEER_DEFAULT_HANDSHAKE_TIMEOUT_MS;
        const rekeyAfter = options.rekeyAfterFrames;
        this.rekeyAfterFrames =
            typeof rekeyAfter === "number" && Number.isFinite(rekeyAfter) && rekeyAfter >= 1
                ? Math.floor(rekeyAfter)
                : PEER_DEFAULT_REKEY_AFTER_FRAMES;
    }

    get peer(): PeerPublicIdentity | undefined {
        return this.peerIdentity ? { ...this.peerIdentity } : undefined;
    }

    /** Diagnostic counters; not required by the wire contract. */
    get stats(): PeerTunnelStats {
        return {
            framesSent: this.framesSent,
            framesReceived: this.framesReceived,
            rekeyCount: this.rekeyCounter,
            sendSequence: this.sendSeq,
            receiveSequence: this.recvSeq,
        };
    }

    get rekeyCount(): number {
        return this.rekeyCounter;
    }

    isReady(): boolean {
        return this.state === "ready";
    }

    /** Initiator sends its hello now; both roles arm the handshake timer. Idempotent. */
    start(): void {
        if (this.started || this.state !== "idle") {
            return;
        }
        this.started = true;
        this.state = "handshake";
        this.armHandshakeTimer();
        if (this.role !== "initiator") {
            return;
        }
        try {
            const hello = this.createLocalHello();
            this.localHello = hello;
            this.transportSend(this.buildHelloWire(hello, this.localHelloSignature));
        } catch {
            this.shutdown(PEER_CLOSE_CODE_INTERNAL, "local-identity-error", true);
        }
    }

    /** Accepts a string, Uint8Array, ArrayBuffer (or other ArrayBufferView) wire frame. Never throws. */
    handleMessage(raw: unknown): void {
        try {
            this.processMessage(raw);
        } catch {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "bad-frame", true);
        }
    }

    /** Sends an application frame encrypted under the current keys. Returns false unless ready/open. */
    sendFrame(frame: PeerRpcFrame): boolean {
        if (!isRecord(frame) || typeof frame.t !== "string") {
            return false;
        }
        if (this.state !== "ready") {
            return false;
        }
        if (this.sendPaused) {
            if (this.sendQueue.length >= PEER_MAX_PENDING_FRAMES) {
                return false;
            }
            this.sendQueue.push(frame);
            return true;
        }
        return this.sendAppFrame(frame);
    }

    /** Closes the tunnel locally: underlying transport is notified and onClose fires exactly once. */
    close(code?: number, reason?: string): void {
        const closeCode = typeof code === "number" && Number.isFinite(code) ? code : PEER_CLOSE_CODE_NORMAL;
        const closeReason = typeof reason === "string" && reason.length > 0 ? reason : "closed";
        this.shutdown(closeCode, closeReason, true);
    }

    /** Initiator-only test hook: start a rekey now. No-op on responder or when not ready. */
    requestRekey(): void {
        if (this.role !== "initiator" || this.state !== "ready" || this.rekeyPending || this.sendPaused || !this.readyWireSent) {
            return;
        }
        this.initiateRekey();
    }

    private processMessage(raw: unknown): void {
        if (this.isClosed()) {
            return;
        }
        if (this.state === "idle") {
            this.start();
            if (this.state === "idle" || this.isClosed()) {
                return;
            }
        }
        const text = decodeRawMessage(raw);
        if (text === null) {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "bad-frame", true);
            return;
        }
        if (text.length > PEER_MAX_FRAME_BYTES * 2 + 4096) {
            this.shutdown(PEER_CLOSE_CODE_TOO_LARGE, "frame-too-large", true);
            return;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(text);
        } catch {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "bad-frame", true);
            return;
        }
        if (!isRecord(parsed) || typeof parsed.t !== "string") {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "bad-frame", true);
            return;
        }
        if (parsed.t === "peer-hello") {
            this.handleHello(parsed);
            return;
        }
        if (parsed.t === "peer-enc") {
            this.handlePeerEnc(parsed);
            return;
        }
        this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "unknown-frame", true);
    }

    private handleHello(frame: Record<string, unknown>): void {
        if (this.state !== "handshake") {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "unexpected-frame", true);
            return;
        }
        if (frame.v !== PEER_HELLO_VERSION) {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "bad-hello", true);
            return;
        }
        const { nodeId, edPub, xPub, ephPub, nonce, sig } = frame;
        if (
            typeof nodeId !== "string" ||
            nodeId.length === 0 ||
            !isFixedBase64Url(edPub, PEER_KEY_BYTES) ||
            !isFixedBase64Url(xPub, PEER_KEY_BYTES) ||
            !isFixedBase64Url(ephPub, PEER_KEY_BYTES) ||
            !isFixedBase64Url(nonce, PEER_HELLO_NONCE_BYTES) ||
            !isFixedBase64Url(sig, PEER_SIGNATURE_BYTES)
        ) {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "bad-hello", true);
            return;
        }
        if (nodeId === this.local.nodeId) {
            this.shutdown(PEER_CLOSE_CODE_POLICY_VIOLATION, "self-peer", true);
            return;
        }
        let pinned: PeerPublicIdentity;
        if (this.role === "initiator") {
            const expected = this.options.initiator?.peer;
            if (!expected || nodeId !== expected.nodeId) {
                this.shutdown(PEER_CLOSE_CODE_POLICY_VIOLATION, "unknown-peer", true);
                return;
            }
            if (edPub !== expected.edPublicKey || xPub !== expected.xPublicKey) {
                this.shutdown(PEER_CLOSE_CODE_POLICY_VIOLATION, "identity-mismatch", true);
                return;
            }
            pinned = { nodeId: expected.nodeId, edPublicKey: expected.edPublicKey, xPublicKey: expected.xPublicKey };
        } else {
            let resolved: PeerPublicIdentity | undefined;
            try {
                resolved = this.options.responder?.resolvePeer(nodeId);
            } catch {
                resolved = undefined;
            }
            if (!resolved || resolved.nodeId !== nodeId) {
                this.shutdown(PEER_CLOSE_CODE_POLICY_VIOLATION, "unknown-peer", true);
                return;
            }
            if (edPub !== resolved.edPublicKey || xPub !== resolved.xPublicKey) {
                this.shutdown(PEER_CLOSE_CODE_POLICY_VIOLATION, "identity-mismatch", true);
                return;
            }
            pinned = { nodeId: resolved.nodeId, edPublicKey: resolved.edPublicKey, xPublicKey: resolved.xPublicKey };
        }
        const peerRole: TunnelRole = this.role === "initiator" ? "responder" : "initiator";
        const remoteHello: PeerHelloData = { nodeId, edPub, xPub, ephPub, nonce };
        const pinnedEdKey = decodeFixed(pinned.edPublicKey, PEER_KEY_BYTES);
        if (!pinnedEdKey) {
            this.shutdown(PEER_CLOSE_CODE_POLICY_VIOLATION, "identity-mismatch", true);
            return;
        }
        const sigBytes = decodeFixed(sig, PEER_SIGNATURE_BYTES);
        let validSignature = false;
        if (sigBytes) {
            try {
                validSignature = ed25519.verify(sigBytes, encoder.encode(helloSigningString(peerRole, remoteHello)), pinnedEdKey);
            } catch {
                validSignature = false;
            }
        }
        if (!validSignature) {
            this.shutdown(PEER_CLOSE_CODE_POLICY_VIOLATION, "bad-signature", true);
            return;
        }
        this.peerIdentity = pinned;
        this.remoteHello = remoteHello;
        if (!this.localHello) {
            try {
                this.localHello = this.createLocalHello();
            } catch {
                this.shutdown(PEER_CLOSE_CODE_INTERNAL, "local-identity-error", true);
                return;
            }
        }
        let readyWire: string;
        try {
            this.deriveHandshakeKeys();
            this.state = "waiting-ready";
            this.sendSeq = 0;
            this.recvSeq = 0;
            this.receivedReady = false;
            this.readyWireSent = false;
            this.readyNotified = false;
            readyWire = this.encryptInner({ t: "ready" });
        } catch {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "key-agreement-failed", true);
            return;
        }
        if (this.role === "responder") {
            this.transportSend(this.buildHelloWire(this.localHello, this.localHelloSignature));
            if (this.isClosed()) {
                return;
            }
        }
        this.dispatchReadyWire(readyWire);
    }

    private handlePeerEnc(frame: Record<string, unknown>): void {
        if (this.state !== "waiting-ready" && this.state !== "ready") {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "unexpected-frame", true);
            return;
        }
        const seq = frame.seq;
        if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "bad-frame", true);
            return;
        }
        const data = base64UrlDecode(frame.data);
        if (!data) {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "bad-frame", true);
            return;
        }
        if (data.length > PEER_MAX_FRAME_BYTES) {
            this.shutdown(PEER_CLOSE_CODE_TOO_LARGE, "frame-too-large", true);
            return;
        }
        if (!this.recvKey) {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "unexpected-frame", true);
            return;
        }
        if (seq !== this.recvSeq) {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "replay", true);
            return;
        }
        let plaintext: Uint8Array;
        try {
            plaintext = chacha20poly1305(this.recvKey, frameNonce(seq), frameAad(seq)).decrypt(data);
        } catch {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "decrypt-failed", true);
            return;
        }
        this.recvSeq = seq + 1;
        let parsed: unknown;
        try {
            parsed = JSON.parse(decoder.decode(plaintext));
        } catch {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "bad-frame", true);
            return;
        }
        if (!isRecord(parsed) || typeof parsed.t !== "string") {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "bad-frame", true);
            return;
        }
        const inner = parsed as PeerRpcFrame;
        if (inner.t === "ready") {
            this.handleInnerReady();
            return;
        }
        if (inner.t === "rekey") {
            this.handleInnerRekey(inner);
            return;
        }
        if (inner.t === "rekey-reply") {
            this.handleInnerRekeyReply(inner);
            return;
        }
        if (this.state !== "ready") {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "unexpected-frame", true);
            return;
        }
        this.framesReceived += 1;
        try {
            this.options.onFrame(inner);
        } catch {
            // Callback failures are isolated from the tunnel state machine.
        }
    }

    private handleInnerReady(): void {
        if (this.state !== "waiting-ready" || this.receivedReady) {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "unexpected-frame", true);
            return;
        }
        this.receivedReady = true;
        if (this.readyWireSent) {
            this.enterReady(false);
        }
    }

    private enterReady(paused: boolean): void {
        if (this.state !== "waiting-ready") {
            return;
        }
        this.state = "ready";
        this.clearHandshakeTimer();
        if (paused) {
            this.sendPaused = true;
        }
        if (this.readyNotified) {
            return;
        }
        this.readyNotified = true;
        const peer = this.peerIdentity;
        if (!peer) {
            return;
        }
        try {
            this.options.onReady({ ...peer, initiator: this.role === "initiator" });
        } catch {
            // Callback failures are isolated from the tunnel state machine.
        }
    }

    private dispatchReadyWire(readyWire: string): void {
        if (this.isClosed()) {
            return;
        }
        this.readyWireSent = true;
        if (this.receivedReady) {
            // The peer became ready before our ready frame hit the wire (e.g. a synchronous
            // transport): become ready and notify first, but queue app frames sent from
            // onReady until the ready frame has been dispatched.
            this.sendPaused = true;
            this.enterReady(true);
            if (this.isClosed()) {
                return;
            }
            this.transportSend(readyWire);
            if (this.isClosed()) {
                return;
            }
            this.sendPaused = false;
            this.flushSendQueue();
            return;
        }
        this.transportSend(readyWire);
    }

    private handleInnerRekey(frame: PeerRpcFrame): void {
        if (this.role !== "responder" || this.state !== "ready") {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "unexpected-frame", true);
            return;
        }
        const remoteEphemeral = decodeFixed(frame.ephPub, PEER_KEY_BYTES);
        if (!remoteEphemeral || isAllZero(remoteEphemeral)) {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "bad-rekey", true);
            return;
        }
        let replyWire: string;
        try {
            const ephemeral = x25519.keygen();
            this.rekeyCounter += 1;
            const dhOutput = x25519.getSharedSecret(ephemeral.secretKey, remoteEphemeral);
            const newKeys = this.computeRekeyKeys(dhOutput, this.rekeyCounter);
            replyWire = this.encryptInner({ t: "rekey-reply", ephPub: base64UrlEncode(ephemeral.publicKey) });
            // Switch before sending the reply so new-key frames triggered synchronously by
            // the initiator after it processes the reply are decrypted with the new keys.
            this.switchRekeyKeys(newKeys);
        } catch {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "rekey-failed", true);
            return;
        }
        this.transportSend(replyWire);
    }

    private handleInnerRekeyReply(frame: PeerRpcFrame): void {
        if (this.role !== "initiator" || this.state !== "ready" || !this.rekeyPending || !this.rekeyNewEphemeral) {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "unexpected-frame", true);
            return;
        }
        const remoteEphemeral = decodeFixed(frame.ephPub, PEER_KEY_BYTES);
        if (!remoteEphemeral || isAllZero(remoteEphemeral)) {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "bad-rekey", true);
            return;
        }
        try {
            const dhOutput = x25519.getSharedSecret(this.rekeyNewEphemeral.secretKey, remoteEphemeral);
            const newKeys = this.computeRekeyKeys(dhOutput, this.rekeyCounter);
            this.rekeyNewEphemeral = undefined;
            this.rekeyPending = false;
            this.clearRekeyTimer();
            this.switchRekeyKeys(newKeys);
            this.sendPaused = false;
        } catch {
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "rekey-failed", true);
            return;
        }
        this.flushSendQueue();
    }

    private initiateRekey(): void {
        if (this.role !== "initiator" || this.state !== "ready" || this.rekeyPending || this.sendPaused || !this.readyWireSent) {
            return;
        }
        let wire: string;
        try {
            const ephemeral = x25519.keygen();
            this.rekeyCounter += 1;
            this.rekeyNewEphemeral = {
                secretKey: new Uint8Array(ephemeral.secretKey),
                publicKey: new Uint8Array(ephemeral.publicKey),
            };
            this.rekeyPending = true;
            this.sendPaused = true;
            wire = this.encryptInner({ t: "rekey", ephPub: base64UrlEncode(ephemeral.publicKey) });
        } catch {
            this.rekeyPending = false;
            this.sendPaused = false;
            this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "rekey-failed", true);
            return;
        }
        this.armRekeyTimer();
        this.transportSend(wire);
    }

    private computeRekeyKeys(dhOutput: Uint8Array, counter: number): RekeyKeys {
        if (dhOutput.length !== PEER_KEY_BYTES || isAllZero(dhOutput)) {
            throw new Error("Invalid rekey shared secret");
        }
        if (!this.transcript || !this.keyI2R || !this.keyR2I) {
            throw new Error("Tunnel is not keyed");
        }
        const sharedSecret = concatBytes(dhOutput, this.keyI2R, this.keyR2I);
        const salt = sha256(encoder.encode(this.transcript + "|rekey|" + counter));
        const keyMaterial = hkdfSha256(sharedSecret, salt, "impila-peer-rekey-v1", 64);
        return { keyI2R: keyMaterial.slice(0, 32), keyR2I: keyMaterial.slice(32, 64) };
    }

    private switchRekeyKeys(keys: RekeyKeys): void {
        this.keyI2R = keys.keyI2R;
        this.keyR2I = keys.keyR2I;
        this.applyDirectionKeys();
        this.sendSeq = 0;
        this.recvSeq = 0;
        this.sentFramesSinceRekey = 0;
    }

    private sendAppFrame(frame: PeerRpcFrame): boolean {
        let wire: string;
        try {
            wire = this.encryptInner(frame);
        } catch {
            this.shutdown(PEER_CLOSE_CODE_INTERNAL, "encrypt-failed", true);
            return false;
        }
        this.framesSent += 1;
        this.sentFramesSinceRekey += 1;
        if (!this.transportSend(wire)) {
            return false;
        }
        if (
            this.role === "initiator" &&
            this.state === "ready" &&
            this.readyWireSent &&
            !this.rekeyPending &&
            !this.sendPaused &&
            this.sentFramesSinceRekey >= this.rekeyAfterFrames
        ) {
            this.initiateRekey();
        }
        return true;
    }

    private flushSendQueue(): void {
        while (this.state === "ready" && !this.sendPaused && this.sendQueue.length > 0) {
            const frame = this.sendQueue.shift();
            if (!frame) {
                break;
            }
            if (!this.sendAppFrame(frame)) {
                break;
            }
        }
    }

    private encryptInner(inner: unknown): string {
        if (!this.sendKey) {
            throw new Error("Tunnel is not keyed");
        }
        const seq = this.sendSeq;
        if (!Number.isSafeInteger(seq) || seq < 0) {
            throw new Error("Frame sequence overflow");
        }
        const plaintext = encoder.encode(JSON.stringify(inner));
        const ciphertext = chacha20poly1305(this.sendKey, frameNonce(seq), frameAad(seq)).encrypt(plaintext);
        const wire = JSON.stringify({ t: "peer-enc", seq, data: base64UrlEncode(ciphertext) });
        this.sendSeq = seq + 1;
        return wire;
    }

    private createLocalHello(): PeerHelloData {
        const ephemeral = x25519.keygen();
        const nonce = randomBytes(PEER_HELLO_NONCE_BYTES);
        const hello: PeerHelloData = {
            nodeId: this.local.nodeId,
            edPub: this.local.edPublicKey,
            xPub: this.local.xPublicKey,
            ephPub: base64UrlEncode(ephemeral.publicKey),
            nonce: base64UrlEncode(nonce),
        };
        const privateKey = decodeFixed(this.local.edPrivateKey, PEER_KEY_BYTES);
        if (!privateKey) {
            throw new Error("Invalid local Ed25519 private key");
        }
        const signature = ed25519.sign(encoder.encode(helloSigningString(this.role, hello)), privateKey);
        this.localEphemeralSecretKey = new Uint8Array(ephemeral.secretKey);
        this.localHelloSignature = base64UrlEncode(signature);
        return hello;
    }

    private buildHelloWire(hello: PeerHelloData, sig: string): string {
        return JSON.stringify({
            t: "peer-hello",
            v: PEER_HELLO_VERSION,
            nodeId: hello.nodeId,
            edPub: hello.edPub,
            xPub: hello.xPub,
            ephPub: hello.ephPub,
            nonce: hello.nonce,
            sig,
        });
    }

    private deriveHandshakeKeys(): void {
        const localHello = this.localHello;
        const remoteHello = this.remoteHello;
        if (!localHello || !remoteHello) {
            throw new Error("Hello exchange incomplete");
        }
        const initiatorHello = this.role === "initiator" ? localHello : remoteHello;
        const responderHello = this.role === "initiator" ? remoteHello : localHello;
        this.transcript = buildTranscript(initiatorHello, responderHello);
        const ephemeralSecret = this.localEphemeralSecretKey;
        const staticSecret = decodeFixed(this.local.xPrivateKey, PEER_KEY_BYTES);
        if (!ephemeralSecret || !staticSecret) {
            throw new Error("Missing local key material");
        }
        const initiatorEphPub = decodeFixed(initiatorHello.ephPub, PEER_KEY_BYTES);
        const responderEphPub = decodeFixed(responderHello.ephPub, PEER_KEY_BYTES);
        const initiatorStaticPub = decodeFixed(initiatorHello.xPub, PEER_KEY_BYTES);
        const responderStaticPub = decodeFixed(responderHello.xPub, PEER_KEY_BYTES);
        if (!initiatorEphPub || !responderEphPub || !initiatorStaticPub || !responderStaticPub) {
            throw new Error("Invalid peer key material");
        }
        let dh1: Uint8Array;
        let dh2: Uint8Array;
        let dh3: Uint8Array;
        let dh4: Uint8Array;
        if (this.role === "initiator") {
            dh1 = x25519.getSharedSecret(ephemeralSecret, responderEphPub);
            dh2 = x25519.getSharedSecret(staticSecret, responderEphPub);
            dh3 = x25519.getSharedSecret(ephemeralSecret, responderStaticPub);
            dh4 = x25519.getSharedSecret(staticSecret, responderStaticPub);
        } else {
            dh1 = x25519.getSharedSecret(ephemeralSecret, initiatorEphPub);
            dh2 = x25519.getSharedSecret(ephemeralSecret, initiatorStaticPub);
            dh3 = x25519.getSharedSecret(staticSecret, initiatorEphPub);
            dh4 = x25519.getSharedSecret(staticSecret, initiatorStaticPub);
        }
        for (const shared of [dh1, dh2, dh3, dh4]) {
            if (shared.length !== PEER_KEY_BYTES || isAllZero(shared)) {
                throw new Error("Invalid shared secret");
            }
        }
        const sharedSecret = concatBytes(dh1, dh2, dh3, dh4);
        const salt = sha256(encoder.encode(this.transcript));
        const keyMaterial = hkdfSha256(sharedSecret, salt, "impila-peer-tunnel-v1", 64);
        this.keyI2R = keyMaterial.slice(0, 32);
        this.keyR2I = keyMaterial.slice(32, 64);
        this.applyDirectionKeys();
    }

    private applyDirectionKeys(): void {
        if (!this.keyI2R || !this.keyR2I) {
            return;
        }
        if (this.role === "initiator") {
            this.sendKey = this.keyI2R;
            this.recvKey = this.keyR2I;
        } else {
            this.sendKey = this.keyR2I;
            this.recvKey = this.keyI2R;
        }
    }

    private transportSend(text: string): boolean {
        if (this.state === "closed") {
            return false;
        }
        try {
            this.transport.send(text);
            return true;
        } catch {
            this.shutdown(PEER_CLOSE_CODE_INTERNAL, "transport-error", true);
            return false;
        }
    }

    private armHandshakeTimer(): void {
        this.clearHandshakeTimer();
        const timer = setTimeout(() => {
            this.handshakeTimer = undefined;
            if (this.state === "handshake" || this.state === "waiting-ready") {
                this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "handshake-timeout", true);
            }
        }, this.handshakeTimeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.handshakeTimer = timer;
    }

    private clearHandshakeTimer(): void {
        if (this.handshakeTimer !== undefined) {
            clearTimeout(this.handshakeTimer);
            this.handshakeTimer = undefined;
        }
    }

    private armRekeyTimer(): void {
        this.clearRekeyTimer();
        const timer = setTimeout(() => {
            this.rekeyTimer = undefined;
            if (this.rekeyPending && this.state === "ready") {
                this.shutdown(PEER_CLOSE_CODE_PROTOCOL_ERROR, "rekey-timeout", true);
            }
        }, this.handshakeTimeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.rekeyTimer = timer;
    }

    private clearRekeyTimer(): void {
        if (this.rekeyTimer !== undefined) {
            clearTimeout(this.rekeyTimer);
            this.rekeyTimer = undefined;
        }
    }

    private isClosed(): boolean {
        return this.state === "closed";
    }

    private shutdown(code: number, reason: string, notifyTransport: boolean): void {
        if (this.isClosed()) {
            return;
        }
        this.state = "closed";
        this.clearHandshakeTimer();
        this.clearRekeyTimer();
        this.sendQueue = [];
        this.sendPaused = false;
        this.rekeyPending = false;
        this.rekeyNewEphemeral = undefined;
        this.sendKey = undefined;
        this.recvKey = undefined;
        this.keyI2R = undefined;
        this.keyR2I = undefined;
        this.localEphemeralSecretKey = undefined;
        if (notifyTransport) {
            try {
                this.transport.close(code, reason);
            } catch {
                // Ignore transport close failures; onClose still fires.
            }
        }
        try {
            this.options.onClose({ reason, code });
        } catch {
            // Ignore callback failures; the tunnel is closed.
        }
    }
}
