import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, hkdfSync } from "node:crypto";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { generateNodeKeys, type LocalPeerIdentity, type PeerPublicIdentity } from "./crypto";
import {
    PEER_MAX_FRAME_BYTES,
    PeerTunnel,
    createMemoryTransportPair,
    type MemoryPeerTransport,
    type PeerRpcFrame,
    type PeerTunnelCloseInfo,
} from "./tunnel";

const encoder = new TextEncoder();

interface Probe {
    ready: Array<PeerPublicIdentity & { initiator: boolean }>;
    frames: PeerRpcFrame[];
    closes: PeerTunnelCloseInfo[];
}

interface WiredHarness {
    initiator: PeerTunnel;
    responder: PeerTunnel;
    initiatorTransport: MemoryPeerTransport;
    responderTransport: MemoryPeerTransport;
    initiatorIdentity: LocalPeerIdentity;
    responderIdentity: LocalPeerIdentity;
    initiatorProbe: Probe;
    responderProbe: Probe;
}

interface ManualHarness extends WiredHarness {
    cursors: { initiator: number; responder: number };
}

interface HarnessOptions {
    initiatorIdentity?: LocalPeerIdentity;
    responderIdentity?: LocalPeerIdentity;
    pinnedPeer?: PeerPublicIdentity;
    resolvePeer?: (nodeId: string) => PeerPublicIdentity | undefined;
    handshakeTimeoutMs?: number;
    rekeyAfterFrames?: number;
    autoStart?: boolean;
    wire?: boolean;
}

interface PeerHelloJson {
    t: string;
    v: number;
    nodeId: string;
    edPub: string;
    xPub: string;
    ephPub: string;
    nonce: string;
    sig: string;
}

function makeLocal(nodeId: string): LocalPeerIdentity {
    const keys = generateNodeKeys();
    return {
        nodeId,
        edPublicKey: keys.edPublicKey,
        xPublicKey: keys.xPublicKey,
        edPrivateKey: keys.edPrivateKey,
        xPrivateKey: keys.xPrivateKey,
    };
}

function publicIdentity(local: LocalPeerIdentity): PeerPublicIdentity {
    return { nodeId: local.nodeId, edPublicKey: local.edPublicKey, xPublicKey: local.xPublicKey };
}

function makeProbe(): Probe {
    return { ready: [], frames: [], closes: [] };
}

function createWired(options: HarnessOptions = {}): WiredHarness {
    const initiatorIdentity = options.initiatorIdentity ?? makeLocal("initiator-node");
    const responderIdentity = options.responderIdentity ?? makeLocal("responder-node");
    const pair = createMemoryTransportPair();
    const initiatorProbe = makeProbe();
    const responderProbe = makeProbe();
    const initiator = new PeerTunnel({
        transport: pair.a,
        local: initiatorIdentity,
        initiator: { peer: options.pinnedPeer ?? publicIdentity(responderIdentity) },
        onReady: (peer) => initiatorProbe.ready.push(peer),
        onFrame: (frame) => initiatorProbe.frames.push(frame),
        onClose: (info) => initiatorProbe.closes.push(info),
        handshakeTimeoutMs: options.handshakeTimeoutMs ?? 1000,
        rekeyAfterFrames: options.rekeyAfterFrames,
    });
    const resolvePeer =
        options.resolvePeer ?? ((nodeId: string) => (nodeId === initiatorIdentity.nodeId ? publicIdentity(initiatorIdentity) : undefined));
    const responder = new PeerTunnel({
        transport: pair.b,
        local: responderIdentity,
        responder: { resolvePeer },
        onReady: (peer) => responderProbe.ready.push(peer),
        onFrame: (frame) => responderProbe.frames.push(frame),
        onClose: (info) => responderProbe.closes.push(info),
        handshakeTimeoutMs: options.handshakeTimeoutMs ?? 1000,
        rekeyAfterFrames: options.rekeyAfterFrames,
    });
    if (options.wire !== false) {
        Object.assign(pair.a, { onmessage: (raw: unknown) => initiator.handleMessage(raw) });
        Object.assign(pair.b, { onmessage: (raw: unknown) => responder.handleMessage(raw) });
    }
    if (options.autoStart !== false) {
        responder.start();
        initiator.start();
    }
    return {
        initiator,
        responder,
        initiatorTransport: pair.a,
        responderTransport: pair.b,
        initiatorIdentity,
        responderIdentity,
        initiatorProbe,
        responderProbe,
    };
}

function createManual(options: HarnessOptions = {}): ManualHarness {
    return { ...createWired({ ...options, autoStart: false, wire: false }), cursors: { initiator: 0, responder: 0 } };
}

