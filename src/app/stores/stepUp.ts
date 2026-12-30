import { reactive } from "vue";
import { onEvent, setStepUpHandler } from "../lib/socket";
import { clearStepUpGrant, resolveStepUp, setStepUpPromptHandler, type StepUpPromptResult } from "../lib/step-up";
import type { StepUpMethod } from "../lib/types";

export interface StepUpState {
    open: boolean;
    event: string;
    methods: StepUpMethod[];
}

export const stepUp = reactive<StepUpState>({
    open: false,
    event: "",
    methods: [],
});

let resolvePrompt: ((result: StepUpPromptResult | null) => void) | null = null;
let installed = false;

/** Wire the socket interceptor and modal prompt once during app boot. */
export function initStepUp(): void {
    if (installed) {
        return;
    }
    installed = true;
    setStepUpPromptHandler(
        (request) =>
            new Promise<StepUpPromptResult | null>((resolve) => {
                stepUp.event = request.event;
                stepUp.methods = request.methods;
                stepUp.open = true;
                resolvePrompt = resolve;
            }),
    );
    setStepUpHandler({
        acquire: (event, response) => resolveStepUp(event, response.stepUpMethods),
        invalidate: () => clearStepUpGrant(),
    });
    onEvent("disconnect", () => {
        clearStepUpGrant();
        if (resolvePrompt) {
            const resolve = resolvePrompt;
            resolvePrompt = null;
            stepUp.open = false;
            resolve(null);
        }
    });
}

/** Close the prompt and hand the grant (or cancellation) back to waiting RPCs. */
export function completeStepUpPrompt(result: StepUpPromptResult | null): void {
    stepUp.open = false;
    const resolve = resolvePrompt;
    resolvePrompt = null;
    resolve?.(result);
}
