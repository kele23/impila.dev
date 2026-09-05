<template>
    <div class="container-fluid">
        <div class="row">
            <div v-if="!$root.isMobile" class="col-12 col-md-4 col-xl-3">
                <div>
                    <router-link to="/compose" class="new-stack mb-2"><font-awesome-icon icon="plus" class="me-2" />{{ $t("compose") }}</router-link>
                </div>
                <StackList :scrollbar="true" />
            </div>

            <div ref="container" class="col-12 col-md-8 col-xl-9 mb-3">
                <!-- Add :key to disable vue router re-use the same component -->
                <router-view :key="$route.fullPath" :calculatedHeight="height" />
            </div>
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
.container-fluid {
    width: 98%;
}

/* Sidebar entry point: quiet dashed affordance, not a loud CTA */
.new-stack {
    display: flex;
    align-items: center;
    height: 32px;
    padding: 0 12px;
    font-size: 13px;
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
