<template>
    <BaseModal :open="open" :title="t('gateway.publish.title')" size="md" :closable="!saving" footer-sticky @close="requestClose">
        <form class="gw-form" novalidate data-cy="gateway-publish-form" @submit.prevent="save">
            <p class="gw-form-desc">{{ t("gateway.publish.description") }}</p>

            <h3 class="gw-form-section">{{ t("gateway.publish.serviceSection") }}</h3>
            <div class="gw-form-grid">
                <BaseField :label="t('gateway.publish.node')" required>
                    <BaseSelect
                        :model-value="targetNode"
                        :options="nodeOptions"
                        :disabled="saving"
                        data-cy="gateway-publish-target-node"
                        @update:model-value="targetNode = $event"
                    />
                </BaseField>
                <BaseField :label="t('gateway.publish.stack')" required>
                    <BaseSelect
                        :model-value="stackName"
                        :options="stackOptions"
                        :disabled="saving || loadingServices"
                        data-cy="gateway-publish-stack"
                        @update:model-value="stackName = $event"
                    />
                </BaseField>
                <BaseField :label="t('gateway.publish.service')" required>
                    <BaseSelect
                        :model-value="serviceName"
                        :options="serviceOptionsForStack"
                        :disabled="saving || loadingServices"
                        data-cy="gateway-publish-service"
                        @update:model-value="serviceName = $event"
                    />
                </BaseField>
                <BaseField :label="t('stacks.balancing.fields.targetPort')" :hint="targetPortHint" required>
                    <BaseInput
                        id="gateway-publish-target-port"
                        v-model="targetPort"
                        type="number"
                        :disabled="saving || loadingServices"
                        mono
                        data-cy="gateway-publish-target-port"
                    />
                </BaseField>
            </div>
            <p v-if="loadingServices" class="gw-form-loading" role="status">
                <BaseSpinner size="sm" />
                <span>{{ t("gateway.publish.loadingServices") }}</span>
            </p>
            <p v-else-if="servicesError" class="gw-form-error" role="alert">
                <Icon name="alert" :size="15" />
                <span>{{ servicesError }}</span>
            </p>
            <p v-else-if="serviceOptions.length === 0" class="gw-form-note">{{ t("gateway.publish.noServices") }}</p>

            <h3 class="gw-form-section">{{ t("gateway.publish.ingressSection") }}</h3>
            <div class="gw-form-grid">
                <BaseField :label="t('gateway.publish.entryNode')" required>
                    <BaseSelect
                        :model-value="entryNode"
                        :options="nodeOptions"
                        :disabled="saving"
                        data-cy="gateway-publish-entry-node"
                        @update:model-value="entryNode = $event"
                    />
                </BaseField>
                <BaseField :label="t('stacks.balancing.fields.ingressMode')" required>
                    <BaseSelect
                        :model-value="ingressMode"
                        :options="ingressOptions"
                        :disabled="saving"
                        data-cy="gateway-publish-ingress-mode"
                        @update:model-value="onIngressModeChange"
                    />
                </BaseField>
                <p class="gw-form-note gw-field-wide" :class="{ 'is-remote': isRemote }" data-cy="gateway-publish-flow">
                    {{ flowHint }}
                </p>
                <BaseField
                    v-if="ingressMode === 'hostname'"
                    class="gw-field-wide"
                    :label="t('stacks.balancing.fields.hostnames')"
                    :hint="t('stacks.balancing.fields.hostnamesHint')"
                    required
                >
                    <BaseInput
                        id="gateway-publish-hostnames"
                        v-model="hostnamesInput"
                        :disabled="saving"
                        placeholder="app.example.com, api.example.com"
                        mono
                        data-cy="gateway-publish-hostnames"
                    />
                </BaseField>
                <BaseField v-else class="gw-field-wide" :label="t('stacks.balancing.fields.listenPort')">
                    <BaseSelect
                        :model-value="listenPort"
                        :options="listenPortOptions"
                        :disabled="saving"
                        data-cy="gateway-publish-listen-port"
                        @update:model-value="listenPort = $event"
                    />
                </BaseField>
                <BaseField :label="t('stacks.balancing.fields.tlsMode')">
                    <BaseSelect
                        :model-value="tlsMode"
                        :options="tlsOptions"
                        :disabled="saving"
                        data-cy="gateway-publish-tls-mode"
                        @update:model-value="onTlsModeChange"
                    />
                </BaseField>
            </div>

            <button type="button" class="gw-adv-toggle" :aria-expanded="showAdvanced" @click="showAdvanced = !showAdvanced">
                <Icon :name="showAdvanced ? 'chevron-down' : 'chevron-right'" :size="14" />
                <span>{{ t("gateway.publish.advanced") }}</span>
            </button>
            <div v-if="showAdvanced" class="gw-form-grid">
                <BaseField :label="t('stacks.balancing.fields.algorithm')">
                    <BaseSelect
                        :model-value="algorithm"
                        :options="algorithmOptions"
                        :disabled="saving"
                        data-cy="gateway-publish-algorithm"
                        @update:model-value="onAlgorithmChange"
                    />
                </BaseField>
                <BaseField :label="t('stacks.balancing.fields.healthPath')">
                    <BaseInput
                        id="gateway-publish-health-path"
                        v-model="healthPath"
                        :disabled="saving"
                        placeholder="/"
                        mono
                        data-cy="gateway-publish-health-path"
                    />
                </BaseField>
                <BaseField :label="t('stacks.balancing.fields.healthInterval')">
                    <BaseInput
                        id="gateway-publish-health-interval"
                        v-model="healthIntervalSeconds"
                        type="number"
                        :disabled="saving"
                        mono
                        data-cy="gateway-publish-health-interval"
                    />
                </BaseField>
                <BaseField :label="t('stacks.balancing.fields.healthTimeout')">
                    <BaseInput
                        id="gateway-publish-health-timeout"
                        v-model="healthTimeoutSeconds"
                        type="number"
                        :disabled="saving"
                        mono
                        data-cy="gateway-publish-health-timeout"
                    />
                </BaseField>
                <label class="gw-check gw-field-wide">
                    <input v-model="healthChecks" type="checkbox" :disabled="saving" data-cy="gateway-publish-health-checks" />
                    <span class="gw-check-body">
                        <span class="gw-check-label">{{ t("gateway.endpoint.fields.healthChecks") }}</span>
                        <span class="gw-check-hint">{{ t("gateway.endpoint.fields.healthChecksHint") }}</span>
                    </span>
                </label>
            </div>

            <label class="gw-check">
                <input v-model="enabled" type="checkbox" :disabled="saving" data-cy="gateway-publish-enabled" />
                <span class="gw-check-body">
                    <span class="gw-check-label">{{ t("stacks.balancing.fields.enabled") }}</span>
                    <span class="gw-check-hint">{{ t("stacks.balancing.fields.enabledHint") }}</span>
                </span>
            </label>

            <p v-if="formError" class="gw-form-error" role="alert" data-cy="gateway-publish-error">
                <Icon name="alert" :size="15" />
                <span>{{ formError }}</span>
            </p>
        </form>
        <template #footer>
            <BaseButton variant="secondary" :disabled="saving" data-cy="gateway-publish-cancel" @click="requestClose">
                {{ t("stacks.balancing.actions.cancel") }}
            </BaseButton>
            <BaseButton
                variant="primary"
                icon="save"
                :loading="saving"
                :disabled="saving || loadingServices || serviceOptions.length === 0"
                data-cy="gateway-publish-save"
                @click="save"
            >
                {{ saving ? phaseLabel : t("gateway.publish.action") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
    GATEWAY_DEFAULT_ALGORITHM,
    GATEWAY_DEFAULT_HEALTH_INTERVAL_MS,
    GATEWAY_DEFAULT_HEALTH_PATH,
    GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS,
    GATEWAY_MAX_HEALTH_INTERVAL_MS,
    GATEWAY_MAX_HEALTH_TIMEOUT_MS,
    GATEWAY_MAX_HOSTNAMES,
    GATEWAY_MIN_HEALTH_INTERVAL_MS,
    GATEWAY_MIN_HEALTH_TIMEOUT_MS,
    normalizeGatewayHealthPath,
    normalizeGatewayHostnames,
} from "../../../../common/gateway";
import type {
    GatewayAlgorithm,
    GatewayIngressMode,
    GatewayOverview,
    GatewayRoute,
    GatewayRouteInput,
    GatewayTlsMode,
} from "../../../../common/gateway";
import { getGatewayOverview, getGatewayStatus, saveGatewayRoute } from "../../lib/gateway";
import { availableGatewayPortOptions, parseGatewayHostnameInput, secondsToMs } from "../../lib/gateway-form";
import { translateMessage, useI18n } from "../../lib/i18n";
import type { SelectOption } from "../../lib/types";
import { currentNode, endpoints } from "../../stores/nodes";
import { requestStackList, stacksForEndpoint } from "../../stores/stacks";
import { toastSuccess } from "../../stores/toasts";
import BaseButton from "../ui/BaseButton.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import BaseSpinner from "../ui/BaseSpinner.vue";
import Icon from "../ui/Icon.vue";

interface ServiceOption {
    stack: string;
    service: string;
    ports: number[];
}

const LOCAL = "__local__";
const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (e: "close"): void; (e: "saved"): void }>();
const { t } = useI18n();