function pump(h: ManualHarness): void {
    let guard = 0;
    while (h.cursors.initiator < h.initiatorTransport.sent.length || h.cursors.responder < h.responderTransport.sent.length) {
        if (++guard > 1000) {
            throw new Error("manual transport pump did not settle");
        }
        while (h.cursors.initiator < h.initiatorTransport.sent.length) {
            const raw = h.initiatorTransport.sent[h.cursors.initiator++];
            h.responder.handleMessage(raw);
        }
        while (h.cursors.responder < h.responderTransport.sent.length) {
            const raw = h.responderTransport.sent[h.cursors.responder++];
            h.initiator.handleMessage(raw);
        }
    }
}

function resetWire(h: ManualHarness): void {
    h.initiatorTransport.sent.length = 0;
    h.responderTransport.sent.length = 0;
    h.cursors.initiator = 0;
    h.cursors.responder = 0;
}

function readyManual(options: HarnessOptions = {}): ManualHarness {
    const h = createManual(options);
    h.responder.start();
    h.initiator.start();
    pump(h);
    return h;
}

function internals<T>(tunnel: PeerTunnel): T {
    return tunnel as unknown as T;
}

function decode(value: string): Uint8Array {
    return new Uint8Array(Buffer.from(value, "base64url"));
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
    return new Uint8Array(Buffer.concat(parts));
}

function tableNonce(seq: number): Uint8Array {
    const nonce = new Uint8Array(12);
    new DataView(nonce.buffer).setBigUint64(4, BigInt(seq), false);
    return nonce;
}

function tableAad(seq: number): Uint8Array {
    return encoder.encode("impila-peer-frame-v1|" + String(seq));
}

function decryptWireFrame(key: Uint8Array, wireText: string): { seq: number; inner: PeerRpcFrame } {
    const outer = JSON.parse(wireText) as { t: string; seq: number; data: string };
    expect(outer.t).toBe("peer-enc");
    const ciphertext = decode(outer.data);
    const plaintext = chacha20poly1305(key, tableNonce(outer.seq), tableAad(outer.seq)).decrypt(ciphertext);
    return { seq: outer.seq, inner: JSON.parse(Buffer.from(plaintext).toString("utf8")) as PeerRpcFrame };
}

function encryptWireFrame(key: Uint8Array, seq: number, inner: unknown): string {
    const plaintext = encoder.encode(JSON.stringify(inner));
    const ciphertext = chacha20poly1305(key, tableNonce(seq), tableAad(seq)).encrypt(plaintext);
    return JSON.stringify({
        t: "peer-enc",
        seq,
        data: Buffer.from(ciphertext).toString("base64url"),
    });
}

function deriveKeysForTest(
    h: ManualHarness,
    helloA: PeerHelloJson,
    helloB: PeerHelloJson,
): { keyI2R: Uint8Array; keyR2I: Uint8Array; transcript: string } {
    const transcript = [
        "impila-peer-tunnel-v1",
        "1",
        helloA.nodeId,
        helloA.edPub,
        helloA.xPub,
        helloA.ephPub,
        helloA.nonce,
        helloB.nodeId,
        helloB.edPub,
        helloB.xPub,
        helloB.ephPub,
        helloB.nonce,
    ].join("|");
    const ephI = internals<{ localEphemeralSecretKey?: Uint8Array }>(h.initiator).localEphemeralSecretKey;
    const ephR = internals<{ localEphemeralSecretKey?: Uint8Array }>(h.responder).localEphemeralSecretKey;
    if (!ephI || !ephR) {
        throw new Error("missing ephemeral secrets");
    }
    const initiatorDh = [
        x25519.getSharedSecret(ephI, decode(helloB.ephPub)),
        x25519.getSharedSecret(decode(h.initiatorIdentity.xPrivateKey), decode(helloB.ephPub)),
        x25519.getSharedSecret(ephI, decode(helloB.xPub)),
        x25519.getSharedSecret(decode(h.initiatorIdentity.xPrivateKey), decode(helloB.xPub)),
    ];
    const responderDh = [
        x25519.getSharedSecret(ephR, decode(helloA.ephPub)),
        x25519.getSharedSecret(ephR, decode(helloA.xPub)),
        x25519.getSharedSecret(decode(h.responderIdentity.xPrivateKey), decode(helloA.ephPub)),
        x25519.getSharedSecret(decode(h.responderIdentity.xPrivateKey), decode(helloA.xPub)),
    ];
    for (let index = 0; index < 4; index++) {
        expect(Buffer.from(initiatorDh[index]).equals(Buffer.from(responderDh[index]))).toBe(true);
    }
    const shared = concatBytes(...initiatorDh);
    const salt = createHash("sha256").update(transcript, "utf8").digest();
    const keyMaterial = new Uint8Array(hkdfSync("sha256", shared, salt, Buffer.from("impila-peer-tunnel-v1", "utf8"), 64));
    return { keyI2R: keyMaterial.slice(0, 32), keyR2I: keyMaterial.slice(32, 64), transcript };
}

afterEach(() => {
    vi.useRealTimers();
});

