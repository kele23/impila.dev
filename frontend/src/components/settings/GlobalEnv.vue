<template>
    <div>
        <div v-if="settingsLoaded" class="my-4">
            <form class="my-4" autocomplete="off" @submit.prevent="saveGeneral">
                <div class="card editor-box edit-mode">
                    <MonacoEditor
                        v-model="settings.globalENV"
                        language="python"
                        @update:model-value="onChange"
                    />
                </div>

                <div class="my-4">
                    <!-- Save Button -->
                    <div>
                        <button class="btn action-btn is-primary" type="submit">
                            {{ $t("Save") }}
                        </button>
                    </div>
                </div>
            </form>
        </div>
    </div>
</template>

<script>
import MonacoEditor from "../MonacoEditor.vue";

export default {
    name: "GlobalEnv",
    components: {
        MonacoEditor,
    },

    computed: {
        settings() {
            return this.$parent.$parent.$parent.settings;
        },
        saveSettings() {
            return this.$parent.$parent.$parent.saveSettings;
        },
        settingsLoaded() {
            return this.$parent.$parent.$parent.settingsLoaded;
        },
    },

    methods: {
        /** Save the settings */
        saveGeneral() {
            this.saveSettings();
        },

        onChange() {
            // hook for future live validation if desired
        },
    },
};
</script>

<style scoped lang="scss">
.editor-box {
    font-family: 'JetBrains Mono', monospace;
    font-size: 0.875rem;
    /* Monaco mounts into an unsized div and the 480px rule in Compose.vue is
       scoped there, so this host gives the editor its own explicit height. */
    height: 20rem;
    overflow: hidden;
    padding: 0;

    &.edit-mode {
        background-color: #2c2f38 !important;
    }
}
</style>
