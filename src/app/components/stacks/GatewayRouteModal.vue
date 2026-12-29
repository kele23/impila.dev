<template>
    <BaseModal :open="open" :title="title" size="md" :closable="!saving" footer-sticky @close="requestClose">
        <form class="gw-form" novalidate data-cy="gateway-route-form" @submit.prevent="save">
            <p class="gw-form-desc">{{ t("stacks.balancing.modal.description") }}</p>
            <div class="gw-form-grid">
                <BaseField :label="t('stacks.balancing.fields.ingressMode')" required>
                    <BaseSelect
                        :model-value="form.ingressMode"
                        :options="ingressOptions"
                        :disabled="saving"
                        data-cy="gateway-ingress-mode"
                        @update:model-value="onIngressModeChange"
                    />
                </BaseField>
                <BaseField :label="t('stacks.balancing.fields.targetPort')" :error="errorFor('targetPort')" required>
                    <BaseInput
                        id="gateway-target-port"
                        v-model="form.targetPort"
                        type="number"
                        :disabled="saving"
                        mono
                        data-cy="gateway-target-port"
                    />
                </BaseField>
                <BaseField
                    v-if="form.ingressMode === 'hostname'"
                    class="gw-field-wide"
                    :label="t('stacks.balancing.fields.hostnames')"
                    :hint="t('stacks.balancing.fields.hostnamesHint')"
                    :error="errorFor('hostnames')"
                    required
                >
                    <BaseInput
                        id="gateway-hostnames"
                        v-model="form.hostnamesInput"
                        :disabled="saving"
                        placeholder="app.example.com, api.example.com"
                        mono
                        data-cy="gateway-hostnames"
                    />
                </BaseField>
                <BaseField v-else class="gw-field-wide" :label="t('stacks.balancing.fields.listenPort')" :error="errorFor('listenPort')">
                    <BaseSelect
                        :model-value="form.listenPort"
                        :options="portOptions"
                        :disabled="saving"
                        data-cy="gateway-listen-port"
                        @update:model-value="form.listenPort = $event"
                    />
                </BaseField>
                <BaseField :label="t('stacks.balancing.fields.healthPath')" :error="errorFor('healthPath')">
                    <BaseInput
                        id="gateway-health-path"
                        v-model="form.healthPath"
                        :disabled="saving"
                        placeholder="/"
                        mono
                        data-cy="gateway-health-path"
                    />
                </BaseField>
                <BaseField :label="t('stacks.balancing.fields.healthInterval')" :error="errorFor('healthInterval')">
                    <BaseInput
                        id="gateway-health-interval"
                        v-model="form.healthIntervalSeconds"
                        type="number"
                        :disabled="saving"
                        mono
                        data-cy="gateway-health-interval"
                    />
                </BaseField>
                <BaseField :label="t('stacks.balancing.fields.healthTimeout')" :error="errorFor('healthTimeout')">
                    <BaseInput
                        id="gateway-health-timeout"
                        v-model="form.healthTimeoutSeconds"
                        type="number"
                        :disabled="saving"
                        mono
                        data-cy="gateway-health-timeout"
                    />
                </BaseField>
                <BaseField :label="t('stacks.balancing.fields.algorithm')">
                    <BaseSelect
                        :model-value="form.algorithm"
                        :options="algorithmOptions"
                        :disabled="saving"
                        data-cy="gateway-algorithm"
                        @update:model-value="onAlgorithmChange"
                    />
                </BaseField>
                <BaseField :label="t('stacks.balancing.fields.tlsMode')" :hint="tlsHint" :error="errorFor('tlsMode')">
                    <BaseSelect
                        :model-value="form.tlsMode"
                        :options="tlsOptions"
                        :disabled="saving"
                        data-cy="gateway-tls-mode"
                        @update:model-value="onTlsChange"
                    />
                </BaseField>
                <template v-if="form.tlsMode === 'static'">
                    <p v-if="keepStaticCertificate" class="gw-desc gw-field-wide">
                        {{ t("stacks.balancing.fields.staticCertificateKeepHint") }}
                    </p>
                    <BaseField
                        id="gateway-certificate-pem"
                        class="gw-field-wide"
                        :label="t('stacks.balancing.fields.certificatePem')"
                        :hint="t('stacks.balancing.fields.certificatePemHint')"
                        :error="errorFor('certificatePem')"
                        :required="staticUploadRequired"
                    >
                        <textarea
                            id="gateway-certificate-pem"
                            v-model="form.certificatePem"
                            class="field-input gw-textarea gw-cert-textarea"
                            rows="6"
                            spellcheck="false"
                            placeholder="-----BEGIN CERTIFICATE-----"
                            :disabled="saving"
                            :aria-invalid="errorFor('certificatePem') ? 'true' : undefined"
                            data-cy="gateway-certificate-pem"
                        ></textarea>
                        <input
                            type="file"
                            class="gw-cert-file"
                            accept=".pem,.crt,.cer,.txt"
                            :disabled="saving"
                            data-cy="gateway-certificate-file"
                            @change="onStaticCertificateFile('certificatePem', $event)"
                        />
                    </BaseField>
                    <BaseField
                        id="gateway-private-key-pem"
                        class="gw-field-wide"
                        :label="t('stacks.balancing.fields.privateKeyPem')"
                        :hint="t('stacks.balancing.fields.privateKeyPemHint')"
                        :error="errorFor('privateKeyPem')"
                        :required="staticUploadRequired"
                    >
                        <textarea
                            id="gateway-private-key-pem"
                            v-model="form.privateKeyPem"
                            class="field-input gw-textarea gw-cert-textarea"
                            rows="6"
                            spellcheck="false"
                            placeholder="-----BEGIN PRIVATE KEY-----"
                            :disabled="saving"
                            :aria-invalid="errorFor('privateKeyPem') ? 'true' : undefined"
                            data-cy="gateway-private-key-pem"
                        ></textarea>
                        <input
                            type="file"
                            class="gw-cert-file"
                            accept=".pem,.key,.txt"
                            :disabled="saving"
                            data-cy="gateway-private-key-file"
                            @change="onStaticCertificateFile('privateKeyPem', $event)"
                        />
                    </BaseField>
                </template>
            </div>
            <label class="gw-check">
                <input v-model="form.enabled" type="checkbox" :disabled="saving" data-cy="gateway-enabled" />
                <span class="gw-check-body">
                    <span class="gw-check-label">{{ t("stacks.balancing.fields.enabled") }}</span>
                    <span class="gw-check-hint">{{ t("stacks.balancing.fields.enabledHint") }}</span>
                </span>
            </label>
            <p v-if="formError" class="gw-form-error" role="alert" data-cy="gateway-form-error">
                <Icon name="alert" :size="15" />
                <span>{{ formError }}</span>
            </p>
        </form>
        <template #footer>
            <BaseButton variant="secondary" :disabled="saving" data-cy="gateway-cancel" @click="requestClose">
                {{ t("stacks.balancing.actions.cancel") }}
            </BaseButton>
            <BaseButton variant="primary" icon="save" :loading="saving" :disabled="saving" data-cy="gateway-save" @click="save">
                {{ t("stacks.balancing.actions.save") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import {
    GATEWAY_MAX_HEALTH_INTERVAL_MS,
    GATEWAY_MAX_HEALTH_TIMEOUT_MS,
    GATEWAY_MAX_HOSTNAMES,
    GATEWAY_MIN_HEALTH_INTERVAL_MS,
    GATEWAY_MIN_HEALTH_TIMEOUT_MS,
    isGatewayAlgorithm,
    normalizeGatewayHealthPath,
    normalizeGatewayHostnames,
} from "../../../../common/gateway";
import type { GatewayRoute, GatewayServicePorts, GatewayStatus, GatewayTlsMode } from "../../../../common/gateway";
import { saveGatewayRoute } from "../../lib/gateway";
import {
    availableGatewayPortOptions,
    buildGatewayRouteInput,
    defaultGatewayRouteFormState,
    formatGatewayHostnamesForEdit,
    isStaticCertificateUploadRequired,
    msToSeconds,
    nextGatewayTlsModeAfterIngressChange,
    parseGatewayHostnameInput,
    secondsToMs,
    validateGatewayStaticCertificateInput,
} from "../../lib/gateway-form";
import type { GatewayRouteFormState } from "../../lib/gateway-form";
import { translateMessage, useI18n } from "../../lib/i18n";
import type { SelectOption } from "../../lib/types";
import { toastSuccess } from "../../stores/toasts";
import BaseButton from "../ui/BaseButton.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import Icon from "../ui/Icon.vue";

const props = defineProps<{
    open: boolean;
    stackName: string;
    endpoint: string;
    service: GatewayServicePorts;
    existingRoute: GatewayRoute | null;
    status: GatewayStatus;
}>();

const emit = defineEmits<{
    (e: "close"): void;
    (e: "saved", status?: GatewayStatus): void;
}>();

const { t } = useI18n();

const saving = ref(false);
const showErrors = ref(false);
const formError = ref("");
let alive = true;

const gatewayPortsKnown = computed(() => props.status.gateway.httpPort !== null && props.status.gateway.httpsPort !== null);
// Before the gateway stack exists the ports are not allocated yet; allow ACME and let the
// server decide (it accepts ACME only when the allocated ports end up being 80/443).
const acmeAllowed = computed(
    () => !gatewayPortsKnown.value || (props.status.gateway.httpPort === 80 && props.status.gateway.httpsPort === 443),
);

const availablePorts = computed(() =>
    availableGatewayPortOptions(props.status.gateway.portPool, props.status.routes, props.existingRoute?.id ?? null, {
        includeEditingCurrentPort: true,
    }),
);

function buildInitialState(): GatewayRouteFormState {
    const route = props.existingRoute;
    if (!route) {
        return defaultGatewayRouteFormState(props.service.containerPorts);
    }
    let tlsMode: GatewayTlsMode = route.tlsMode;
    if (route.ingressMode === "port" && tlsMode === "acme") {
        tlsMode = "none";
    }
    const listenPort =
        route.ingressMode === "port" && route.listenPort !== null && availablePorts.value.includes(route.listenPort)
            ? String(route.listenPort)
            : "";
    return {
        ingressMode: route.ingressMode,
        hostnamesInput: formatGatewayHostnamesForEdit(route.hostnames),
        listenPort,
        targetPort: String(route.targetPort),
        healthPath: route.healthPath || "/",
        healthIntervalSeconds: String(msToSeconds(route.healthIntervalMs)),
        healthTimeoutSeconds: String(msToSeconds(route.healthTimeoutMs)),
        algorithm: route.algorithm,
        tlsMode,
        certificatePem: "",
        privateKeyPem: "",
        enabled: route.enabled,
    };
}

const form = reactive<GatewayRouteFormState>(buildInitialState());

const title = computed(() => {
    const service = props.service.service;
    return props.existingRoute ? t("stacks.balancing.modal.editTitle", { service }) : t("stacks.balancing.modal.createTitle", { service });
});

const ingressOptions = computed<SelectOption[]>(() => [
    { value: "hostname", label: t("stacks.balancing.fields.ingressHostname") },
    { value: "port", label: t("stacks.balancing.fields.ingressPort") },
]);

const algorithmOptions = computed<SelectOption[]>(() => [
    { value: "least_conn", label: t("stacks.balancing.options.algorithmLeastConn") },
    { value: "round_robin", label: t("stacks.balancing.options.algorithmRoundRobin") },
]);

const tlsOptions = computed<SelectOption[]>(() => [
    { value: "none", label: t("stacks.balancing.options.tlsNone") },
    { value: "external", label: t("stacks.balancing.options.tlsExternal") },
    {
        value: "acme",
        label: t("stacks.balancing.options.tlsAcme"),
        disabled: form.ingressMode !== "hostname" || !acmeAllowed.value,
    },
    {
        value: "static",
        label: t("stacks.balancing.options.tlsStatic"),
        disabled: form.ingressMode !== "hostname",
    },
]);

const portOptions = computed<SelectOption[]>(() => [
    { value: "", label: t("stacks.balancing.fields.listenPortAutomatic") },
    ...availablePorts.value.map((port) => ({ value: String(port), label: String(port) })),
]);

const tlsHint = computed(() => {
    if (form.ingressMode === "port") {
        return t("stacks.balancing.fields.tlsPortHint");
    }
    if (form.tlsMode === "static") {
        return t("stacks.balancing.fields.tlsStaticHint");
    }
    return gatewayPortsKnown.value && acmeAllowed.value ? "" : t("stacks.balancing.fields.tlsAcmeHint");
});

const staticUploadRequired = computed(() => isStaticCertificateUploadRequired(form.tlsMode, props.existingRoute?.tlsMode ?? null));
const keepStaticCertificate = computed(() => form.tlsMode === "static" && props.existingRoute?.tlsMode === "static");

function integerValue(value: string): number {
    const text = String(value ?? "").trim();
    if (text === "" || !/^-?\d+$/.test(text)) {
        return Number.NaN;
    }
    return Number(text);
}

function decimalValue(value: string): number {
    const text = String(value ?? "").trim();
    if (text === "") {
        return Number.NaN;
    }
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
}

const errors = computed<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    if (form.ingressMode === "hostname") {
        const parsed = parseGatewayHostnameInput(form.hostnamesInput);
        if (parsed.length === 0) {
            out.hostnames = t("stacks.balancing.errors.hostnamesRequired");
        } else {
            const normalized = normalizeGatewayHostnames(parsed);
            if (normalized.invalid.length > 0) {
                out.hostnames = t("stacks.balancing.errors.hostnamesInvalid", { host: normalized.invalid[0] });
            } else if (normalized.hostnames.length > GATEWAY_MAX_HOSTNAMES) {
                out.hostnames = t("stacks.balancing.errors.hostnamesTooMany", { max: GATEWAY_MAX_HOSTNAMES });
            }
        }
    }
    const targetPort = integerValue(form.targetPort);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
        out.targetPort = t("stacks.balancing.errors.targetPort");
    }
    if (normalizeGatewayHealthPath(form.healthPath) === null) {
        out.healthPath = t("stacks.balancing.errors.healthPath");
    }
    const intervalSeconds = decimalValue(form.healthIntervalSeconds);
    const intervalMs = Number.isFinite(intervalSeconds) ? secondsToMs(intervalSeconds) : Number.NaN;
    if (!Number.isFinite(intervalMs) || intervalMs < GATEWAY_MIN_HEALTH_INTERVAL_MS || intervalMs > GATEWAY_MAX_HEALTH_INTERVAL_MS) {
        out.healthInterval = t("stacks.balancing.errors.healthInterval", {
            min: GATEWAY_MIN_HEALTH_INTERVAL_MS / 1000,
            max: GATEWAY_MAX_HEALTH_INTERVAL_MS / 1000,
        });
    }
    const timeoutSeconds = decimalValue(form.healthTimeoutSeconds);
    const timeoutMs = Number.isFinite(timeoutSeconds) ? secondsToMs(timeoutSeconds) : Number.NaN;
    if (!Number.isFinite(timeoutMs) || timeoutMs < GATEWAY_MIN_HEALTH_TIMEOUT_MS || timeoutMs > GATEWAY_MAX_HEALTH_TIMEOUT_MS) {
        out.healthTimeout = t("stacks.balancing.errors.healthTimeout", {
            min: GATEWAY_MIN_HEALTH_TIMEOUT_MS / 1000,
            max: GATEWAY_MAX_HEALTH_TIMEOUT_MS / 1000,
        });
    } else if (!out.healthInterval && timeoutMs > intervalMs) {
        out.healthTimeout = t("stacks.balancing.errors.healthTimeoutTooLong");
    }
    if (form.ingressMode === "port" && form.listenPort.trim() !== "") {
        const listenPort = integerValue(form.listenPort);
        if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
            out.listenPort = t("stacks.balancing.errors.listenPortInvalid");
        } else if (!props.status.gateway.portPool.includes(listenPort)) {
            out.listenPort = t("stacks.balancing.errors.listenPortNotInPool");
        } else if (props.status.routes.some((route) => route.id !== props.existingRoute?.id && route.listenPort === listenPort)) {
            out.listenPort = t("stacks.balancing.errors.listenPortUsed");
        }
    }
    if (form.tlsMode === "acme") {
        if (form.ingressMode === "port") {
            out.tlsMode = t("stacks.balancing.errors.tlsPortUnsupported");
        } else if (!acmeAllowed.value) {
            out.tlsMode = t("stacks.balancing.errors.acmeUnavailable");
        }
    } else if (form.tlsMode === "static") {
        if (form.ingressMode === "port") {
            out.tlsMode = t("stacks.balancing.errors.tlsPortUnsupported");
        } else {
            const staticErrors = validateGatewayStaticCertificateInput(form, { required: staticUploadRequired.value });
            if (staticErrors.certificatePem) {
                out.certificatePem = t(staticErrors.certificatePem);
            }
            if (staticErrors.privateKeyPem) {
                out.privateKeyPem = t(staticErrors.privateKeyPem);
            }
        }
    } else if (form.ingressMode === "port" && form.tlsMode !== "none" && form.tlsMode !== "external") {
        out.tlsMode = t("stacks.balancing.errors.tlsPortUnsupported");
    }
    return out;
});