const targetNode = ref(LOCAL);
const entryNode = ref(LOCAL);
const stackName = ref("");
const serviceName = ref("");
const targetPort = ref("");
const ingressMode = ref<GatewayIngressMode>("hostname");
const hostnamesInput = ref("");
const listenPort = ref("");
const tlsMode = ref<GatewayTlsMode>("acme");
const algorithm = ref<GatewayAlgorithm>(GATEWAY_DEFAULT_ALGORITHM);
const healthChecks = ref(true);
const healthPath = ref(GATEWAY_DEFAULT_HEALTH_PATH);
const healthIntervalSeconds = ref(String(GATEWAY_DEFAULT_HEALTH_INTERVAL_MS / 1000));
const healthTimeoutSeconds = ref(String(GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS / 1000));
const enabled = ref(true);
const showAdvanced = ref(false);
const loadingServices = ref(false);
const servicesError = ref("");
const serviceOptions = ref<ServiceOption[]>([]);
const entryOverview = ref<GatewayOverview | null>(null);
const saving = ref(false);
const phase = ref<"backend" | "wait" | "entry" | "">("");
const formError = ref("");
let alive = true;
let serviceRequest = 0;
let entryRequest = 0;
let announceTimer: ReturnType<typeof setTimeout> | undefined;
let createdBackendId: string | null = null;

