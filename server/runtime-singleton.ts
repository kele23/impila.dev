import { loadConfig } from "./config";
import { Runtime } from "./runtime";

const RUNTIME_KEY = Symbol.for("dockge.runtime");

interface GlobalWithRuntime {
    [RUNTIME_KEY]?: Runtime;
}

export function getRuntime(): Runtime | undefined {
    return (globalThis as unknown as GlobalWithRuntime)[RUNTIME_KEY];
}

/**
 * Create (or replace) the single process-wide runtime. Nitro's dev worker
 * re-runs plugins on server reload, so an existing runtime from the previous
 * module generation is disposed first; timers/PTYs/SQLite handles never leak
 * or duplicate across reloads.
 */
export function initRuntime(): Runtime {
    const existing = getRuntime();
    if (existing) {
        existing.dispose({ silent: true });
    }

    const runtime = new Runtime(loadConfig());
    runtime.init();
    (globalThis as unknown as GlobalWithRuntime)[RUNTIME_KEY] = runtime;
    return runtime;
}

export function disposeRuntime(runtime?: Runtime) {
    const current = getRuntime();
    if (!current) {
        return;
    }
    if (runtime && current !== runtime) {
        return;
    }
    current.dispose();
    delete (globalThis as unknown as GlobalWithRuntime)[RUNTIME_KEY];
}
