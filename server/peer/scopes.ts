import type { ApiScope } from "../services/api-tokens";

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
    serviceStatusList: "read",
    dockerStats: "read",
    getDockerNetworkList: "read",
    checkMainTerminal: "read",
    listStackDir: "read",
    readStackFile: "read",
    listStackDataDir: "read",
    readStackDataChunk: "read",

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
};

export const PEER_DEFAULT_SCOPES: ApiScope[] = ["read", "write", "admin"];

/** Required scope for a peer-invoked event, or undefined when it is not allowed. */
export function requiredPeerScope(event: string): ApiScope | undefined {
    if (!Object.prototype.hasOwnProperty.call(PEER_EVENT_SCOPES, event)) {
        return undefined;
    }
    return PEER_EVENT_SCOPES[event];
}
