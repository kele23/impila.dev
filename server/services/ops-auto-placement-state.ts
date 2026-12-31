import type { Runtime } from "../runtime";

export interface AutoPlacementState {
    /** Last automatic placement attempt time per stack (ms). */
    lastMoves: Map<string, number>;
    /** Last stack planned in the previous pass; the next pass rotates after it. */
    cursor: string | null;
}

/** In-memory per-runtime cooldown state; a restart clears every cooldown. */
const stateByRuntime = new WeakMap<object, AutoPlacementState>();

/** Clear tracked cooldown state (config disable/change, tests and process restart). */
export function resetAutoPlacementState(runtime: Runtime): void {
    stateByRuntime.delete(runtime);
}

export function autoPlacementStateFor(runtime: Runtime): AutoPlacementState {
    let state = stateByRuntime.get(runtime);
    if (!state) {
        state = { lastMoves: new Map(), cursor: null };
        stateByRuntime.set(runtime, state);
    }
    return state;
}
