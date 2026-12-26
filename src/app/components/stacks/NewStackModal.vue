<template>
    <BaseModal :open="open" :title="t('stacks.new.title')" size="lg" :closable="!processing" @close="onClose">
        <div class="new-stack">
            <div v-if="deploying || deployOutput.length > 0" class="new-progress">
                <StackOperationPanel :running="deploying" :output="deployOutput" :stopping="stopping" @stop="onStopDeploy" />
            </div>
            <fieldset class="new-fields" :disabled="processing">
                <div class="new-grid">
                    <BaseField id="new-stack-name" :label="t('stackName')" :hint="t('stacks.new.nameHint')">
                        <BaseInput
                            id="new-stack-name"
                            v-model="name"
                            :placeholder="t('stacks.new.namePlaceholder')"
                            :disabled="processing"
                            @blur="normalizeName"
                        />
                    </BaseField>
                    <BaseField id="new-stack-endpoint" :label="t('stacks.new.endpoint')">
                        <BaseSelect id="new-stack-endpoint" v-model="selectedEndpoint" :options="endpointOptions" :disabled="processing" />
                    </BaseField>
                </div>

                <section class="new-section">
                    <h3 class="section-label">{{ t("stacks.new.tags") }}</h3>
                    <p class="new-tags-hint">{{ t("stacks.new.tagsHint") }}</p>
                    <div v-if="availableTags.length > 0" class="new-tags">
                        <label v-for="tag in availableTags" :key="tag.id" class="new-tag">
                            <input
                                type="checkbox"
                                :checked="selectedTags.includes(tag.name)"
                                :disabled="processing"
                                data-cy="new-stack-tag"
                                @change="toggleTag(tag.name)"
                            />
                            <BaseBadge tone="neutral">{{ tag.name }}</BaseBadge>
                        </label>
                    </div>
                    <p v-else-if="session.role === 'user'" class="new-empty">{{ t("stacks.new.noTags") }}</p>
                </section>

                <section class="new-section">
                    <div class="new-section-head">
                        <h3 class="section-label">{{ t("stacks.new.services") }}</h3>
                        <span class="new-count">{{ t("stacks.serviceCount", services.length) }}</span>
                    </div>
                    <div class="new-add-row">
                        <BaseInput
                            v-model="newServiceName"
                            :placeholder="t('stacks.new.serviceNamePlaceholder')"
                            :aria-label="t('stacks.new.serviceNamePlaceholder')"
                            :disabled="processing"
                            @keyup.enter.prevent="addService"
                        />
                        <BaseButton variant="secondary" icon="plus" :disabled="processing" @click="addService">
                            {{ t("stacks.new.addService") }}
                        </BaseButton>
                    </div>
                    <p v-if="services.length === 0" class="new-empty">{{ t("stacks.new.noServices") }}</p>
                    <article v-for="(service, index) in services" :key="service.name" class="new-svc">
                        <header class="new-svc-head">
                            <span class="new-svc-name mono">{{ service.name }}</span>
                            <BaseIconButton
                                icon="trash"
                                :label="t('stacks.new.removeService', { name: service.name })"
                                :disabled="processing"
                                @click="removeService(service.name)"
                            />
                        </header>
                        <div class="new-svc-grid">
                            <BaseField :id="'new-service-image-' + index" :label="t('dockerImage')">
                                <BaseInput
                                    :id="'new-service-image-' + index"
                                    v-model="service.image"
                                    mono
                                    :placeholder="t('stacks.new.imagePlaceholder')"
                                    :disabled="processing"
                                />
                            </BaseField>
                            <BaseField :id="'new-service-restart-' + index" :label="t('restartPolicy')">
                                <BaseSelect
                                    :id="'new-service-restart-' + index"
                                    v-model="service.restart"
                                    :options="restartOptions"
                                    :disabled="processing"
                                />
                            </BaseField>
                        </div>
                        <div class="new-array-grid">
                            <div v-for="field in arrayFields" :key="field.key" class="new-array">
                                <BaseField :label="field.label">
                                    <div v-for="(item, itemIndex) in service[field.key]" :key="itemIndex" class="new-array-row">
                                        <BaseInput
                                            :model-value="item"
                                            :placeholder="field.placeholder"
                                            :aria-label="field.label"
                                            :disabled="processing"
                                            @update:model-value="setArrayValue(service, field.key, itemIndex, $event)"
                                            @keyup.enter.prevent="addArrayItem(service, field.key)"
                                        />
                                        <BaseIconButton
                                            icon="x"
                                            :label="t('stacks.new.removeItem')"
                                            :size="15"
                                            :disabled="processing"
                                            @click="removeArrayItem(service, field.key, itemIndex)"
                                        />
                                    </div>
                                    <BaseButton
                                        variant="ghost"
                                        size="sm"
                                        icon="plus"
                                        :disabled="processing"
                                        @click="addArrayItem(service, field.key)"
                                    >
                                        {{ field.addLabel }}
                                    </BaseButton>
                                </BaseField>
                            </div>
                        </div>
                    </article>
                </section>

                <section class="new-section">
                    <h3 class="section-label">{{ t("extra") }}</h3>
                    <div class="new-array">
                        <BaseField :label="t('stacks.new.urls')">
                            <div v-for="(url, index) in urls" :key="index" class="new-array-row">
                                <BaseInput
                                    :model-value="url"
                                    :placeholder="t('stacks.new.urlPlaceholder')"
                                    :aria-label="t('stacks.new.urls')"
                                    :disabled="processing"
                                    @update:model-value="setUrl(index, $event)"
                                    @keyup.enter.prevent="addUrl"
                                />
                                <BaseIconButton
                                    icon="x"
                                    :label="t('stacks.new.removeItem')"
                                    :size="15"
                                    :disabled="processing"
                                    @click="removeUrl(index)"
                                />
                            </div>
                            <BaseButton variant="ghost" size="sm" icon="plus" :disabled="processing" @click="addUrl">
                                {{ t("stacks.new.addUrl") }}
                            </BaseButton>
                        </BaseField>
                    </div>
                </section>
            </fieldset>

            <footer class="new-foot">
                <BaseButton variant="secondary" :disabled="processing" @click="onClose">
                    {{ t("cancel") }}
                </BaseButton>
                <span class="new-foot-spacer"></span>
                <BaseButton variant="secondary" :loading="saving" :disabled="processing" @click="onSave">
                    {{ t("saveStackDraft") }}
                </BaseButton>
                <BaseButton variant="secondary" :loading="deploying" :disabled="processing" @click="onDeploy(true)">
                    {{ t("deployStackBuild") }}
                </BaseButton>
                <BaseButton variant="primary" icon="play" :loading="deploying" :disabled="processing" @click="onDeploy(false)">
                    {{ t("deployStack") }}
                </BaseButton>
            </footer>
        </div>
    </BaseModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Document } from "yaml";
