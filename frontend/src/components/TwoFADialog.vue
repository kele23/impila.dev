<template>
    <DModal ref="modal" :dismissible="false">
        <template #title>
            {{ $t("Setup 2FA") }}
            <span v-if="twoFAStatus == true" class="chip twofa-chip active">{{ $t("Active") }}</span>
            <span v-if="twoFAStatus == false" class="chip twofa-chip">{{ $t("Inactive") }}</span>
        </template>

        <div class="mb-3">
            <div v-if="uri && twoFAStatus == false" class="mx-auto w-[13.125rem] text-center">
                <vue-qrcode :key="uri" :value="uri" type="image/png" :quality="1" :color="{ light: '#ffffffff' }" />
                <button v-show="!showURI" type="button" class="btn action-btn is-sm mt-2" @click="showURI = true">{{ $t("Show URI") }}</button>
            </div>
            <p v-if="showURI && twoFAStatus == false" class="mt-2 break-all">{{ uri }}</p>

            <div v-if="!(uri && twoFAStatus == false)" class="mb-3">
                <label for="current-password" class="field-label">
                    {{ $t("Current Password") }}
                </label>
                <input
                    id="current-password"
                    v-model="currentPassword"
                    type="password"
                    class="input"
                    autocomplete="current-password"
                    required
                >

                <button v-if="uri == null && twoFAStatus == false" class="btn action-btn is-primary mt-3" type="button" @click="prepare2FA()">
                    {{ $t("Enable 2FA") }}
                </button>
            </div>

            <button v-if="twoFAStatus == true" class="btn action-btn is-danger" type="button" :disabled="processing" @click="confirmDisableTwoFA()">
                {{ $t("Disable 2FA") }}
            </button>

            <div v-if="uri && twoFAStatus == false" class="mt-3">
                <label for="basic-url" class="field-label">{{ $t("twoFAVerifyLabel") }}</label>
                <div class="flex gap-2">
                    <input id="basic-url" v-model="token" type="text" maxlength="6" class="input" autocomplete="one-time-code" required>
                    <button class="btn action-btn" type="button" @click="verifyToken()">{{ $t("Verify Token") }}</button>
                </div>
                <p v-show="tokenValid" class="mt-2 text-ok">{{ $t("tokenValidSettingsMsg") }}</p>
            </div>
        </div>

        <template v-if="uri && twoFAStatus == false" #footer>
            <button type="button" class="btn action-btn is-primary" :disabled="processing || tokenValid == false" @click="confirmEnableTwoFA()">
                <span v-if="processing" class="spinner me-1"></span>
                {{ $t("Save") }}
            </button>
        </template>
    </DModal>

    <Confirm ref="confirmEnableTwoFA" btn-style="is-danger" :yes-text="$t('Yes')" :no-text="$t('No')" @yes="save2FA">
        {{ $t("confirmEnableTwoFAMsg") }}
    </Confirm>

    <Confirm ref="confirmDisableTwoFA" btn-style="is-danger" :yes-text="$t('Yes')" :no-text="$t('No')" @yes="disable2FA">
        {{ $t("confirmDisableTwoFAMsg") }}
    </Confirm>
</template>

<script lang="ts">
import DModal from "./DModal.vue";
import Confirm from "./Confirm.vue";
import VueQrcode from "vue-qrcode";
import { useToast } from "vue-toastification";
const toast = useToast();

export default {
    components: {
        DModal,
        Confirm,
        VueQrcode,
    },
    props: {},
    data() {
        return {
            currentPassword: "",
            processing: false,
            uri: null,
            tokenValid: false,
            twoFAStatus: null,
            token: null,
            showURI: false,
        };
    },
    mounted() {
        this.getStatus();
    },
    methods: {
        /** Show the dialog (call-site API kept from the bootstrap era) */
        show() {
            this.$refs.modal.show();
        },

        /** Show dialog to confirm enabling 2FA */
        confirmEnableTwoFA() {
            this.$refs.confirmEnableTwoFA.show();
        },

        /** Show dialog to confirm disabling 2FA */
        confirmDisableTwoFA() {
            this.$refs.confirmDisableTwoFA.show();
        },

        /** Prepare 2FA configuration */
        prepare2FA() {
            this.processing = true;

            this.$root.getSocket().emit("prepare2FA", this.currentPassword, (res) => {
                this.processing = false;

                if (res.ok) {
                    this.uri = res.uri;
                } else {
                    toast.error(res.msg);
                }
            });
        },

        /** Save the current 2FA configuration */
        save2FA() {
            this.processing = true;

            this.$root.getSocket().emit("save2FA", this.currentPassword, (res) => {
                this.processing = false;

                if (res.ok) {
                    this.$root.toastRes(res);
                    this.getStatus();
                    this.currentPassword = "";
                    this.$refs.modal.hide();
                } else {
                    toast.error(res.msg);
                }
            });
        },

        /** Disable 2FA for this user */
        disable2FA() {
            this.processing = true;

            this.$root.getSocket().emit("disable2FA", this.currentPassword, (res) => {
                this.processing = false;

                if (res.ok) {
                    this.$root.toastRes(res);
                    this.getStatus();
                    this.currentPassword = "";
                    this.$refs.modal.hide();
                } else {
                    toast.error(res.msg);
                }
            });
        },

        /** Verify the token generated by the user */
        verifyToken() {
            this.$root.getSocket().emit("verifyToken", this.token, this.currentPassword, (res) => {
                if (res.ok) {
                    this.tokenValid = res.valid;
                } else {
                    toast.error(res.msg);
                }
            });
        },

        /** Get current status of 2FA */
        getStatus() {
            this.$root.getSocket().emit("twoFAStatus", (res) => {
                if (res.ok) {
                    this.twoFAStatus = res.status;
                } else {
                    toast.error(res.msg);
                }
            });
        },
    },
};
</script>

<style scoped>
.twofa-chip {
    background: var(--color-raised);
    color: var(--color-ink-muted);
}

.twofa-chip.active {
    background: rgba(56, 189, 248, 0.14);
    color: #7dd3fc;
}
</style>