function endpointOf(value: string): string {
    return value === LOCAL ? "" : value;
}

function nodeLabelFor(endpoint: string): string {
    const found = endpoints.value.find((item) => item.endpoint === endpoint);
    return found?.name || endpoint || t("nodes.local");
}

const nodeOptions = computed<SelectOption[]>(() =>
    endpoints.value.map((item) => ({
        value: item.endpoint === "" ? LOCAL : item.endpoint,
        label: item.isLocal ? (item.name ? item.name + " · " + t("nodes.local") : t("nodes.local")) : item.name || item.endpoint,
    })),
);

const isRemote = computed(() => endpointOf(targetNode.value) !== endpointOf(entryNode.value));
const targetEndpoint = computed(() => endpointOf(targetNode.value));
const entryEndpoint = computed(() => endpointOf(entryNode.value));

const stackOptions = computed<SelectOption[]>(() => {
    const names = Array.from(new Set(serviceOptions.value.map((item) => item.stack))).sort((a, b) => a.localeCompare(b));
    return names.map((name) => ({ value: name, label: name }));
});

const serviceOptionsForStack = computed<SelectOption[]>(() =>
    serviceOptions.value
        .filter((item) => item.stack === stackName.value)
        .map((item) => ({ value: item.service, label: item.service }))
        .sort((a, b) => a.label.localeCompare(b.label)),
);