import { copyYAMLComments, getComposeTerminalName } from "../../../../common/util-common";
import { onAgentEvent } from "../../lib/socket";
import { useI18n } from "../../lib/i18n";
import { endpoints, nodes } from "../../stores/nodes";
import { deployStack, getStackEntry, saveStack, stopStackOperation } from "../../stores/stacks";
import { getMyAccess } from "../../lib/access";
import { session } from "../../stores/session";
import { toastError } from "../../stores/toasts";
import BaseBadge from "../ui/BaseBadge.vue";
import BaseButton from "../ui/BaseButton.vue";
import BaseField from "../ui/BaseField.vue";
import BaseIconButton from "../ui/BaseIconButton.vue";
import BaseInput from "../ui/BaseInput.vue";
import BaseModal from "../ui/BaseModal.vue";
import BaseSelect from "../ui/BaseSelect.vue";
import StackOperationPanel from "./StackOperationPanel.vue";
import { stripAnsi } from "./stackWorkspace";
import type { AccessTag, SelectOption } from "../../lib/types";

type ArrayFieldKey = "ports" | "volumes" | "environment" | "networks" | "dependsOn";

interface NewService {
    name: string;
    image: string;
    restart: string;
    ports: string[];
    volumes: string[];
    environment: string[];
    networks: string[];
    dependsOn: string[];
}

interface ArrayField {
    key: ArrayFieldKey;
    label: string;
    placeholder: string;
    addLabel: string;
}

const props = defineProps<{ open: boolean }>();

const emit = defineEmits<{
    (e: "close"): void;
    (e: "created", payload: { name: string; endpoint: string }): void;
}>();

const { t } = useI18n();

