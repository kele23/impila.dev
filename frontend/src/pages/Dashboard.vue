<template>
    <div class="dash">
        <aside v-if="!$root.isMobile" class="dash-side">
            <router-link to="/compose" class="new-stack mb-2"><font-awesome-icon icon="plus" class="me-2" />{{ $t("compose") }}</router-link>
            <StackList :scrollbar="true" />
        </aside>

        <div ref="container" class="dash-main mb-3">
            <!-- Add :key to disable vue router re-use the same component -->
            <router-view :key="$route.fullPath" :calculatedHeight="height" />
        </div>
    </div>
</template>

<script>

import StackList from "../components/StackList.vue";

export default {
    components: {
        StackList,
    },
    data() {
        return {
            height: 0
        };
    },
    mounted() {
        this.height = this.$refs.container.offsetHeight;
    },
};
</script>

<style lang="scss" scoped>
/* VS Code-ish shell: fixed-width side panel, fluid editor column */
.dash {
    display: flex;
    align-items: flex-start;
    gap: 1rem;
    padding: 0 0.75rem;
}

.dash-side {
    width: 15.625rem;
    flex-shrink: 0;
}

.dash-main {
    flex: 1;
    min-width: 0;
}

@media (max-width: 770px) {
    .dash {
        display: block;
        padding: 0;
    }
}

/* Sidebar entry point: quiet dashed affordance, not a loud CTA */
.new-stack {
    display: flex;
    align-items: center;
    height: 2rem;
    padding: 0 0.75rem;
    font-size: 0.8125rem;
    color: var(--color-ink-muted);
    background: transparent;
    border: 1px dashed var(--color-line);
    border-radius: var(--radius-row);
    text-decoration: none;
    transition: color 0.12s ease, border-color 0.12s ease, background-color 0.12s ease;

    &:hover {
        color: var(--color-accent);
        border-color: var(--color-accent-strong);
        background: var(--color-hover);
    }
}
</style>