describe("PeerTunnel handshake", () => {
    it("completes a mutual handshake and fires onReady once per side with the initiator flag", () => {
        const h = createWired();
        expect(h.initiator.role).toBe("initiator");
        expect(h.responder.role).toBe("responder");
        expect(h.initiator.isReady()).toBe(true);
        expect(h.responder.isReady()).toBe(true);
        expect(h.initiatorProbe.ready).toEqual([{ ...publicIdentity(h.responderIdentity), initiator: true }]);
        expect(h.responderProbe.ready).toEqual([{ ...publicIdentity(h.initiatorIdentity), initiator: false }]);
        expect(h.initiatorProbe.closes).toEqual([]);
        expect(h.responderProbe.closes).toEqual([]);
        expect(h.initiator.peer).toEqual(publicIdentity(h.responderIdentity));
        expect(h.responder.peer).toEqual(publicIdentity(h.initiatorIdentity));
        expect(h.initiator.rekeyCount).toBe(0);
        expect(h.responder.rekeyCount).toBe(0);
        // Wire format: plaintext hello frames, then encrypted ready frames with seq 0.
        const initiatorHello = JSON.parse(h.initiatorTransport.sent[0]) as PeerHelloJson;
        const initiatorReady = JSON.parse(h.initiatorTransport.sent[1]) as { t: string; seq: number; data: string };
        const responderHello = JSON.parse(h.responderTransport.sent[0]) as PeerHelloJson;
        const responderReady = JSON.parse(h.responderTransport.sent[1]) as { t: string; seq: number; data: string };
        expect(initiatorHello).toMatchObject({ t: "peer-hello", v: 1, nodeId: h.initiatorIdentity.nodeId });
        expect(responderHello).toMatchObject({ t: "peer-hello", v: 1, nodeId: h.responderIdentity.nodeId });
        expect(decode(initiatorHello.ephPub)).toHaveLength(32);
        expect(decode(initiatorHello.nonce)).toHaveLength(16);
        expect(decode(initiatorHello.sig)).toHaveLength(64);
        expect(responderHello.ephPub).not.toBe(initiatorHello.ephPub);
        expect(initiatorReady).toMatchObject({ t: "peer-enc", seq: 0 });
        expect(responderReady).toMatchObject({ t: "peer-enc", seq: 0 });
        expect(initiatorReady.data).toMatch(/^[A-Za-z0-9_-]+$/);
        // start() is idempotent and ready never fires twice.
        h.initiator.start();
        h.responder.start();
        expect(h.initiatorProbe.ready).toHaveLength(1);
        expect(h.responderProbe.ready).toHaveLength(1);
    });

    it("matches the documented hello signatures, transcript and key schedule", () => {
        const h = readyManual();
        const helloA = JSON.parse(h.initiatorTransport.sent[0]) as PeerHelloJson;
        const helloB = JSON.parse(h.responderTransport.sent[0]) as PeerHelloJson;
        const initiatorSigned = `impila-peer-hello-v1|initiator|${helloA.nodeId}|${helloA.edPub}|${helloA.xPub}|${helloA.ephPub}|${helloA.nonce}`;
        expect(ed25519.verify(decode(helloA.sig), encoder.encode(initiatorSigned), decode(h.initiatorIdentity.edPublicKey))).toBe(true);
        const responderSigned = `impila-peer-hello-v1|responder|${helloB.nodeId}|${helloB.edPub}|${helloB.xPub}|${helloB.ephPub}|${helloB.nonce}`;
        expect(ed25519.verify(decode(helloB.sig), encoder.encode(responderSigned), decode(h.responderIdentity.edPublicKey))).toBe(true);
        const keys = deriveKeysForTest(h, helloA, helloB);
        expect(decryptWireFrame(keys.keyI2R, h.initiatorTransport.sent[1])).toEqual({ seq: 0, inner: { t: "ready" } });
        expect(decryptWireFrame(keys.keyR2I, h.responderTransport.sent[1])).toEqual({ seq: 0, inner: { t: "ready" } });
        expect(h.initiator.sendFrame({ t: "ping", id: 7 })).toBe(true);
        expect(decryptWireFrame(keys.keyI2R, h.initiatorTransport.sent[2])).toEqual({ seq: 1, inner: { t: "ping", id: 7 } });
    });
});