const selectedService = computed(
    () => serviceOptions.value.find((item) => item.stack === stackName.value && item.service === serviceName.value) ?? null,
);
const targetPortHint = computed(() =>
    selectedService.value && selectedService.value.ports.length > 0
        ? t("gateway.publish.detectedPorts", { ports: selectedService.value.ports.join(", ") })
        : "",
);

const ingressOptions = computed<SelectOption[]>(() => [
    { value: "hostname", label: t("stacks.balancing.fields.ingressHostname") },
    { value: "port", label: t("stacks.balancing.fields.ingressPort"), disabled: isRemote.value },
]);

const algorithmOptions = computed<SelectOption[]>(() => [
    { value: "least_conn", label: t("stacks.balancing.options.algorithmLeastConn") },
    { value: "round_robin", label: t("stacks.balancing.options.algorithmRoundRobin") },
]);

const entryGateway = computed(() => entryOverview.value?.gateway ?? null);
const acmeAllowed = computed(() => {
    const gateway = entryGateway.value;
    if (!gateway || gateway.httpPort === null || gateway.httpsPort === null) {
        return true;
    }
    return gateway.httpPort === 80 || gateway.httpsPort === 443;
});

const tlsOptions = computed<SelectOption[]>(() => [
    { value: "none", label: t("stacks.balancing.options.tlsNone") },
    { value: "external", label: t("stacks.balancing.options.tlsExternal") },
    { value: "acme", label: t("stacks.balancing.options.tlsAcme"), disabled: ingressMode.value !== "hostname" || !acmeAllowed.value },
]);

const entryPortPool = computed(() => entryOverview.value?.gateway.portPool ?? entryOverview.value?.settings.portPool ?? []);
const listenPortOptions = computed<SelectOption[]>(() => [
    { value: "", label: t("stacks.balancing.fields.listenPortAutomatic") },
    ...availableGatewayPortOptions(entryPortPool.value, entryOverview.value?.routes ?? [], null).map((port) => ({
        value: String(port),
        label: String(port),
    })),
]);

const flowHint = computed(() => {
    if (isRemote.value) {
        return t("gateway.publish.remoteHint", {
            entry: nodeLabelFor(entryEndpoint.value),
            node: nodeLabelFor(targetEndpoint.value),
        });
    }
    return t("gateway.publish.localHint", { node: nodeLabelFor(targetEndpoint.value) });
});

const phaseLabel = computed(() => {
    switch (phase.value) {
        case "backend":
            return t("gateway.publish.phases.backend");
        case "wait":
            return t("gateway.publish.phases.wait");
        case "entry":
            return t("gateway.publish.phases.entry");
        default:
            return t("gateway.publish.action");
    }
});

function buildBaseInput(): GatewayRouteInput {
    const hostnames = ingressMode.value === "hostname" ? parseGatewayHostnameInput(hostnamesInput.value) : [];
    const input: GatewayRouteInput = {
        kind: "stack",
        stack: stackName.value,
        service: serviceName.value,
        targetPort: Number(targetPort.value),
        ingressMode: ingressMode.value,
        hostnames,
        healthChecks: healthChecks.value,
        healthPath: healthPath.value.trim() || GATEWAY_DEFAULT_HEALTH_PATH,
        healthIntervalMs: secondsToMs(Number(healthIntervalSeconds.value)),
        healthTimeoutMs: secondsToMs(Number(healthTimeoutSeconds.value)),
        algorithm: algorithm.value,
        tlsMode: tlsMode.value,
        enabled: enabled.value,
    };
    if (ingressMode.value === "port" && String(listenPort.value).trim() !== "") {
        input.listenPort = Number(listenPort.value);
    }
    return input;
}

