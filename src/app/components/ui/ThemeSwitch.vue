<template>
    <div class="theme-switch">
        <div class="theme-seg" role="group" :aria-label="$t('appShell.theme.label')">
            <button
                type="button"
                class="seg-btn"
                :class="{ 'is-active': theme.resolvedMode === 'light' }"
                :aria-pressed="theme.resolvedMode === 'light' ? 'true' : 'false'"
                :aria-label="$t('appShell.theme.useLight')"
                :title="$t('appShell.theme.light')"
                @click="setMode('light')"
            >
                <Icon name="sun" :size="16" />
            </button>
            <button
                type="button"
                class="seg-btn"
                :class="{ 'is-active': theme.resolvedMode === 'dark' }"
                :aria-pressed="theme.resolvedMode === 'dark' ? 'true' : 'false'"
                :aria-label="$t('appShell.theme.useDark')"
                :title="$t('appShell.theme.dark')"
                @click="setMode('dark')"
            >
                <Icon name="moon" :size="16" />
            </button>
        </div>
        <button
            type="button"
            class="theme-toggle"
            :aria-label="$t('appShell.theme.toggle')"
            :title="$t('appShell.theme.toggle')"
            @click="toggle"
        >
            <Icon :name="theme.resolvedMode === 'dark' ? 'sun' : 'moon'" :size="18" />
        </button>
    </div>
</template>

<script setup lang="ts">
import Icon from "./Icon.vue";
import { setMode, theme } from "../../stores/theme";

function toggle(): void {
    setMode(theme.resolvedMode === "dark" ? "light" : "dark");
}
</script>

<style scoped>
.theme-switch {
    display: inline-flex;
    align-items: center;
    flex: none;
}

.theme-seg {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    height: 28px;
    padding: 2px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--canvas);
}

.seg-btn {
    display: grid;
    place-items: center;
    width: 28px;
    height: 22px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    transition:
        background 0.16s ease,
        color 0.16s ease;
}

.seg-btn:hover {
    color: var(--ink);
}

.seg-btn.is-active {
    background: var(--surface);
    color: var(--ink);
    box-shadow: inset 0 0 0 1px var(--line);
}

.theme-toggle {
    display: none;
    place-items: center;
    width: 40px;
    height: 40px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--ink);
    cursor: pointer;
}

.theme-toggle:hover {
    background: var(--raised);
}

@media (max-width: 900px) {
    .theme-seg {
        display: none;
    }

    .theme-toggle {
        display: grid;
    }
}
</style>