describe("PeerTunnel encrypted frames", () => {
    it("round-trips application frames both ways without leaking plaintext on the wire", () => {
        const h = createWired();
        h.initiatorTransport.sent.length = 0;
        h.responderTransport.sent.length = 0;
        const outward: PeerRpcFrame = {
            t: "call",
            id: "call-1",
            event: "deployStack",
            args: [{ name: "secret-stack", compose: "SECRET_COMPOSE_BODY_42" }],
        };
        expect(h.initiator.sendFrame(outward)).toBe(true);
        expect(h.responderProbe.frames).toEqual([outward]);
        const back: PeerRpcFrame = { t: "ack", id: "call-1", args: [{ ok: true, token: "ACK_SECRET_PAYLOAD" }] };
        expect(h.responder.sendFrame(back)).toBe(true);
        expect(h.initiatorProbe.frames).toEqual([back]);
        for (const wire of [...h.initiatorTransport.sent, ...h.responderTransport.sent]) {
            expect(wire).not.toContain("secret-stack");
            expect(wire).not.toContain("SECRET_COMPOSE_BODY_42");
            expect(wire).not.toContain("deployStack");
            expect(wire).not.toContain("ACK_SECRET_PAYLOAD");
            expect(wire).not.toContain("call-1");
        }
        const outer = JSON.parse(h.initiatorTransport.sent[0]) as { t: string; seq: number; data: string };
        expect(outer).toMatchObject({ t: "peer-enc", seq: 1 });
        expect(outer.data).toMatch(/^[A-Za-z0-9_-]+$/);
        const responderOuter = JSON.parse(h.responderTransport.sent[0]) as { t: string; seq: number };
        expect(responderOuter).toMatchObject({ t: "peer-enc", seq: 1 });
        expect(h.initiator.stats.framesSent).toBe(1);
        expect(h.initiator.stats.framesReceived).toBe(1);
        expect(h.responder.stats.framesSent).toBe(1);
        expect(h.responder.stats.framesReceived).toBe(1);
    });

    it("accepts Uint8Array and ArrayBuffer wire frames", () => {
        const h = readyManual();
        resetWire(h);
        expect(h.initiator.sendFrame({ t: "ping", id: 1 })).toBe(true);
        h.responder.handleMessage(encoder.encode(h.initiatorTransport.sent[0]));
        expect(h.initiator.sendFrame({ t: "ping", id: 2 })).toBe(true);
        const buffer = Buffer.from(h.initiatorTransport.sent[1], "utf8");
        const arrayBuffer = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
        h.responder.handleMessage(arrayBuffer);
        expect(h.responderProbe.frames).toEqual([
            { t: "ping", id: 1 },
            { t: "ping", id: 2 },
        ]);
        expect(h.responderProbe.closes).toEqual([]);
    });

    it("rejects tampered ciphertext with 1002 decrypt-failed", () => {
        const h = readyManual();
        resetWire(h);
        expect(h.initiator.sendFrame({ t: "ping", id: 1 })).toBe(true);
        const outer = JSON.parse(h.initiatorTransport.sent[0]) as { t: string; seq: number; data: string };
        const bytes = Buffer.from(outer.data, "base64url");
        bytes[0] ^= 0x01;
        const tampered = JSON.stringify({ ...outer, data: bytes.toString("base64url") });
        expect(() => h.responder.handleMessage(tampered)).not.toThrow();
        expect(h.responderProbe.frames).toEqual([]);
        expect(h.responderProbe.closes).toEqual([{ reason: "decrypt-failed", code: 1002 }]);
        expect(h.responder.isReady()).toBe(false);
        h.responder.handleMessage(tampered);
        expect(h.responderProbe.closes).toHaveLength(1);
    });

    it("rejects replayed and old sequence numbers with 1002 replay", () => {
        const h = readyManual();
        resetWire(h);
        expect(h.initiator.sendFrame({ t: "ping", id: 1 })).toBe(true);
        const firstWire = h.initiatorTransport.sent[0];
        pump(h);
        expect(h.responderProbe.frames).toEqual([{ t: "ping", id: 1 }]);
        h.responder.handleMessage(firstWire);
        expect(h.responderProbe.frames).toEqual([{ t: "ping", id: 1 }]);
        expect(h.responderProbe.closes).toEqual([{ reason: "replay", code: 1002 }]);
    });

    it("rejects out-of-order sequence numbers with 1002 replay", () => {
        const h = readyManual();
        resetWire(h);
        expect(h.initiator.sendFrame({ t: "ping", id: 1 })).toBe(true);
        expect(h.initiator.sendFrame({ t: "ping", id: 2 })).toBe(true);
        h.responder.handleMessage(h.initiatorTransport.sent[1]);
        expect(h.responderProbe.frames).toEqual([]);
        expect(h.responderProbe.closes).toEqual([{ reason: "replay", code: 1002 }]);
    });

    it("rejects application frames received before ready", () => {
        const h = createManual();
        h.responder.start();
        h.initiator.start();
        const helloA = JSON.parse(h.initiatorTransport.sent[0]) as PeerHelloJson;
        h.responder.handleMessage(h.initiatorTransport.sent[0]);
        const helloB = JSON.parse(h.responderTransport.sent[0]) as PeerHelloJson;
        const keys = deriveKeysForTest(h, helloA, helloB);
        const forged = encryptWireFrame(keys.keyI2R, 0, { t: "call", id: "early" });
        h.responder.handleMessage(forged);
        expect(h.responderProbe.frames).toEqual([]);
        expect(h.responderProbe.closes).toEqual([{ reason: "unexpected-frame", code: 1002 }]);
        h.initiator.close();
    });

    it("closes 1009 when decoded inbound data exceeds the frame size cap", () => {
        const h = readyManual();
        resetWire(h);
        const oversized = Buffer.alloc(PEER_MAX_FRAME_BYTES + 1).toString("base64url");
        const wire = JSON.stringify({ t: "peer-enc", seq: 1, data: oversized });
        expect(() => h.responder.handleMessage(wire)).not.toThrow();
        expect(h.responderProbe.frames).toEqual([]);
        expect(h.responderProbe.closes).toEqual([{ reason: "frame-too-large", code: 1009 }]);
        expect(h.responderTransport.closedInfo).toEqual({ code: 1009, reason: "frame-too-large" });
    });
});

