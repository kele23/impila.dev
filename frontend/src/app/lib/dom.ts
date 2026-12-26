import { onBeforeUnmount, onMounted } from "vue";
import type { Ref } from "vue";

/** Close a popover/menu when clicking outside its root element or pressing Escape. */
export function useDismiss(root: Ref<HTMLElement | null>, onDismiss: () => void): void {
    const onPointerDown = (event: MouseEvent) => {
        const element = root.value;
        if (element && event.target instanceof Node && !element.contains(event.target)) {
            onDismiss();
        }
    };
    const onKeydown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
            onDismiss();
        }
    };
    onMounted(() => {
        document.addEventListener("mousedown", onPointerDown);
        document.addEventListener("keydown", onKeydown);
    });
    onBeforeUnmount(() => {
        document.removeEventListener("mousedown", onPointerDown);
        document.removeEventListener("keydown", onKeydown);
    });
}