const defaultTemplate = [
    "services:",
    "  nginx:",
    "    image: nginx:latest",
    "    restart: unless-stopped",
    "    ports:",
    '      - "8080:80"',
    "",
].join("\n");
const defaultTemplateDoc = new Document(defaultTemplate);
const defaultEnv = "# VARIABLE=value #comment";
const stackNamePattern = /^[a-z0-9_-]+$/;

const name = ref("");
const selectedEndpoint = ref("");
const services = ref<NewService[]>([]);
const urls = ref<string[]>([]);
const newServiceName = ref("");
const saving = ref(false);
const deploying = ref(false);
const stopping = ref(false);
const deployOutput = ref("");
const deployTerminalName = ref("");
const deployingStackName = ref("");
const availableTags = ref<AccessTag[]>([]);
const selectedTags = ref<string[]>([]);
const allowedInstances = ref<string[]>([]);

const processing = computed(() => saving.value || deploying.value);

const endpointOptions = computed<SelectOption[]>(() =>
    endpoints.value
        .filter((item) => allowedInstances.value.includes(item.endpoint))
        .map((item) => ({
            value: item.endpoint,
            label: item.isLocal ? t("appShell.nodes.local") : item.name,
            disabled: item.status !== "online",
        })),
);

const restartOptions = computed<SelectOption[]>(() => [
    {
        value: "unless-stopped",
        label: t("restartPolicyUnlessStopped"),
    },
    {
        value: "always",
        label: t("restartPolicyAlways"),
    },
    {
        value: "on-failure",
        label: t("restartPolicyOnFailure"),
    },
    {
        value: "no",
        label: t("restartPolicyNo"),
    },
]);

const arrayFields = computed<ArrayField[]>(() => [
    {
        key: "ports",
        label: t("stacks.new.ports"),
        placeholder: t("stacks.new.portPlaceholder"),
        addLabel: t("stacks.new.addPort"),
    },
    {
        key: "volumes",
        label: t("stacks.new.volumes"),
        placeholder: t("stacks.new.volumePlaceholder"),
        addLabel: t("stacks.new.addVolume"),
    },
    {
        key: "environment",
        label: t("stacks.new.environment"),
        placeholder: t("stacks.new.environmentPlaceholder"),
        addLabel: t("stacks.new.addEnvironment"),
    },
    {
        key: "networks",
        label: t("stacks.new.networks"),
        placeholder: t("stacks.new.networkPlaceholder"),
        addLabel: t("stacks.new.addNetwork"),
    },
    {
        key: "dependsOn",
        label: t("stacks.new.dependsOn"),
        placeholder: t("stacks.new.dependsOnPlaceholder"),
        addLabel: t("stacks.new.addDependency"),
    },
]);

function emptyService(serviceName: string): NewService {
    return {
        name: serviceName,
        image: "",
        restart: "unless-stopped",
        ports: [],
        volumes: [],
        environment: [],
        networks: [],
        dependsOn: [],
    };
}

function resetForm(): void {
    name.value = "";
    selectedEndpoint.value = nodes.currentEndpoint;
    services.value = [
        {
            name: "nginx",
            image: "nginx:latest",
            restart: "unless-stopped",
            ports: ["8080:80"],
            volumes: [],
            environment: [],
            networks: [],
            dependsOn: [],
        },
    ];
    urls.value = [];
    newServiceName.value = "";
    deployOutput.value = "";
    deployTerminalName.value = "";
    deployingStackName.value = "";
    stopping.value = false;
    availableTags.value = [];
    selectedTags.value = [];
}

async function loadAccess(): Promise<void> {
    const res = await getMyAccess();
    if (!res.ok) {
        availableTags.value = [];
        // Fail closed: never offer endpoints the user has not been granted.
        allowedInstances.value = [""];
        if (!allowedInstances.value.includes(selectedEndpoint.value)) {
            selectedEndpoint.value = "";
        }
        return;
    }
    availableTags.value = (res.tags ?? []).filter((tag) => tag.canCreate);
    selectedTags.value = selectedTags.value.filter((tagName) => availableTags.value.some((tag) => tag.name === tagName));
    allowedInstances.value = (res.instances ?? []).map((item) => item.endpoint);
    if (!allowedInstances.value.includes(selectedEndpoint.value)) {
        const current = nodes.currentEndpoint;
        selectedEndpoint.value = allowedInstances.value.includes(current) ? current : (allowedInstances.value[0] ?? "");
    }
}