describe("PeerTunnel handshake rejections", () => {
    it("rejects unknown nodeId with 1008", () => {
        const responderSide = createWired({ resolvePeer: () => undefined });
        expect(responderSide.responderProbe.closes).toEqual([{ reason: "unknown-peer", code: 1008 }]);
        expect(responderSide.responderProbe.ready).toEqual([]);
        expect(responderSide.responder.isReady()).toBe(false);
        expect(responderSide.responderTransport.closedInfo).toEqual({ code: 1008, reason: "unknown-peer" });
        responderSide.initiator.close();

        const initiatorIdentity = makeLocal("initiator-node");
        const responderIdentity = makeLocal("responder-node");
        const otherIdentity = makeLocal("other-node");
        const initiatorSide = createWired({
            initiatorIdentity,
            responderIdentity,
            pinnedPeer: publicIdentity(otherIdentity),
        });
        expect(initiatorSide.initiatorProbe.closes).toEqual([{ reason: "unknown-peer", code: 1008 }]);
        expect(initiatorSide.initiator.isReady()).toBe(false);
        initiatorSide.responder.close();
    });

    it("rejects mismatched pinned static keys with 1008 identity-mismatch", () => {
        const initiatorIdentity = makeLocal("initiator-node");
        const responderIdentity = makeLocal("responder-node");
        const otherIdentity = makeLocal("other-node");
        const initiatorPinnedBad = createWired({
            initiatorIdentity,
            responderIdentity,
            pinnedPeer: { ...publicIdentity(responderIdentity), xPublicKey: otherIdentity.xPublicKey },
        });
        expect(initiatorPinnedBad.initiatorProbe.closes).toEqual([{ reason: "identity-mismatch", code: 1008 }]);
        initiatorPinnedBad.responder.close();

        const responderPinnedBad = createWired({
            initiatorIdentity,
            responderIdentity,
            resolvePeer: (nodeId) =>
                nodeId === initiatorIdentity.nodeId
                    ? { ...publicIdentity(initiatorIdentity), edPublicKey: otherIdentity.edPublicKey }
                    : undefined,
        });
        expect(responderPinnedBad.responderProbe.closes).toEqual([{ reason: "identity-mismatch", code: 1008 }]);
        responderPinnedBad.initiator.close();
    });

    it("rejects a bad hello signature with 1008 bad-signature", () => {
        const h = createManual();
        h.responder.start();
        h.initiator.start();
        const hello = JSON.parse(h.initiatorTransport.sent[0]) as PeerHelloJson;
        const signature = Buffer.from(hello.sig, "base64url");
        signature[0] ^= 0xff;
        h.responder.handleMessage(JSON.stringify({ ...hello, sig: signature.toString("base64url") }));
        expect(h.responderProbe.closes).toEqual([{ reason: "bad-signature", code: 1008 }]);
        expect(h.responderProbe.ready).toEqual([]);
        h.initiator.close();
    });

    it("rejects a peer hello claiming our own nodeId with 1008 self-peer", () => {
        const h = createWired({
            initiatorIdentity: makeLocal("same-node"),
            responderIdentity: makeLocal("same-node"),
        });
        expect(h.responderProbe.closes).toEqual([{ reason: "self-peer", code: 1008 }]);
        expect(h.responderProbe.ready).toEqual([]);
        h.initiator.close();
    });

    it("rejects malformed hellos with 1002 bad-hello", () => {
        const seed = createManual();
        seed.responder.start();
        seed.initiator.start();
        const valid = JSON.parse(seed.initiatorTransport.sent[0]) as PeerHelloJson;
        seed.initiator.close();
        seed.responder.close();
        const variants: Array<Record<string, unknown>> = [
            { ...valid, v: 2 },
            { ...valid, edPub: "AAAA" },
            { ...valid, ephPub: "not+base64url" },
            { ...valid, nonce: Buffer.alloc(8).toString("base64url") },
            { ...valid, sig: "AAAA" },
            { ...valid, nodeId: "" },
        ];
        for (const variant of variants) {
            const attempt = createManual();
            attempt.responder.start();
            attempt.responder.handleMessage(JSON.stringify(variant));
            expect(attempt.responderProbe.closes).toEqual([{ reason: "bad-hello", code: 1002 }]);
            expect(attempt.responderProbe.ready).toEqual([]);
        }
    });
});

