<template>
    <div class="stat" :class="'is-' + state" :aria-busy="state === 'loading' ? 'true' : undefined">
        <div class="stat-top">
            <span class="label">{{ label }}</span>
            <span class="stat-ico"><Icon :name="icon" :size="15" /></span>
        </div>
        <div class="stat-val">
            <template v-if="state === 'ready'">
                <span class="stat-num">{{ value }}</span>
                <span v-if="unit" class="unit">{{ unit }}</span>
            </template>
            <span v-else class="stat-placeholder" aria-hidden="true">—</span>
        </div>
        <div v-if="state === 'ready' && bar !== null" class="bar" role="presentation">
            <i :style="{ width: barWidth }"></i>
        </div>
        <div v-else-if="state === 'ready' && units.length > 0" class="units" role="presentation">
            <i v-for="(tone, index) in units" :key="index" :class="'u-' + tone"></i>
        </div>
        <div v-else class="stat-gap"></div>
        <div class="stat-sub" :class="{ 'is-error': state === 'error' }">
            <template v-if="state === 'error'">{{ errorText }}</template>
            <template v-else-if="state === 'loading'">{{ loadingText }}</template>
            <slot v-else name="sub"></slot>
        </div>
    </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import Icon from "../ui/Icon.vue";

interface Props {
    label: string;
    icon: string;
    state?: "loading" | "ready" | "error";
    value?: string;
    unit?: string;
    bar?: number | null;
    units?: string[];
    loadingText?: string;
    errorText?: string;
}

const props = withDefaults(defineProps<Props>(), {
    state: "loading",
    value: "",
    unit: "",
    bar: null,
    units: () => [],
    loadingText: "",
    errorText: "",
});

const barWidth = computed<string>(() => {
    const raw = props.bar ?? 0;
    const clamped = Math.max(0, Math.min(100, raw));
    return clamped.toFixed(1) + "%";
});
</script>

<style scoped>
.stat {
    display: flex;
    flex-direction: column;
    min-width: 0;
    padding: 13px 16px 12px;
    background: var(--surface);
}

.stat-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
}

.stat-ico {
    display: inline-flex;
    color: var(--subtle);
}

.stat-val {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 0 5px;
    min-width: 0;
    margin-top: 5px;
    font-family: var(--font-mono);
    font-size: 23px;
    font-weight: 600;
    letter-spacing: -0.03em;
    line-height: 1.15;
    color: var(--ink);
}

.stat-num {
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
}

.unit {
    font-family: var(--font-sans);
    font-size: 11.5px;
    font-weight: 500;
    letter-spacing: 0;
    color: var(--muted);
    white-space: nowrap;
}

.stat-placeholder {
    opacity: 0.45;
}

.bar {
    height: 5px;
    margin-top: 9px;
    flex: none;
    border-radius: 3px;
    background: var(--raised);
    overflow: hidden;
}

.bar > i {
    display: block;
    height: 100%;
    border-radius: 3px;
    background: var(--accent);
    transition: width 0.4s ease;
}

.units {
    display: flex;
    gap: 3px;
    height: 5px;
    margin-top: 9px;
    flex: none;
}

.units i {
    flex: 1 1 0;
    min-width: 2px;
    border-radius: 2px;
    background: var(--accent);
}

.units i.u-on {
    background: var(--accent);
}

.units i.u-ok {
    background: var(--ok);
}

.units i.u-warn {
    background: var(--warn);
}

.units i.u-mute {
    background: var(--subtle);
}

.units i.u-err {
    background: var(--err);
}

.stat-gap {
    height: 5px;
    margin-top: 9px;
}

.stat-sub {
    margin-top: auto;
    padding-top: 9px;
    color: var(--muted);
    font-size: 10.5px;
    line-height: 1.35;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}

.stat-sub.is-error {
    color: var(--err);
}

@media (max-width: 900px) {
    .stat {
        padding: 12px 12px 11px;
    }

    .stat-val {
        font-size: 19px;
    }

    .stat-sub {
        white-space: normal;
        overflow: visible;
    }
}

@media (max-width: 420px) {
    .stat-val {
        font-size: 18px;
    }
}

@media (prefers-reduced-motion: reduce) {
    .bar > i {
        transition: none;
    }
}
</style>
