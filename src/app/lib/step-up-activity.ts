type Listener = (active: boolean) => void;

let activeCount = 0;
const listeners = new Set<Listener>();

function notify(active: boolean): void {
    for (const listener of Array.from(listeners)) {
        try {
            listener(active);
        } catch {
            // A listener failure must not break the step-up prompt itself.
        }
    }
}

/** Mark the step-up modal/prompt as active so request timeouts can pause. */
export function beginStepUpActivity(): void {
    activeCount += 1;
    if (activeCount === 1) {
        notify(true);
    }
}

export function endStepUpActivity(): void {
    if (activeCount === 0) {
        return;
    }
    activeCount -= 1;
    if (activeCount === 0) {
        notify(false);
    }
}

export function isStepUpActive(): boolean {
    return activeCount > 0;
}

export function onStepUpActivity(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function resetStepUpActivityForTests(): void {
    activeCount = 0;
    listeners.clear();
}