function validate(): string {
    if (!stackName.value || !serviceName.value) {
        return t("gateway.publish.errors.service");
    }
    const port = Number(targetPort.value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return t("stacks.balancing.errors.targetPort");
    }
    if (isRemote.value && ingressMode.value !== "hostname") {
        return t("gateway.publish.errors.remoteHostnameOnly");
    }
    if (ingressMode.value === "hostname") {
        const normalized = normalizeGatewayHostnames(parseGatewayHostnameInput(hostnamesInput.value));
        if (normalized.invalid.length > 0) {
            return t("stacks.balancing.errors.hostnamesInvalid", { host: normalized.invalid[0] });
        }
        if (normalized.hostnames.length === 0) {
            return t("stacks.balancing.errors.hostnamesRequired");
        }
        if (normalized.hostnames.length > GATEWAY_MAX_HOSTNAMES) {
            return t("stacks.balancing.errors.hostnamesTooMany", { max: GATEWAY_MAX_HOSTNAMES });
        }
    }
    if (!normalizeGatewayHealthPath(healthPath.value)) {
        return t("stacks.balancing.errors.healthPath");
    }
    const interval = secondsToMs(Number(healthIntervalSeconds.value));
    const timeout = secondsToMs(Number(healthTimeoutSeconds.value));
    if (!Number.isFinite(interval) || interval < GATEWAY_MIN_HEALTH_INTERVAL_MS || interval > GATEWAY_MAX_HEALTH_INTERVAL_MS) {
        return t("stacks.balancing.errors.healthInterval", {
            min: GATEWAY_MIN_HEALTH_INTERVAL_MS / 1000,
            max: GATEWAY_MAX_HEALTH_INTERVAL_MS / 1000,
        });
    }
    if (!Number.isFinite(timeout) || timeout < GATEWAY_MIN_HEALTH_TIMEOUT_MS || timeout > GATEWAY_MAX_HEALTH_TIMEOUT_MS) {
        return t("stacks.balancing.errors.healthTimeout", {
            min: GATEWAY_MIN_HEALTH_TIMEOUT_MS / 1000,
            max: GATEWAY_MAX_HEALTH_TIMEOUT_MS / 1000,
        });
    }
    if (timeout > interval) {
        return t("stacks.balancing.errors.healthTimeoutTooLong");
    }
    return "";
}

function applyDefaultsForIngress(): void {
    if (ingressMode.value === "port") {
        if (tlsMode.value === "acme") {
            tlsMode.value = "none";
        }
        if (isRemote.value) {
            ingressMode.value = "hostname";
        }
    } else if (tlsMode.value === "none" && acmeAllowed.value) {
        tlsMode.value = "acme";
    }
}

function ensureTlsAllowed(): void {
    if (ingressMode.value === "port" && tlsMode.value !== "none" && tlsMode.value !== "external") {
        tlsMode.value = "none";
    }
    if (tlsMode.value === "acme" && !acmeAllowed.value) {
        tlsMode.value = "none";
    }
}

function onIngressModeChange(value: string): void {
    ingressMode.value = value === "port" ? "port" : "hostname";
    applyDefaultsForIngress();
    ensureTlsAllowed();
    if (ingressMode.value === "port" && listenPort.value === "" && listenPortOptions.value.length > 1) {
        listenPort.value = listenPortOptions.value[1].value;
    }
}

function onTlsModeChange(value: string): void {
    if (value === "none" || value === "external" || value === "acme") {
        tlsMode.value = value;
    }
}

function onAlgorithmChange(value: string): void {
    if (value === "least_conn" || value === "round_robin") {
        algorithm.value = value;
    }
}

