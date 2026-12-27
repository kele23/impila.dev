import { callbackError, checkLogin, ValidationError } from "../../util";
import type { RpcHandler } from "../context";
import { API_SCOPES, type ApiScope } from "../../services/api-tokens";
import { normalizeBaseUrl } from "../../services/node-identity";
import { PairingError } from "../../services/pairing";
import { filterPeerListForUser } from "../../services/peers";

function asObject(value: unknown): Record<string, unknown> {
    if (value === undefined || value === null) {
        return {};
    }
    if (typeof value !== "object" || Array.isArray(value)) {
        throw new ValidationError("Request data must be an object");
    }
    return value as Record<string, unknown>;
}

function validateName(value: unknown, field: string): string {
    if (typeof value !== "string") {
        throw new ValidationError(field + " must be a string");
    }
    const trimmed = value.trim();
    if (trimmed.length === 0 || trimmed.length > 64) {
        throw new ValidationError(field + " must be between 1 and 64 characters");
    }
    return trimmed;
}

function validateScopesInput(value: unknown): ApiScope[] | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (!Array.isArray(value)) {
        throw new ValidationError("Scopes must be an array of read, write, admin");
    }
    for (const scope of value) {
        if (typeof scope !== "string" || !API_SCOPES.includes(scope as ApiScope)) {
            throw new ValidationError("Unknown scope: " + String(scope));
        }
    }
    return value as ApiScope[];
}

function requireBaseUrl(raw: string, field: string): string {
    try {
        return normalizeBaseUrl(raw);
    } catch {
        throw new ValidationError(field + " must be a valid http or https URL");
    }
}

function pairingErrorMessage(error: PairingError): string {
    switch (error.code) {
        case "invalid_invite":
            return "Invalid or expired pairing code";
        case "unreachable":
            return "Unable to reach the peer node";
        case "rate_limited":
            return "Too many pairing attempts. Try again later.";
        default:
            return "Pairing failed";
    }
}