function toggleTag(tagName: string): void {
    const index = selectedTags.value.indexOf(tagName);
    if (index === -1) {
        selectedTags.value = [...selectedTags.value, tagName];
    } else {
        selectedTags.value = selectedTags.value.filter((item) => item !== tagName);
    }
}

watch(
    () => props.open,
    (open) => {
        if (open) {
            resetForm();
            void loadAccess();
        }
    },
    {
        immediate: true,
    },
);

function normalizeName(): void {
    name.value = name.value.trim().toLowerCase();
}

function addService(): void {
    const value = newServiceName.value.trim();
    if (!value) {
        toastError(t("stacks.new.emptyServiceName"));
        return;
    }
    if (services.value.some((service) => service.name === value)) {
        toastError(t("stacks.new.duplicateService"));
        return;
    }
    services.value.push(emptyService(value));
    newServiceName.value = "";
}

function removeService(serviceName: string): void {
    services.value = services.value.filter((service) => service.name !== serviceName);
}

function addArrayItem(service: NewService, key: ArrayFieldKey): void {
    service[key].push("");
}

function setArrayValue(service: NewService, key: ArrayFieldKey, index: number, value: string): void {
    service[key][index] = value;
}

function removeArrayItem(service: NewService, key: ArrayFieldKey, index: number): void {
    service[key].splice(index, 1);
}

function addUrl(): void {
    urls.value.push("");
}

function setUrl(index: number, value: string): void {
    urls.value[index] = value;
}

function removeUrl(index: number): void {
    urls.value.splice(index, 1);
}

function cleanArray(items: string[]): string[] {
    return items.map((item) => item.trim()).filter((item) => item.length > 0);
}

function buildYAML(): string {
    const serviceMap: Record<string, unknown> = {};
    for (const service of services.value) {
        const entry: Record<string, unknown> = {};
        if (service.image.trim()) {
            entry.image = service.image.trim();
        }
        if (service.restart) {
            entry.restart = service.restart;
        }
        const ports = cleanArray(service.ports);
        if (ports.length > 0) {
            entry.ports = ports;
        }
        const volumes = cleanArray(service.volumes);
        if (volumes.length > 0) {
            entry.volumes = volumes;
        }
        const environment = cleanArray(service.environment);
        if (environment.length > 0) {
            entry.environment = environment;
        }
        const networks = cleanArray(service.networks);
        if (networks.length > 0) {
            entry.networks = networks;
        }
        const dependsOn = cleanArray(service.dependsOn);
        if (dependsOn.length > 0) {
            entry.depends_on = dependsOn;
        }
        serviceMap[service.name] = entry;
    }
    const config: Record<string, unknown> = {
        services: serviceMap,
    };
    const cleanUrls = cleanArray(urls.value);
    if (cleanUrls.length > 0) {
        config["x-dockge"] = {
            urls: cleanUrls,
        };
    }
    const doc = new Document(config);
    copyYAMLComments(doc, defaultTemplateDoc);
    return doc.toString();
}

function validate(): string | null {
    if (services.value.length === 0) {
        return t("stacks.new.noServices");
    }
    let targetName = name.value.trim().toLowerCase();
    if (!targetName) {
        targetName = services.value[0].name;
    }
    if (!stackNamePattern.test(targetName)) {
        return t("stacks.new.invalidName");
    }
    if (getStackEntry(targetName, selectedEndpoint.value)) {
        return t("stacks.new.nameExists");
    }
    return null;
}

function buildPayload(): { name: string; yaml: string } | null {
    const error = validate();
    if (error) {
        toastError(error);
        return null;
    }
    if (session.role !== "admin" && selectedTags.value.length === 0) {
        toastError(t("stacks.new.tagsRequired"));
        return null;
    }
    let targetName = name.value.trim().toLowerCase();
    if (!targetName) {
        targetName = services.value[0].name;
    }
    return {
        name: targetName,
        yaml: buildYAML(),
    };
}

function onClose(): void {
    if (processing.value) {
        return;
    }
    emit("close");
}

