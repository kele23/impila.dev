import type { ApiScope } from "../services/api-tokens";
import { GATEWAY_CERTSTORE_EVENTS, GATEWAY_MOVE_ROUTE_EVENT } from "../../common/gateway";
import { MIGRATION_RESTORE_EVENT, SNAPSHOT_STORE_EVENTS } from "../services/snapshot-types";

/**
 * Events a paired peer is allowed to invoke over the encrypted tunnel, mapped
 * to the scope a peer must have been granted for it. Events missing from this
 * table are never accepted over a peer tunnel.
 */
export const PEER_EVENT_SCOPES: Record<string, ApiScope> = {
    // read
    getStack: "read",
    getStackOperation: "read",
    requestStackList: "read",
    gatewayAnnounceRoutes: "read",
    serviceStatusList: "read",
    dockerStats: "read",
    getDockerNetworkList: "read",
    checkMainTerminal: "read",
    listStackDir: "read",
    readStackFile: "read",
    listStackDataDir: "read",
    readStackDataChunk: "read",
    getGatewayStatus: "read",

    // write
    deployStack: "write",
    saveStack: "write",
    startStack: "write",
    stopStack: "write",
    restartStack: "write",
    updateStack: "write",
    startService: "write",
    stopService: "write",
    restartService: "write",
    stopStackOperation: "write",
    writeStackFile: "write",
    createStackFile: "write",
    renameStackFile: "write",
    deleteStackFile: "write",
    importStack: "write",
    writeStackDataChunk: "write",
    importStackFiles: "write",
    startImportedStack: "write",
    saveGatewayRoute: "write",
    deleteGatewayRoute: "write",
    [GATEWAY_MOVE_ROUTE_EVENT]: "write",

    // admin
    deleteStack: "admin",
    downStack: "admin",
    removeImportedStack: "admin",
    terminalInput: "admin",
    mainTerminal: "admin",
    interactiveTerminal: "admin",
    terminalJoin: "admin",
    leaveCombinedTerminal: "admin",
    terminalResize: "admin",
    terminalSuggest: "admin",
    // Inventory exposes host paths and system details, so it requires admin.
    nodeInventory: "admin",
    // Host port bindings include stack and service names, so they require admin.
    nodePorts: "admin",
    // Node-local Ops settings and actions on a paired node.
    getOpsConfig: "admin",
    setOpsConfig: "admin",
    getOpsLogRotationStatus: "admin",
    listAlertEvents: "admin",
    listOpsRuns: "admin",
    testAlertChannel: "admin",
    runOpsTask: "admin",
    getSelfUpdateStatus: "admin",
    runSelfUpdate: "admin",
    // Node-wide gateway routes and settings are admin-only.
    getGatewayOverview: "admin",
    saveGatewayEndpointRoute: "admin",
    deleteGatewayEndpointRoute: "admin",
    saveGatewaySettings: "admin",
    // Shared certificate store replication (peer-only, admin scope).
    [GATEWAY_CERTSTORE_EVENTS.put]: "admin",
    [GATEWAY_CERTSTORE_EVENTS.get]: "admin",
    [GATEWAY_CERTSTORE_EVENTS.list]: "admin",
    [GATEWAY_CERTSTORE_EVENTS.sync]: "admin",
    [GATEWAY_CERTSTORE_EVENTS.lock]: "admin",

    // snapshots (agent events)
    snapshotTargets: "read",
    listStackSnapshots: "read",
    createStackSnapshot: "write",
    restoreStackSnapshot: "admin",
    deleteStackSnapshot: "admin",
    getSnapshotSchedule: "read",
    listSnapshotRuns: "read",
    listSnapshotStatus: "read",
    setSnapshotSchedule: "write",
    deleteSnapshotSchedule: "write",

    // snapshot backup store (peer-only, admin scope)
    [SNAPSHOT_STORE_EVENTS.info]: "admin",
    [SNAPSHOT_STORE_EVENTS.begin]: "admin",
    [SNAPSHOT_STORE_EVENTS.writeChunk]: "admin",
    [SNAPSHOT_STORE_EVENTS.readChunk]: "admin",
    [SNAPSHOT_STORE_EVENTS.readManifest]: "admin",
    [SNAPSHOT_STORE_EVENTS.finalize]: "admin",
    [SNAPSHOT_STORE_EVENTS.abort]: "admin",
    [SNAPSHOT_STORE_EVENTS.list]: "admin",
    [SNAPSHOT_STORE_EVENTS.delete]: "admin",

    // migration v2 restore from a staged snapshot (peer-only, admin scope)
    [MIGRATION_RESTORE_EVENT]: "admin",
};

export const PEER_DEFAULT_SCOPES: ApiScope[] = ["read", "write", "admin"];

/** Required scope for a peer-invoked event, or undefined when it is not allowed. */
export function requiredPeerScope(event: string): ApiScope | undefined {
    if (!Object.prototype.hasOwnProperty.call(PEER_EVENT_SCOPES, event)) {
        return undefined;
    }
    return PEER_EVENT_SCOPES[event];
}
