<template>
    <BaseModal :open="open" :title="t('gateway.join.title')" size="md" :closable="!saving" footer-sticky @close="requestClose">
        <form class="gw-form" novalidate data-cy="gateway-join-form" @submit.prevent="save">
            <p class="gw-form-desc">
                {{ t("gateway.join.description", { peer: remote.peerName || remote.peerNodeId }) }}
            </p>
            <div class="gw-form-grid">
                <BaseField
                    id="gateway-join-stack"
                    class="gw-field-wide"
                    :label="t('gateway.join.fields.stack')"
                    :hint="t('gateway.join.fields.stackHint')"
                    :error="errorFor('stack')"
                    required
                >
                    <BaseInput
                        id="gateway-join-stack"
                        v-model="form.stack"
                        :disabled="saving"
                        :invalid="Boolean(errorFor('stack'))"
                        maxlength="128"
                        mono
                        data-cy="gateway-join-stack"
                    />
                </BaseField>
                <BaseField
                    id="gateway-join-service"
                    :label="t('gateway.join.fields.service')"
                    :hint="t('gateway.join.fields.serviceHint')"
                    :error="errorFor('service')"
                    required
                >
                    <BaseInput
                        id="gateway-join-service"
                        v-model="form.service"
                        :disabled="saving"
                        :invalid="Boolean(errorFor('service'))"
                        maxlength="128"
                        mono
                        data-cy="gateway-join-service"
                    />
                </BaseField>
                <BaseField
                    id="gateway-join-target-port"
                    :label="t('gateway.join.fields.targetPort')"
                    :hint="t('gateway.join.fields.targetPortHint')"
                    :error="errorFor('targetPort')"
                    required
                >
                    <BaseInput
                        id="gateway-join-target-port"
                        v-model="form.targetPort"
                        type="number"
                        :disabled="saving"
                        :invalid="Boolean(errorFor('targetPort'))"
                        mono
                        data-cy="gateway-join-target-port"
                    />
                </BaseField>
                <label class="gw-check gw-field-wide">
                    <input v-model="form.enabled" type="checkbox" :disabled="saving" data-cy="gateway-join-enabled" />
                    <span class="gw-check-body">
                        <span class="gw-check-label">{{ t("gateway.join.fields.enabled") }}</span>
                        <span class="gw-check-hint">{{ t("gateway.join.fields.enabledHint") }}</span>
                    </span>
                </label>
                <div class="gw-field-wide gw-ingress" data-cy="gateway-join-ingress">
                    <span class="label">{{ t("gateway.join.fields.ingress") }}</span>
                    <dl class="gw-ingress-facts">
                        <div v-for="fact in ingressFacts" :key="fact.key" class="gw-ingress-fact">
                            <dt class="label">{{ fact.label }}</dt>
                            <dd :class="{ mono: fact.mono }">{{ fact.value }}</dd>
                        </div>
                    </dl>
                </div>
            </div>
            <p v-if="formError" class="gw-form-error" role="alert" data-cy="gateway-join-form-error">
                <Icon name="alert" :size="15" />
                <span>{{ formError }}</span>
            </p>
        </form>
        <template #footer>
            <BaseButton variant="secondary" :disabled="saving" data-cy="gateway-join-cancel" @click="requestClose">
                {{ t("stacks.balancing.actions.cancel") }}
            </BaseButton>
            <BaseButton variant="primary" icon="link" :loading="saving" :disabled="saving" data-cy="gateway-join-save" @click="save">
                {{ t("gateway.shared.join") }}
            </BaseButton>
        </template>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import type { GatewayAlgorithm, GatewayRemoteRoute, GatewayStatus, GatewayTlsMode } from "../../../../common/gateway";
import { saveGatewayRoute } from "../../lib/gateway";
import { buildGatewayJoinRouteInput, defaultGatewayJoinRouteFormState, validateGatewayJoinRouteFormState } from "../../lib/gateway-admin";
import type { GatewayJoinRouteFormState } from "../../lib/gateway-admin";
import { msToSeconds } from "../../lib/gateway-form";
import { translateMessage, useI18n } from "../../lib/i18n";
import { toastSuccess } from "../../stores/toasts";
import BaseButton from "../ui/BaseButton.vue";
import BaseField from "../ui/BaseField.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseModal from "../ui/BaseModal.vue";
import Icon from "../ui/Icon.vue";

interface IngressFact {
    key: string;
    label: string;
    value: string;
    mono: boolean;
}