const peerList: RpcHandler = async (ctx, _args, reply) => {
    try {
        checkLogin(ctx.session);
        reply({
            ok: true,
            ...filterPeerListForUser(ctx.runtime.peerManager.listPayload(), ctx.runtime.authz, ctx.session.userID),
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const discoveredNodes: RpcHandler = async (ctx, _args, reply) => {
    try {
        ctx.runtime.authz.requireAdmin(ctx.session.userID);
        reply({ ok: true, discovered: ctx.runtime.discovery.listDiscovered() });
    } catch (e) {
        callbackError(e, reply);
    }
};

const createPeerInvite: RpcHandler = async (ctx, args, reply) => {
    try {
        ctx.runtime.authz.requireAdmin(ctx.session.userID);
        const data = asObject(args[0]);
        const scopes = validateScopesInput(data.scopes);
        let baseUrl: string;
        if (data.baseUrl === undefined || data.baseUrl === null || data.baseUrl === "") {
            const local = ctx.runtime.nodeIdentity.getLocalInfo();
            if (!local.url) {
                throw new ValidationError("Node URL is required to create an invite");
            }
            baseUrl = local.url;
        } else if (typeof data.baseUrl === "string") {
            baseUrl = data.baseUrl;
        } else {
            throw new ValidationError("Base URL must be a string");
        }
        const normalizedBaseUrl = requireBaseUrl(baseUrl, "Base URL");
        const invite = await ctx.runtime.pairing.createInvite({ baseUrl: normalizedBaseUrl, scopes });
        ctx.runtime.peerManager.pushList();
        reply({ ok: true, invite });
    } catch (e) {
        callbackError(e, reply);
    }
};

const consumePeerInvite: RpcHandler = async (ctx, args, reply) => {
    try {
        ctx.runtime.authz.requireAdmin(ctx.session.userID);
        const data = asObject(args[0]);
        if (typeof data.url !== "string" || data.url.trim() === "") {
            throw new ValidationError("Peer URL must be a string");
        }
        if (data.kind !== "secret" && data.kind !== "code") {
            throw new ValidationError("Pairing kind must be 'secret' or 'code'");
        }
        if (typeof data.credential !== "string" || data.credential.trim() === "") {
            throw new ValidationError("Pairing credential is required");
        }
        let myUrl: string | undefined;
        if (data.myUrl !== undefined && data.myUrl !== null && data.myUrl !== "") {
            if (typeof data.myUrl !== "string") {
                throw new ValidationError("Node URL must be a string");
            }
            myUrl = data.myUrl;
        }
        const grantScopes = validateScopesInput(data.grantScopes);
        const result = await ctx.runtime.pairing.consumeInvite({
            url: data.url,
            kind: data.kind,
            credential: data.credential,
            myUrl,
            grantScopes,
        });
        ctx.runtime.peerManager.addPeer(result.peer);
        ctx.runtime.pushDiscovered();
        const peer = ctx.runtime.peers.toInfo(
            result.peer,
            ctx.runtime.peerManager.getStatus(result.peer.node_id),
            ctx.runtime.peerManager.getVersion(result.peer.node_id),
        );
        reply({ ok: true, peer, sas: result.sas, inviter: result.inviter });
    } catch (e) {
        if (e instanceof PairingError) {
            reply({ ok: false, msg: pairingErrorMessage(e) });
            return;
        }
        callbackError(e, reply);
    }
};

const updatePeer: RpcHandler = async (ctx, args, reply) => {
    try {
        ctx.runtime.authz.requireAdmin(ctx.session.userID);
        const data = asObject(args[0]);
        if (typeof data.nodeId !== "string" || data.nodeId.trim() === "") {
            throw new ValidationError("Node id is required");
        }
        const nodeId = data.nodeId;
        const row = ctx.runtime.peers.get(nodeId);
        if (!row) {
            throw new ValidationError("Peer not found");
        }
        const patch: { name?: string; scopes?: ApiScope[] } = {};
        if (data.name !== undefined) {
            patch.name = validateName(data.name, "Peer name");
        }
        if (data.scopes !== undefined) {
            const scopes = validateScopesInput(data.scopes);
            if (!scopes) {
                throw new ValidationError("Scopes must be an array of read, write, admin");
            }
            patch.scopes = scopes;
        }
        const peer =
            Object.keys(patch).length > 0
                ? ctx.runtime.peerManager.updatePeer(nodeId, patch)
                : ctx.runtime.peers.toInfo(row, ctx.runtime.peerManager.getStatus(nodeId), ctx.runtime.peerManager.getVersion(nodeId));
        reply({ ok: true, peer });
    } catch (e) {
        callbackError(e, reply);
    }
};

const revokePeer: RpcHandler = async (ctx, args, reply) => {
    try {
        ctx.runtime.authz.requireAdmin(ctx.session.userID);
        const data = asObject(args[0]);
        if (typeof data.nodeId !== "string" || data.nodeId.trim() === "") {
            throw new ValidationError("Node id is required");
        }
        if (!ctx.runtime.peers.get(data.nodeId)) {
            throw new ValidationError("Peer not found");
        }
        ctx.runtime.peerManager.removePeer(data.nodeId, { notifyPeer: true });
        reply({ ok: true });
    } catch (e) {
        callbackError(e, reply);
    }
};

const pingPeer: RpcHandler = async (ctx, args, reply) => {
    try {
        ctx.runtime.authz.requireAdmin(ctx.session.userID);
        const data = asObject(args[0]);
        if (typeof data.nodeId !== "string" || data.nodeId.trim() === "") {
            throw new ValidationError("Node id is required");
        }
        if (!ctx.runtime.peers.get(data.nodeId)) {
            throw new ValidationError("Peer not found");
        }
        const latencyMs = await ctx.runtime.peerManager.ping(data.nodeId);
        reply({ ok: true, latencyMs });
    } catch (e) {
        callbackError(e, reply);
    }
};

const updateLocalNode: RpcHandler = async (ctx, args, reply) => {
    try {
        ctx.runtime.authz.requireAdmin(ctx.session.userID);
        const data = asObject(args[0]);
        const name = validateName(data.name, "Node name");
        ctx.runtime.nodeIdentity.updateName(name);
        ctx.runtime.peerManager.pushInfo();
        ctx.runtime.peerManager.pushList();
        reply({ ok: true, local: ctx.runtime.nodeIdentity.getLocalInfo() });
    } catch (e) {
        callbackError(e, reply);
    }
};

export const peerHandlers: Record<string, RpcHandler> = {
    peerList,
    discoveredNodes,
    createPeerInvite,
    consumePeerInvite,
    updatePeer,
    revokePeer,
    pingPeer,
    updateLocalNode,
};
