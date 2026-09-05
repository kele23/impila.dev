<template>
    <span :class="className">{{ statusName }}</span>
</template>

<script>
import { statusColor, statusNameShort } from "../../../common/util-common";

export default {
    props: {
        stack: {
            type: Object,
            default: null,
        },
        fixedWidth: {
            type: Boolean,
            default: false,
        },
    },

    computed: {
        uptime() {
            return this.$t("notAvailableShort");
        },

        color() {
            return statusColor(this.stack?.status);
        },

        statusName() {
            return this.$t(statusNameShort(this.stack?.status));
        },

        className() {
            let className = `chip uptime-pill uptime-${this.color}`;

            if (this.fixedWidth) {
                className += " fixed-width";
            }
            return className;
        },
    },
};
</script>

<style scoped>
/* Status reads as a quiet pill, VS Code problem-style colors, no bootstrap */
.uptime-pill {
    min-width: 3.875rem;
    justify-content: center;
    padding: 0.32em 0.75em;
}

.uptime-primary {
    background: rgba(56, 189, 248, 0.14);
    color: #7dd3fc;
}

.uptime-danger {
    background: rgba(244, 63, 94, 0.15);
    color: #fda4af;
}

.uptime-dark {
    background: rgba(148, 163, 184, 0.12);
    color: var(--color-ink-muted);
}

.uptime-secondary {
    background: var(--color-raised);
    color: var(--color-ink-muted);
}

.fixed-width {
    width: 3.875rem;
    overflow: hidden;
    text-overflow: ellipsis;
}
</style>
