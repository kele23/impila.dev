import type { Runtime } from "../runtime";

export interface AutoSleepStackState {
    /** Last sample that observed activity, an unavailable signal or an ineligible condition. */
    lastActivityAt: number;
    lastSampleAt: number | null;
    /** Per-container cumulative network bytes from the previous sample. */
    containerNet: Map<string, number>;
    /** Cumulative gateway request counter from the previous sample, when routed. */
    gatewayRequests: number | null;
}

/** In-memory per-runtime idle state; a restart clears it and restarts every idle window. */
const stateByRuntime = new WeakMap<object, Map<string, AutoSleepStackState>>();

/** Clear tracked idle state (config disable, tests and process restart). */
export function resetAutoSleepState(runtime: Runtime): void {
    stateByRuntime.delete(runtime);
}

export function autoSleepStatesFor(runtime: Runtime): Map<string, AutoSleepStackState> {
    let states = stateByRuntime.get(runtime);
    if (!states) {
        states = new Map();
        stateByRuntime.set(runtime, states);
    }
    return states;
}