describe("PeerTunnel timeouts and malformed input", () => {
    it("times out an unanswered handshake with 1002 handshake-timeout", () => {
        vi.useFakeTimers();
        const responderSide = createManual({ handshakeTimeoutMs: 50 });
        responderSide.responder.start();
        vi.advanceTimersByTime(60);
        expect(responderSide.responderProbe.closes).toEqual([{ reason: "handshake-timeout", code: 1002 }]);
        expect(responderSide.responderTransport.closedInfo).toEqual({ code: 1002, reason: "handshake-timeout" });
        expect(responderSide.responderProbe.ready).toEqual([]);
        responderSide.responder.close();
        expect(responderSide.responderProbe.closes).toHaveLength(1);

        const initiatorSide = createManual({ handshakeTimeoutMs: 50 });
        initiatorSide.initiator.start();
        vi.advanceTimersByTime(60);
        expect(initiatorSide.initiatorProbe.closes).toEqual([{ reason: "handshake-timeout", code: 1002 }]);
        expect(initiatorSide.initiator.isReady()).toBe(false);
    });

    it("clears the handshake timer once ready", () => {
        vi.useFakeTimers();
        const h = createManual({ handshakeTimeoutMs: 20 });
        h.responder.start();
        h.initiator.start();
        pump(h);
        expect(h.initiator.isReady()).toBe(true);
        expect(h.responder.isReady()).toBe(true);
        vi.advanceTimersByTime(1000);
        expect(h.initiatorProbe.closes).toEqual([]);
        expect(h.responderProbe.closes).toEqual([]);
    });

    it("never throws on malformed input and fires onClose once", () => {
        const cases: unknown[] = [
            null,
            undefined,
            42,
            {},
            [],
            "not json",
            "{",
            new Uint8Array([0xff, 0xfe]),
            JSON.stringify({ t: 5 }),
            JSON.stringify({ t: "peer-enc", seq: 0, data: "AAAA" }),
        ];
        for (const raw of cases) {
            const h = createManual();
            h.responder.start();
            expect(() => h.responder.handleMessage(raw)).not.toThrow();
            expect(h.responderProbe.closes).toHaveLength(1);
            expect(h.responderProbe.closes[0].code).toBe(1002);
            expect(h.responderProbe.ready).toEqual([]);
            h.responder.handleMessage(raw);
            expect(h.responderProbe.closes).toHaveLength(1);
        }
    });

    it("closes 1002 on unknown wire frame types", () => {
        const h = createManual();
        h.responder.start();
        expect(() => h.responder.handleMessage(JSON.stringify({ t: "bogus" }))).not.toThrow();
        expect(h.responderProbe.closes).toEqual([{ reason: "unknown-frame", code: 1002 }]);
    });

    it("returns false from sendFrame before ready and after close", () => {
        const h = createManual();
        expect(h.initiator.sendFrame({ t: "ping", id: 1 })).toBe(false);
        expect(h.responder.sendFrame({ t: "ping", id: 1 })).toBe(false);
        h.responder.start();
        h.initiator.start();
        expect(h.initiator.sendFrame({ t: "ping", id: 1 })).toBe(false);
        pump(h);
        expect(h.initiator.sendFrame({ t: "ping", id: 1 })).toBe(true);
        h.initiator.close();
        expect(h.initiator.sendFrame({ t: "ping", id: 2 })).toBe(false);
        expect(h.initiator.sendFrame({} as PeerRpcFrame)).toBe(false);
    });
});

