import * as fs from "node:fs";
import * as path from "node:path";
import { GATEWAY_KIND, GATEWAY_MARKER_FILE, GATEWAY_STACK_NAME, type ManagedStackMarker } from "../../common/gateway";

/**
 * Impila-managed stacks (currently only the per-node gateway) are ordinary stacks in
 * the stacks directory with a marker file. User-facing mutations are rejected while
 * the gateway reconciler writes the stack directly.
 */
export class ManagedStackError extends Error {
    constructor(action: string) {
        super(`Stack "${GATEWAY_STACK_NAME}" is managed by Impila and cannot be ${action}.`);
        this.name = "ManagedStackError";
    }
}

export function managedMarkerPath(stackDir: string): string {
    return path.join(stackDir, GATEWAY_MARKER_FILE);
}

export function isReservedStackName(name: string): boolean {
    return name === GATEWAY_STACK_NAME;
}

export function assertStackNameNotReserved(name: string): void {
    if (isReservedStackName(name)) {
        throw new Error(`The stack name "${GATEWAY_STACK_NAME}" is reserved for the Impila managed gateway.`);
    }
}

export function readManagedStackMarker(stackDir: string): ManagedStackMarker | null {
    try {
        const parsed = JSON.parse(fs.readFileSync(managedMarkerPath(stackDir), "utf8")) as Partial<ManagedStackMarker>;
        if (parsed && parsed.managed === true && parsed.kind === GATEWAY_KIND) {
            return {
                managed: true,
                kind: GATEWAY_KIND,
                version: typeof parsed.version === "string" ? parsed.version : "",
                createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
            };
        }
    } catch {
        // Missing or corrupt marker: treat as a normal stack.
    }
    return null;
}

export function writeManagedStackMarker(stackDir: string, marker: ManagedStackMarker): void {
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(managedMarkerPath(stackDir), JSON.stringify(marker, null, 2) + "\n", "utf8");
}

/** Throws when the stack directory carries the managed marker. */
export function assertStackMutable(stackDir: string, action = "modified"): void {
    if (readManagedStackMarker(stackDir)) {
        throw new ManagedStackError(action);
    }
}

export function isManagedStackDir(stackDir: string): boolean {
    return readManagedStackMarker(stackDir) !== null;
}
