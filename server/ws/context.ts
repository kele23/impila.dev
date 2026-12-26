import type { Runtime } from "../runtime";
import type { ClientSession } from "./session";

export interface RpcContext {
    runtime: Runtime;
    session: ClientSession;
}

export type RpcReply = (...args: unknown[]) => void;
export type RpcHandler = (ctx: RpcContext, args: unknown[], reply: RpcReply) => unknown | Promise<unknown>;
