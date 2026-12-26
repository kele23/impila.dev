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
    padding: 9px 14px;
    border-bottom: 1px solid var(--line);
}

.spacer {
    flex: 1;
}

@media (max-width: 900px) {
    .p-head {
        padding: 9px 12px;
    }
}
</style>
