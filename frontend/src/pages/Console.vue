<template>
    <transition name="slide-fade" appear>
        <div v-if="!processing">
            <h1 class="mb-3">{{ $t("console") }}</h1>

            <Terminal v-if="enableConsole" class="terminal" :rows="20" mode="mainTerminal" name="console" :endpoint="endpoint"></Terminal>

            <div v-else class="alert alert-warning shadow-box" role="alert">
                <h4 class="alert-heading">{{ $t("Console is not enabled") }}</h4>

                <p v-if="consoleReason === 'settings-disabled'">
                    {{ $t("consoleSettings.disabledBySettings") }}
                </p>

                <template v-else>
                    <i18n-t keypath="ConsoleNotEnabledMSG1" tag="p">
                        <template #docker><code>{{ $t('dockerCode') }}</code></template>
                        <template #rm><code>{{ $t('rmCode') }}</code></template>
                    </i18n-t>

                    <i18n-t keypath="ConsoleNotEnabledMSG2" tag="p">
                        <template #rmRf>
                            <code>{{ $t('rmRfCode') }}</code>
                        </template>
                    </i18n-t>

                    <i18n-t keypath="ConsoleNotEnabledMSG3" tag="p">
                        <template #envVar>
                            <code>{{ $t('envVarCode') }}</code>
                        </template>
                    </i18n-t>
                </template>
            </div>
        </div>
    </transition>
</template>

<script>
export default {
    components: {
    },
    data() {
        return {
            processing: true,
            enableConsole: false,
            consoleReason: "",
        };
    },
    computed: {
        endpoint() {
            return this.$route.params.endpoint || "";
        },
    },
    mounted() {
        this.$root.emitAgent(this.endpoint, "checkMainTerminal", (res) => {
            this.enableConsole = res.ok;
            this.consoleReason = res.reason ?? "";
            this.processing = false;
        });
    },
    methods: {

    }
};
</script>

<style scoped lang="scss">
.terminal {
    /* Fill the viewport: the console is the whole point of the page */
    height: calc(100vh - 260px);
    min-height: 420px;
}
</style>
