import type { Runtime } from "../runtime";
import type { ClientSession } from "./session";
import type { PeerSession } from "../peer/session";

export type RpcSession = ClientSession | PeerSession;

export interface RpcContext {
    runtime: Runtime;
    session: RpcSession;
    /** Optional frame-level step-up grant supplied by the browser RPC. */
    stepUpGrant?: string;
}

export type RpcReply = (...args: unknown[]) => void;
export type RpcHandler = (ctx: RpcContext, args: unknown[], reply: RpcReply) => unknown | Promise<unknown>;