describe("PeerTunnel rekey", () => {
    it("rekeys automatically after N sent frames, resets sequences and keeps exchanging frames", () => {
        const h = createWired({ rekeyAfterFrames: 2 });
        h.initiatorTransport.sent.length = 0;
        h.responderTransport.sent.length = 0;
        expect(h.initiator.sendFrame({ t: "ping", id: 1 })).toBe(true);
        expect(h.initiator.rekeyCount).toBe(0);
        expect(h.initiator.sendFrame({ t: "ping", id: 2 })).toBe(true);
        expect(h.initiator.rekeyCount).toBe(1);
        expect(h.responder.rekeyCount).toBe(1);
        expect(h.initiatorProbe.ready).toHaveLength(1);
        expect(h.responderProbe.ready).toHaveLength(1);
        expect(h.initiator.isReady()).toBe(true);
        expect(h.responder.isReady()).toBe(true);
        expect(h.responderProbe.frames).toEqual([
            { t: "ping", id: 1 },
            { t: "ping", id: 2 },
        ]);
        expect(h.responder.sendFrame({ t: "pong", id: 2 })).toBe(true);
        expect(h.initiator.sendFrame({ t: "ping", id: 3 })).toBe(true);
        expect(h.initiatorProbe.frames).toEqual([{ t: "pong", id: 2 }]);
        expect(h.responderProbe.frames).toEqual([
            { t: "ping", id: 1 },
            { t: "ping", id: 2 },
            { t: "ping", id: 3 },
        ]);
        const initiatorSeq = h.initiatorTransport.sent.map((wire) => (JSON.parse(wire) as { seq: number }).seq);
        const responderSeq = h.responderTransport.sent.map((wire) => (JSON.parse(wire) as { seq: number }).seq);
        // ready consumed seq 0 before the reset; app frames 1,2; rekey control 3; post-rekey app frame 0.
        expect(initiatorSeq).toEqual([1, 2, 3, 0]);
        // responder ready consumed seq 0; rekey-reply under old key is 1; post-rekey app frame 0.
        expect(responderSeq).toEqual([1, 0]);
        expect(h.initiator.stats).toEqual({ framesSent: 3, framesReceived: 1, rekeyCount: 1, sendSequence: 1, receiveSequence: 1 });
        expect(h.responder.stats).toEqual({ framesSent: 1, framesReceived: 3, rekeyCount: 1, sendSequence: 1, receiveSequence: 1 });
        // A second rekey is allowed and keeps working.
        expect(h.initiator.sendFrame({ t: "ping", id: 4 })).toBe(true);
        expect(h.initiator.rekeyCount).toBe(2);
        expect(h.responder.rekeyCount).toBe(2);
        expect(h.responder.sendFrame({ t: "pong", id: 4 })).toBe(true);
        expect(h.initiatorProbe.frames).toEqual([
            { t: "pong", id: 2 },
            { t: "pong", id: 4 },
        ]);
        expect(h.responderProbe.frames).toEqual([
            { t: "ping", id: 1 },
            { t: "ping", id: 2 },
            { t: "ping", id: 3 },
            { t: "ping", id: 4 },
        ]);
        expect(h.initiatorProbe.closes).toEqual([]);
        expect(h.responderProbe.closes).toEqual([]);
    });

    it("supports the initiator requestRekey hook and ignores it on the responder", () => {
        const h = createWired();
        h.initiatorTransport.sent.length = 0;
        h.responderTransport.sent.length = 0;
        h.responder.requestRekey();
        expect(h.initiator.rekeyCount).toBe(0);
        expect(h.responder.rekeyCount).toBe(0);
        h.initiator.requestRekey();
        expect(h.initiator.rekeyCount).toBe(1);
        expect(h.responder.rekeyCount).toBe(1);
        expect(h.initiator.isReady()).toBe(true);
        expect(h.responder.isReady()).toBe(true);
        expect(h.initiatorTransport.sent.map((wire) => (JSON.parse(wire) as { seq: number }).seq)).toEqual([1]);
        expect(h.responderTransport.sent.map((wire) => (JSON.parse(wire) as { seq: number }).seq)).toEqual([1]);
        expect(h.initiator.sendFrame({ t: "ping", id: 1 })).toBe(true);
        expect(h.responderProbe.frames).toEqual([{ t: "ping", id: 1 }]);
        expect(h.initiatorTransport.sent.map((wire) => (JSON.parse(wire) as { seq: number }).seq)).toEqual([1, 0]);
        expect(h.initiatorProbe.ready).toHaveLength(1);
        expect(h.responderProbe.ready).toHaveLength(1);
    });

    it("matches the documented rekey key schedule and reset sequences", () => {
        const h = readyManual({ rekeyAfterFrames: 2 });
        const helloA = JSON.parse(h.initiatorTransport.sent[0]) as PeerHelloJson;
        const helloB = JSON.parse(h.responderTransport.sent[0]) as PeerHelloJson;
        const keys = deriveKeysForTest(h, helloA, helloB);
        expect(h.initiator.sendFrame({ t: "ping", id: 1 })).toBe(true);
        expect(h.initiator.sendFrame({ t: "ping", id: 2 })).toBe(true);
        const pending = internals<{ rekeyNewEphemeral?: { secretKey: Uint8Array; publicKey: Uint8Array } }>(h.initiator).rekeyNewEphemeral;
        expect(pending).toBeDefined();
        const rekeyDecoded = decryptWireFrame(keys.keyI2R, h.initiatorTransport.sent[4]);
        expect(rekeyDecoded.seq).toBe(3);
        expect(rekeyDecoded.inner).toEqual({
            t: "rekey",
            ephPub: Buffer.from(pending!.publicKey).toString("base64url"),
        });
        pump(h);
        expect(h.initiator.rekeyCount).toBe(1);
        expect(h.responder.rekeyCount).toBe(1);
        expect(h.initiator.isReady()).toBe(true);
        expect(h.responder.isReady()).toBe(true);
        const replyDecoded = decryptWireFrame(keys.keyR2I, h.responderTransport.sent[2]);
        expect(replyDecoded.seq).toBe(1);
        expect(replyDecoded.inner.t).toBe("rekey-reply");
        const newResponderEphemeral = decode(replyDecoded.inner.ephPub as string);
        const dhNew = x25519.getSharedSecret(pending!.secretKey, newResponderEphemeral);
        const newShared = concatBytes(dhNew, keys.keyI2R, keys.keyR2I);
        const salt = createHash("sha256")
            .update(keys.transcript + "|rekey|1", "utf8")
            .digest();
        const material = new Uint8Array(hkdfSync("sha256", newShared, salt, Buffer.from("impila-peer-rekey-v1", "utf8"), 64));
        const newI2R = material.slice(0, 32);
        const newR2I = material.slice(32, 64);
        expect(h.initiator.sendFrame({ t: "ping", id: 3 })).toBe(true);
        expect(decryptWireFrame(newI2R, h.initiatorTransport.sent[5])).toEqual({ seq: 0, inner: { t: "ping", id: 3 } });
        expect(h.responder.sendFrame({ t: "pong", id: 3 })).toBe(true);
        expect(decryptWireFrame(newR2I, h.responderTransport.sent[3])).toEqual({ seq: 0, inner: { t: "pong", id: 3 } });
        pump(h);
        expect(h.responderProbe.frames).toEqual([
            { t: "ping", id: 1 },
            { t: "ping", id: 2 },
            { t: "ping", id: 3 },
        ]);
        expect(h.initiatorProbe.frames).toEqual([{ t: "pong", id: 3 }]);
        expect(h.initiatorProbe.ready).toHaveLength(1);
        expect(h.responderProbe.ready).toHaveLength(1);
    });

    it("times out a pending rekey with 1002 rekey-timeout and clears the timer on reply", () => {
        vi.useFakeTimers();
        const ignored = readyManual({ handshakeTimeoutMs: 50 });
        ignored.initiator.requestRekey();
        expect(ignored.initiator.rekeyCount).toBe(1);
        expect(ignored.initiatorProbe.closes).toEqual([]);
        vi.advanceTimersByTime(49);
        expect(ignored.initiatorProbe.closes).toEqual([]);
        vi.advanceTimersByTime(1);
        expect(ignored.initiatorProbe.closes).toEqual([{ reason: "rekey-timeout", code: 1002 }]);
        expect(ignored.initiatorTransport.closedInfo).toEqual({ code: 1002, reason: "rekey-timeout" });
        expect(ignored.initiator.isReady()).toBe(false);
        expect(ignored.initiator.sendFrame({ t: "ping", id: 1 })).toBe(false);
        expect(ignored.responder.isReady()).toBe(true);
        ignored.initiator.handleMessage("late frame");
        expect(ignored.initiatorProbe.closes).toHaveLength(1);
        ignored.responder.close();

        const replied = createWired({ handshakeTimeoutMs: 50 });
        replied.initiator.requestRekey();
        expect(replied.initiator.rekeyCount).toBe(1);
        expect(replied.responder.rekeyCount).toBe(1);
        expect(replied.initiator.isReady()).toBe(true);
        vi.advanceTimersByTime(1000);
        expect(replied.initiatorProbe.closes).toEqual([]);
        expect(replied.responderProbe.closes).toEqual([]);
        expect(replied.initiator.sendFrame({ t: "ping", id: 2 })).toBe(true);
        expect(replied.responderProbe.frames).toEqual([{ t: "ping", id: 2 }]);
    });
});