function errorFor(field: string): string {
    return showErrors.value ? (errors.value[field] ?? "") : "";
}

function resetForm(): void {
    Object.assign(form, buildInitialState());
    showErrors.value = false;
    formError.value = "";
}

function onIngressModeChange(value: string): void {
    if (value !== "hostname" && value !== "port") {
        return;
    }
    const previousIngressMode = form.ingressMode;
    form.ingressMode = value;
    form.tlsMode = nextGatewayTlsModeAfterIngressChange(form.tlsMode, previousIngressMode, value);
    formError.value = "";
}

function onAlgorithmChange(value: string): void {
    if (isGatewayAlgorithm(value)) {
        form.algorithm = value;
    }
}

function onTlsChange(value: string): void {
    if (value !== "none" && value !== "external" && value !== "acme" && value !== "static") {
        return;
    }
    if (value === "acme" && (form.ingressMode !== "hostname" || !acmeAllowed.value)) {
        return;
    }
    if (value === "static" && form.ingressMode !== "hostname") {
        return;
    }
    form.tlsMode = value;
    formError.value = "";
}

async function onStaticCertificateFile(field: "certificatePem" | "privateKeyPem", event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) {
        return;
    }
    try {
        form[field] = await readFileAsText(file);
    } catch {
        formError.value = t("gateway.tls.errors.fileRead");
    } finally {
        input.value = "";
    }
}

