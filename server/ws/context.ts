import type { Runtime } from "../runtime";
import type { ClientSession } from "./session";
import type { PeerSession } from "../peer/session";

export type RpcSession = ClientSession | PeerSession;

export interface RpcContext {
    runtime: Runtime;
    session: RpcSession;
}

export type RpcReply = (...args: unknown[]) => void;
export type RpcHandler = (ctx: RpcContext, args: unknown[], reply: RpcReply) => unknown | Promise<unknown>;