async function loadServices(): Promise<void> {
    const request = ++serviceRequest;
    loadingServices.value = true;
    servicesError.value = "";
    serviceOptions.value = [];
    stackName.value = "";
    serviceName.value = "";
    targetPort.value = "";
    const endpoint = endpointOf(targetNode.value);
    try {
        const listRes = await requestStackList(endpoint, { silent: true });
        if (request !== serviceRequest || !alive) {
            return;
        }
        if (!listRes.ok) {
            servicesError.value = translateMessage(listRes.msg, listRes.msgi18n === true) || t("gateway.publish.errors.loadServices");
            loadingServices.value = false;
            return;
        }
        const stacks = stacksForEndpoint(endpoint).filter((item) => item.name !== "impila-gateway" && !item.managedKind);
        const results = await Promise.all(
            stacks.map(async (item): Promise<ServiceOption[]> => {
                const statusRes = await getGatewayStatus(item.name, endpoint);
                if (!statusRes.ok || !statusRes.status) {
                    return [];
                }
                return statusRes.status.services.map((service) => ({
                    stack: item.name,
                    service: service.service,
                    ports: service.containerPorts,
                }));
            }),
        );
        if (request !== serviceRequest || !alive) {
            return;
        }
        serviceOptions.value = results.flat();
        loadingServices.value = false;
        if (serviceOptions.value.length > 0) {
            stackName.value = serviceOptions.value[0].stack;
        }
    } catch {
        if (request !== serviceRequest || !alive) {
            return;
        }
        servicesError.value = t("gateway.publish.errors.loadServices");
        loadingServices.value = false;
    }
}

async function loadEntryOverview(): Promise<void> {
    const request = ++entryRequest;
    const res = await getGatewayOverview(endpointOf(entryNode.value));
    if (request !== entryRequest || !alive) {
        return;
    }
    entryOverview.value = res.ok ? (res.overview ?? null) : null;
    ensureTlsAllowed();
}

watch(
    () => props.open,
    (open) => {
        if (!open) {
            return;
        }
        createdBackendId = null;
        phase.value = "";
        saving.value = false;
        formError.value = "";
        servicesError.value = "";
        showAdvanced.value = false;
        ingressMode.value = "hostname";
        hostnamesInput.value = "";
        listenPort.value = "";
        tlsMode.value = "acme";
        algorithm.value = GATEWAY_DEFAULT_ALGORITHM;
        healthChecks.value = true;
        healthPath.value = GATEWAY_DEFAULT_HEALTH_PATH;
        healthIntervalSeconds.value = String(GATEWAY_DEFAULT_HEALTH_INTERVAL_MS / 1000);
        healthTimeoutSeconds.value = String(GATEWAY_DEFAULT_HEALTH_TIMEOUT_MS / 1000);
        enabled.value = true;
        entryNode.value = LOCAL;
        targetNode.value = currentNode.value?.endpoint ? currentNode.value.endpoint : LOCAL;
        void loadServices();
        void loadEntryOverview();
    },
);

watch(targetNode, () => {
    if (!props.open) {
        return;
    }
    if (isRemote.value && ingressMode.value === "port") {
        ingressMode.value = "hostname";
        applyDefaultsForIngress();
    }
    void loadServices();
});

watch(entryNode, () => {
    if (!props.open) {
        return;
    }
    if (isRemote.value && ingressMode.value === "port") {
        ingressMode.value = "hostname";
    }
    applyDefaultsForIngress();
    void loadEntryOverview();
});

watch(stackName, () => {
    const first = serviceOptionsForStack.value[0];
    if (!serviceName.value || !serviceOptionsForStack.value.some((item) => item.value === serviceName.value)) {
        serviceName.value = first?.value ?? "";
    }
});

watch(serviceName, () => {
    const selected = selectedService.value;
    if (selected && selected.ports.length > 0) {
        targetPort.value = String(selected.ports[0]);
    }
});

watch(tlsMode, () => {
    ensureTlsAllowed();
});

watch([hostnamesInput, targetPort, healthPath, healthIntervalSeconds, healthTimeoutSeconds], () => {
    if (formError.value) {
        formError.value = "";
    }
});

function requestClose(): void {
    if (saving.value) {
        return;
    }
    emit("close");
}