function readFileAsText(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.addEventListener("load", () => resolve(typeof reader.result === "string" ? reader.result : ""));
        reader.addEventListener("error", () => reject(reader.error ?? new Error("file read failed")));
        reader.readAsText(file);
    });
}

function requestClose(): void {
    if (saving.value) {
        return;
    }
    emit("close");
}

async function save(): Promise<void> {
    if (saving.value) {
        return;
    }
    showErrors.value = true;
    formError.value = "";
    if (Object.keys(errors.value).length > 0) {
        return;
    }
    saving.value = true;
    const input = buildGatewayRouteInput(form, {
        stack: props.stackName,
        service: props.service.service,
        id: props.existingRoute?.id ?? null,
    });
    const res = await saveGatewayRoute(props.stackName, input, props.endpoint);
    if (!alive) {
        return;
    }
    saving.value = false;
    if (!res.ok) {
        formError.value = translateMessage(res.msg, res.msgi18n === true) || t("stacks.balancing.errors.save");
        return;
    }
    toastSuccess(t("stacks.balancing.toasts.saved"));
    emit("saved", res.status);
    emit("close");
}

watch(
    () => [props.open, props.existingRoute?.id ?? null, props.service.service, props.stackName, props.endpoint] as const,
    ([open]) => {
        if (open) {
            resetForm();
        }
    },
);

watch(form, () => {
    if (formError.value) {
        formError.value = "";
    }
});

onBeforeUnmount(() => {
    alive = false;
});
</script>

<style scoped>
.gw-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
}

.gw-form-desc {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.gw-form-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px 14px;
    align-items: start;
}

.gw-field-wide {
    grid-column: 1 / -1;
}

.gw-textarea {
    min-height: 84px;
    font-family: var(--font-mono);
    font-variant-ligatures: none;
}

.gw-cert-textarea {
    min-height: 110px;
    resize: vertical;
}

.gw-cert-file {
    margin-top: 6px;
    color: var(--muted);
    font-size: 11.5px;
}

.gw-check {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    min-width: 0;
    cursor: pointer;
}

.gw-check input {
    flex: none;
    margin-top: 2px;
    accent-color: var(--accent);
}

.gw-check-body {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.gw-check-label {
    color: var(--ink);
    font-size: 12px;
    font-weight: 550;
}

.gw-check-hint {
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.4;
}

.gw-form-error {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 0;
    padding: 9px 11px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 12px;
    line-height: 1.45;
}

@media (max-width: 560px) {
    .gw-form-grid {
        grid-template-columns: 1fr;
    }
}
</style>
