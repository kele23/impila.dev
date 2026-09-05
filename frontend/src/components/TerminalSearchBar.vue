<template>
    <div class="terminal-search">
        <input
            ref="input"
            v-model="term"
            type="text"
            class="form-control form-control-sm"
            :placeholder="$t('search.placeholder')"
            @keydown.enter.prevent="emitFind(true)"
            @keydown.esc.prevent="$emit('close')"
        >
        <div class="btn-group btn-group-sm" role="group">
            <button type="button" class="btn action-btn is-sm is-icon" :title="$t('search.previous')" @click="emitFind(false)">
                <font-awesome-icon icon="chevron-up" />
            </button>
            <button type="button" class="btn action-btn is-sm is-icon" :title="$t('search.next')" @click="emitFind(true)">
                <font-awesome-icon icon="chevron-down" />
            </button>
            <button type="button" class="btn action-btn is-sm is-icon" :title="$t('search.close')" @click="$emit('close')">
                <font-awesome-icon icon="times" />
            </button>
        </div>
    </div>
</template>

<script>
/**
 * Search overlay for xterm.js-backed terminals (SearchAddon lives in the
 * parent Terminal component; this widget only collects the term and the
 * navigation intent). Mounted with v-if, so the query resets per session.
 */
export default {
    emits: [ "find", "close" ],
    data() {
        return {
            term: "",
        };
    },
    mounted() {
        this.$refs.input?.focus();
    },
    methods: {
        emitFind(forward) {
            this.$emit("find", {
                forward,
                term: this.term,
            });
        },
    }
};
</script>

<style scoped lang="scss">
.terminal-search {
    position: absolute;
    top: 10px;
    right: 14px;
    z-index: 5;
    display: flex;
    gap: 8px;
    align-items: center;
    padding: 8px;
    background: rgba(11, 15, 20, 0.92);
    border: 1px solid #223045;
    border-radius: 8px;

    input {
        width: 240px;
    }
}
</style>
