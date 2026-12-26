import { onBeforeUnmount, onMounted, ref } from "vue";
import type { Ref } from "vue";

/**
 * Reactive matchMedia flag for the Direction A mobile breakpoint (< 768px).
 */
export function useMobile(breakpoint = 768): Ref<boolean> {
    const query = window.matchMedia("(max-width: " + (breakpoint - 1) + "px)");
    const isMobile = ref(query.matches);
    const onChange = (event: MediaQueryListEvent): void => {
        isMobile.value = event.matches;
    };
    onMounted(() => {
        isMobile.value = query.matches;
        query.addEventListener("change", onChange);
    });
    onBeforeUnmount(() => {
        query.removeEventListener("change", onChange);
    });
    return isMobile;
}