describe("PeerTunnel close", () => {
    it("fires onClose exactly once on local close, including before ready", () => {
        const h = createManual();
        h.responder.start();
        h.responder.close(1000, "bye");
        expect(h.responderProbe.closes).toEqual([{ reason: "bye", code: 1000 }]);
        expect(h.responderTransport.closedInfo).toEqual({ code: 1000, reason: "bye" });
        h.responder.close();
        h.responder.close(1002, "again");
        h.responder.handleMessage("garbage");
        expect(h.responderProbe.closes).toHaveLength(1);
        expect(h.responder.isReady()).toBe(false);
        expect(h.responder.sendFrame({ t: "ping" })).toBe(false);
    });

    it("uses default close code/reason and still fires once after a protocol error", () => {
        const h = createWired();
        h.initiator.close();
        expect(h.initiatorProbe.closes).toEqual([{ reason: "closed", code: 1000 }]);
        expect(h.initiatorTransport.closedInfo).toEqual({ code: 1000, reason: "closed" });
        h.initiator.close(1001, "second");
        expect(h.initiatorProbe.closes).toHaveLength(1);

        const failed = readyManual();
        resetWire(failed);
        failed.responder.handleMessage("not json");
        expect(failed.responderProbe.closes).toEqual([{ reason: "bad-frame", code: 1002 }]);
        failed.responder.close(1000, "late");
        expect(failed.responderProbe.closes).toHaveLength(1);
    });
});
