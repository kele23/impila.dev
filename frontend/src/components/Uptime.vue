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
            let className = `badge rounded-pill bg-${this.color}`;

            if (this.fixedWidth) {
                className += " fixed-width";
            }
            return className;
        },
    },
};
</script>

<style scoped>
/* Status reads as a quiet chip, not a saturated badge (VS Code problem-style colors) */
.badge {
    min-width: 3.875rem;
    font-size: 0.6875rem;
    font-weight: 500;
    letter-spacing: 0.2px;
    padding: 0.32em 0.75em;
}

.badge.bg-primary {
    background: rgba(56, 189, 248, 0.14) !important;
    color: #7dd3fc !important;
}

.badge.bg-danger {
    background: rgba(244, 63, 94, 0.15) !important;
    color: #fda4af !important;
}

.badge.bg-dark {
    background: rgba(148, 163, 184, 0.12) !important;
    color: var(--color-muted) !important;
}

.badge.bg-secondary {
    background: var(--color-raised) !important;
    color: var(--color-muted) !important;
}

.fixed-width {
    width: 3.875rem;
    overflow: hidden;
    text-overflow: ellipsis;
}
</style>
