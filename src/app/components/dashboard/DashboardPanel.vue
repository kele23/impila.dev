<template>
    <section class="panel dash-panel">
        <div class="p-head">
            <h2 class="label">
                <slot name="title" />
            </h2>
            <slot name="meta" />
            <span class="spacer"></span>
            <slot name="actions" />
        </div>
        <slot />
    </section>
</template>

<style scoped>
.dash-panel {
    min-width: 0;
}

.p-head {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 40px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--line);
}

.spacer {
    flex: 1;
}

@media (max-width: 900px) {
    .p-head {
        padding: 12px;
    }
}
</style>
