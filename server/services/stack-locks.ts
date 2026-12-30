/** Process-wide in-flight stack operation locks shared by moves and snapshots. */
const activeStackLocks = new Set<string>();

/**
 * Acquire all named stack locks or throw if any is already held. Returns an
 * idempotent release function. Names are locked in sorted order so callers
 * cannot deadlock by acquiring the same pair in a different order.
 */
export function acquireStackLocks(names: string[]): () => void {
    const unique = Array.from(new Set(names)).sort();
    for (const name of unique) {
        if (activeStackLocks.has(name)) {
            throw new Error("Another stack operation is already in progress for stack " + name);
        }
    }
    for (const name of unique) {
        activeStackLocks.add(name);
    }
    let released = false;
    return () => {
        if (released) {
            return;
        }
        released = true;
        for (const name of unique) {
            activeStackLocks.delete(name);
        }
    };
}

/** True while any caller holds the named stack lock (for example an update, move or snapshot). */
export function isStackLocked(name: string): boolean {
    return activeStackLocks.has(name);
}

export async function withStackLocks<T>(names: string[], fn: () => Promise<T>): Promise<T> {
    const release = acquireStackLocks(names);
    try {
        return await fn();
    } finally {
        release();
    }
}