const props = withDefaults(
    defineProps<{
        open: boolean;
        remote: GatewayRemoteRoute;
        /** Optional local stack prefill; defaults to the announced stack. */
        stack?: string;
        /** Optional local service prefill; defaults to the announced service. */
        service?: string;
        /** WS endpoint for the local stack route. */
        endpoint?: string;
    }>(),
    { stack: "", service: "", endpoint: "" },
);

const emit = defineEmits<{
    (e: "close"): void;
    (e: "saved", result: { status?: GatewayStatus }): void;
}>();

const { t } = useI18n();

const saving = ref(false);
const showErrors = ref(false);
const formError = ref("");
let alive = true;

function buildInitialState(): GatewayJoinRouteFormState {
    return defaultGatewayJoinRouteFormState(props.remote, {
        stack: props.stack || null,
        service: props.service || null,
    });
}

const form = reactive<GatewayJoinRouteFormState>(buildInitialState());

function tlsLabel(mode: GatewayTlsMode): string {
    switch (mode) {
        case "external":
            return t("stacks.balancing.options.tlsExternal");
        case "acme":
            return t("stacks.balancing.options.tlsAcme");
        case "static":
            return t("stacks.balancing.options.tlsStatic");
        case "none":
            return t("stacks.balancing.options.tlsNone");
        default:
            return mode;
    }
}

function algorithmLabel(algorithm: GatewayAlgorithm): string {
    return algorithm === "round_robin"
        ? t("stacks.balancing.options.algorithmRoundRobin")
        : t("stacks.balancing.options.algorithmLeastConn");
}

function healthSeconds(ms: number): string {
    return String(msToSeconds(Number.isFinite(ms) && ms > 0 ? ms : 0));
}

const ingressFacts = computed<IngressFact[]>(() => {
    const remote = props.remote;
    const hostnames = remote.hostnames.filter((hostname) => hostname.length > 0);
    const ingress =
        remote.ingressMode === "port"
            ? t("stacks.balancing.services.port", { port: remote.listenPort === null ? "—" : remote.listenPort })
            : hostnames.length > 0
              ? hostnames.join(", ")
              : "—";
    return [
        { key: "peer", label: t("gateway.join.fields.peer"), value: remote.peerName || remote.peerNodeId, mono: false },
        { key: "hostnames", label: t("gateway.join.fields.hostnames"), value: ingress, mono: true },
        { key: "tlsMode", label: t("gateway.join.fields.tlsMode"), value: tlsLabel(remote.tlsMode), mono: false },
        { key: "algorithm", label: t("gateway.join.fields.algorithm"), value: algorithmLabel(remote.algorithm), mono: false },
        {
            key: "healthChecks",
            label: t("gateway.join.fields.healthChecks"),
            value: remote.healthChecks ? t("gateway.join.fields.healthChecksEnabled") : t("gateway.join.fields.healthChecksDisabled"),
            mono: false,
        },
        { key: "healthPath", label: t("gateway.join.fields.healthPath"), value: remote.healthPath, mono: true },
        {
            key: "healthInterval",
            label: t("gateway.join.fields.healthInterval"),
            value: t("gateway.join.fields.healthIntervalValue", { seconds: healthSeconds(remote.healthIntervalMs) }),
            mono: true,
        },
        {
            key: "healthTimeout",
            label: t("gateway.join.fields.healthTimeout"),
            value: t("gateway.join.fields.healthTimeoutValue", { seconds: healthSeconds(remote.healthTimeoutMs) }),
            mono: true,
        },
    ];
});

const errors = computed<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const [field, key] of Object.entries(validateGatewayJoinRouteFormState(form))) {
        out[field] = t(key);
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
        formError.value = t("gateway.join.errors.fixErrors");
        return;
    }
    saving.value = true;
    const input = buildGatewayJoinRouteInput(form, props.remote);
    const res = await saveGatewayRoute(input.stack, input, props.endpoint);
    if (!alive) {
        return;
    }
    saving.value = false;
    if (!res.ok) {
        formError.value = translateMessage(res.msg, res.msgi18n === true) || t("gateway.join.errors.save");
        return;
    }
    toastSuccess(t("gateway.join.saved"));
    emit("saved", { status: res.status });
    emit("close");
}

watch(
    () => [props.open, props.remote.id, props.stack, props.service] as const,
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

.gw-ingress {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 11px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--raised);
    min-width: 0;
}

.gw-ingress-facts {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px 14px;
    margin: 0;
}

.gw-ingress-fact {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.gw-ingress-fact dd {
    margin: 0;
    font-size: 12px;
    overflow-wrap: anywhere;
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
    .gw-form-grid,
    .gw-ingress-facts {
        grid-template-columns: 1fr;
    }
}
</style>