async function onSave(): Promise<void> {
    if (processing.value) {
        return;
    }
    const payload = buildPayload();
    if (!payload) {
        return;
    }
    saving.value = true;
    try {
        const res = await saveStack(payload.name, payload.yaml, defaultEnv, true, selectedEndpoint.value, selectedTags.value);
        if (res.ok) {
            emit("created", {
                name: payload.name,
                endpoint: selectedEndpoint.value,
            });
        }
    } finally {
        saving.value = false;
    }
}

async function onDeploy(build: boolean): Promise<void> {
    if (processing.value) {
        return;
    }
    const payload = buildPayload();
    if (!payload) {
        return;
    }
    deploying.value = true;
    stopping.value = false;
    deployOutput.value = "";
    deployTerminalName.value = getComposeTerminalName(selectedEndpoint.value, payload.name);
    deployingStackName.value = payload.name;
    try {
        const res = await deployStack(payload.name, payload.yaml, defaultEnv, true, build, selectedEndpoint.value, selectedTags.value);
        if (res.ok) {
            emit("created", {
                name: payload.name,
                endpoint: selectedEndpoint.value,
            });
        }
    } finally {
        deploying.value = false;
        stopping.value = false;
        deployTerminalName.value = "";
        deployingStackName.value = "";
    }
}

async function onStopDeploy(): Promise<void> {
    if (stopping.value || !deployingStackName.value) {
        return;
    }
    stopping.value = true;
    const res = await stopStackOperation(deployingStackName.value, selectedEndpoint.value);
    if (!res.ok) {
        stopping.value = false;
    }
}

function onTerminalWrite(terminalName: unknown, data: unknown): void {
    if (terminalName !== deployTerminalName.value || typeof data !== "string" || data.length === 0) {
        return;
    }
    const cleaned = stripAnsi(data);
    if (!cleaned) {
        return;
    }
    deployOutput.value = (deployOutput.value + cleaned).slice(-20000);
}

let offTerminalWrite: (() => void) | undefined;

onMounted(() => {
    offTerminalWrite = onAgentEvent("terminalWrite", onTerminalWrite);
});

onBeforeUnmount(() => {
    offTerminalWrite?.();
});
</script>

<style scoped>
.new-stack {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
}

.new-fields {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
}

.new-fields[disabled] {
    opacity: 0.72;
}

.new-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 12px;
}

.new-progress {
    min-width: 0;
}

.new-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
}

.new-section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
}

.new-section-head h3 {
    margin: 0;
}

.new-count {
    color: var(--subtle);
    font-size: 10.5px;
}

.new-add-row {
    display: flex;
    align-items: flex-end;
    gap: 8px;
    min-width: 0;
}

.new-add-row .field-input {
    flex: 1;
    min-width: 0;
}

.new-empty {
    margin: 0;
    padding: 10px;
    border: 1px dashed var(--line);
    border-radius: var(--radius-control);
    color: var(--muted);
    font-size: 12px;
    text-align: center;
}

.new-svc {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--canvas);
}

.new-svc-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
}

.new-svc-head .icon-btn {
    width: 26px;
    height: 26px;
}

.new-svc-name {
    min-width: 0;
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.new-svc-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
    gap: 10px;
}

.new-array-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 10px 12px;
}

.new-array {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
}

.new-array-row {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
}

.new-array-row .field-input {
    flex: 1;
    min-width: 0;
}

.new-array-row .icon-btn {
    width: 26px;
    height: 26px;
}

.new-array .btn-ghost.btn-sm {
    align-self: flex-start;
    padding: 0 4px;
}

.new-foot {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding-top: 2px;
}

.new-foot-spacer {
    flex: 1 1 auto;
}

@media (max-width: 767px) {
    .new-grid,
    .new-svc-grid,
    .new-array-grid {
        grid-template-columns: minmax(0, 1fr);
    }

    .new-svc-head .icon-btn,
    .new-array-row .icon-btn {
        width: 40px;
        height: 40px;
    }

    .new-add-row {
        flex-wrap: wrap;
    }

    .new-add-row .btn {
        height: 40px;
    }

    .new-foot-spacer {
        display: none;
    }

    .new-foot {
        justify-content: stretch;
    }

    .new-foot .btn {
        flex: 1 1 40%;
        height: 40px;
    }
}
.new-tags-hint {
    margin: 4px 0 8px;
    color: var(--muted);
    font-size: 11.5px;
}

.new-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
}

.new-tag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    cursor: pointer;
    user-select: none;
}
</style>
