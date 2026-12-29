import type { GatewayRoute, GatewayRouteInput, GatewayStatus } from "../../../common/gateway";
import { agentAck } from "./socket";
import type { BaseRes } from "./types";

export interface GatewayStatusRes extends BaseRes {
    status?: GatewayStatus;
}

export interface SaveGatewayRouteRes extends BaseRes {
    route?: GatewayRoute;
    status?: GatewayStatus;
}

export interface DeleteGatewayRouteRes extends BaseRes {
    route?: GatewayRoute;
    status?: GatewayStatus;
}

/** Partial update payload accepted by saveGatewayRoute for an existing route. */
export type GatewayRouteUpdateInput = { id: string } & Partial<GatewayRouteInput>;

/** Full create payload or a partial update carrying the route id. */
export type GatewayRouteSaveInput = GatewayRouteInput | GatewayRouteUpdateInput;

export function getGatewayStatus(stack: string, endpoint = ""): Promise<GatewayStatusRes> {
    return agentAck<GatewayStatusRes>(endpoint, "getGatewayStatus", stack);
}

export function saveGatewayRoute(stack: string, input: GatewayRouteSaveInput, endpoint = ""): Promise<SaveGatewayRouteRes> {
    return agentAck<SaveGatewayRouteRes>(endpoint, "saveGatewayRoute", stack, input);
}

export function deleteGatewayRoute(stack: string, id: string, endpoint = ""): Promise<DeleteGatewayRouteRes> {
    return agentAck<DeleteGatewayRouteRes>(endpoint, "deleteGatewayRoute", stack, id);
}