function waitForBackendAnnouncement(backendId: string): Promise<boolean> {
    return new Promise((resolve) => {
        let attempts = 0;
        const check = async () => {
            if (!alive) {
                resolve(false);
                return;
            }
            attempts += 1;
            const res = await getGatewayOverview(endpointOf(entryNode.value));
            const found =
                res.ok &&
                (res.overview?.remoteRoutes ?? []).some((remote) => remote.id === backendId && remote.role === "backend" && remote.enabled);
            if (found) {
                resolve(true);
                return;
            }
            if (attempts >= 30) {
                resolve(false);
                return;
            }
            announceTimer = setTimeout(() => void check(), 500);
        };
        void check();
    });
}

async function save(): Promise<void> {
    if (saving.value) {
        return;
    }
    formError.value = validate();
    if (formError.value) {
        return;
    }
    saving.value = true;
    const target = endpointOf(targetNode.value);
    const entry = endpointOf(entryNode.value);
    const base = buildBaseInput();
    try {
        if (!isRemote.value) {
            const res = await saveGatewayRoute(stackName.value, { ...base, role: "local" }, target);
            if (!alive) {
                return;
            }
            if (!res.ok) {
                formError.value = translateMessage(res.msg, res.msgi18n === true) || t("gateway.publish.errors.save");
                saving.value = false;
                return;
            }
            toastSuccess(t("gateway.publish.saved"));
            emit("saved");
            emit("close");
            return;
        }

        let backendId = createdBackendId;
        if (!backendId) {
            phase.value = "backend";
            const res = await saveGatewayRoute(stackName.value, { ...base, role: "backend" }, target);
            if (!alive) {
                return;
            }
            if (!res.ok || !res.route) {
                formError.value = translateMessage(res.msg, res.msgi18n === true) || t("gateway.publish.errors.backend");
                saving.value = false;
                phase.value = "";
                return;
            }
            backendId = res.route.id;
            createdBackendId = backendId;
        }
        phase.value = "wait";
        const announced = await waitForBackendAnnouncement(backendId);
        if (!alive) {
            return;
        }
        if (!announced) {
            formError.value = t("gateway.publish.errors.noAnnouncement", {
                entry: nodeLabelFor(entry),
            });
            saving.value = false;
            phase.value = "";
            return;
        }
        phase.value = "entry";
        const entryRes = await saveGatewayRoute(
            stackName.value,
            {
                joinRouteId: backendId,
                role: "entry",
                stack: stackName.value,
                service: serviceName.value,
                targetPort: Number(targetPort.value),
                enabled: enabled.value,
            },
            entry,
        );
        if (!alive) {
            return;
        }
        if (!entryRes.ok) {
            formError.value = translateMessage(entryRes.msg, entryRes.msgi18n === true) || t("gateway.publish.errors.entry");
            saving.value = false;
            phase.value = "";
            return;
        }
        toastSuccess(t("gateway.publish.saved"));
        emit("saved");
        emit("close");
    } catch (error) {
        if (alive) {
            formError.value = t("gateway.publish.errors.save");
            saving.value = false;
            phase.value = "";
        }
    }
}

// Stop any pending announcement poll when the modal closes.
watch(
    () => props.open,
    (open) => {
        if (!open && announceTimer !== undefined) {
            clearTimeout(announceTimer);
            announceTimer = undefined;
        }
    },
);
</script>

<style scoped>
.gw-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
}

.gw-form-desc,
.gw-form-note {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.gw-form-note {
    padding: 8px 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--surface-2, transparent);
}

.gw-form-note.is-remote {
    border-color: var(--accent-line, var(--line));
}

.gw-form-section {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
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

.gw-form-loading {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    color: var(--muted);
    font-size: 12px;
}

.gw-adv-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    align-self: flex-start;
    padding: 2px 0;
    border: 0;
    background: none;
    color: var(--muted);
    font-size: 12px;
    font-weight: 550;
    cursor: pointer;
}

.gw-adv-toggle:hover {
    color: var(--ink);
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
