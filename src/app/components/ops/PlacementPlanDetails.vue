<template>
    <div class="placement-plan" data-cy="placement-plan">
        <div class="pp-summary" data-cy="placement-plan-summary">
            <BaseBadge :tone="summaryTone" dot>{{ t(summaryKey) }}</BaseBadge>
            <span v-if="plan.selected" class="pp-selected" data-cy="placement-selected">
                {{
                    t("ops.placement.selectedTarget", {
                        name: plan.selected.name || plan.selected.nodeId,
                        node: plan.selected.nodeId,
                        rank: plan.selected.rank,
                        score: formatPlacementScore(plan.selected.score),
                    })
                }}
            </span>
            <span v-else class="pp-selected" data-cy="placement-no-target">{{ t("ops.placement.noTarget") }}</span>
            <span class="pp-meta">
                {{
                    t("ops.placement.candidateCounts", {
                        eligible: summary.eligibleCount,
                        total: summary.candidateCount,
                    })
                }}
            </span>
        </div>
        <p class="pp-settings" data-cy="placement-effective-settings">{{ effectiveSettings }}</p>

        <section v-if="plan.refusalReasons.length > 0" class="pp-section" data-cy="placement-refusals">
            <h4 class="pp-section-title">{{ t("ops.placement.refusalsTitle") }}</h4>
            <ul class="pp-reasons">
                <li v-for="reason in plan.refusalReasons" :key="reason.code + reason.message" class="pp-reason">
                    <BaseBadge tone="err" mono>{{ reason.code }}</BaseBadge>
                    <span>{{ reason.message }}</span>
                </li>
            </ul>
        </section>

        <section class="pp-section" data-cy="placement-guard">
            <div class="pp-section-head">
                <h4 class="pp-section-title">{{ t("ops.placement.guardTitle") }}</h4>
                <BaseBadge :tone="plan.source.guard.eligible ? 'ok' : 'err'" dot>
                    {{ plan.source.guard.eligible ? t("ops.placement.guardEligible") : t("ops.placement.guardIneligible") }}
                </BaseBadge>
            </div>
            <p class="pp-note">
                {{ t("ops.placement.stackMarker", { value: markerLabel(plan.source.guard.marker.stack.value) }) }}
            </p>
            <ul v-if="plan.source.guard.reasons.length > 0" class="pp-reasons" data-cy="placement-guard-reasons">
                <li v-for="reason in plan.source.guard.reasons" :key="reason.code + reason.message" class="pp-reason">
                    <BaseBadge tone="warn" mono>{{ reason.code }}</BaseBadge>
                    <span v-if="reason.service" class="pp-service mono">{{ reason.service }}</span>
                    <span>{{ reason.message }}</span>
                </li>
            </ul>
            <div v-if="plan.source.guard.services.length > 0" class="pp-table-wrap">
                <table class="pp-table" :aria-label="t('ops.placement.guardTitle')" data-cy="placement-guard-services">
                    <thead>
                        <tr>
                            <th scope="col">{{ t("ops.placement.columns.service") }}</th>
                            <th scope="col">{{ t("ops.placement.columns.marker") }}</th>
                            <th scope="col">{{ t("ops.placement.columns.eligible") }}</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-for="service in plan.source.guard.services" :key="service.service">
                            <td class="pp-cell-mono">{{ service.service }}</td>
                            <td>
                                {{ markerLabel(service.marker.value) }}
                                <span class="pp-cell-sub">({{ markerSourceLabel(service.marker.source) }})</span>
                            </td>
                            <td>
                                <BaseBadge :tone="service.eligible ? 'ok' : 'err'">
                                    {{ service.eligible ? t("ops.placement.candidateEligible") : t("ops.placement.candidateExcluded") }}
                                </BaseBadge>
                            </td>
                        </tr>
                    </tbody>
                </table>
            </div>
            <div v-if="healthRows.length > 0" class="pp-subsection">
                <h5 class="pp-subtitle">{{ t("ops.placement.healthTitle") }}</h5>
                <div class="pp-table-wrap">
                    <table class="pp-table" :aria-label="t('ops.placement.healthTitle')" data-cy="placement-health">
                        <thead>
                            <tr>
                                <th scope="col">{{ t("ops.placement.columns.service") }}</th>
                                <th scope="col">{{ t("ops.placement.columns.replicas") }}</th>
                                <th scope="col">{{ t("ops.placement.columns.alternatives") }}</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="row in healthRows" :key="row.service">
                                <td class="pp-cell-mono">{{ row.service }}</td>
                                <td>{{ row.replicas ?? "—" }}</td>
                                <td>{{ row.alternativeHealthyTargets ?? "—" }}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>
        </section>

        <section class="pp-section" data-cy="placement-route-impact">
            <h4 class="pp-section-title">{{ t("ops.placement.routeImpactTitle") }}</h4>
            <p v-if="!plan.routeImpact.gatewayAware" class="pp-note">{{ t("ops.placement.noRoutes") }}</p>
            <template v-else>
                <div class="pp-flags">
                    <BaseBadge tone="accent">{{ t("ops.placement.gatewayAware") }}</BaseBadge>
                    <span v-if="plan.routeImpact.retractedOnSource" class="pp-flag">{{ t("ops.placement.retractedOnSource") }}</span>
                    <span v-if="plan.routeImpact.announcedFromTarget" class="pp-flag">{{ t("ops.placement.announcedFromTarget") }}</span>
                </div>
                <ul v-if="plan.routeImpact.routes.length > 0" class="pp-routes">
                    <li v-for="route in plan.routeImpact.routes" :key="route.id" class="pp-route">
                        <span class="pp-cell-mono">{{ route.id }}</span>
                        <BaseBadge tone="neutral" mono>{{ routeRoleLabel(route.role) }}</BaseBadge>
                        <span>{{ routeLabel(route) }}</span>
                        <BaseBadge v-if="route.moved" tone="warn">{{ t("ops.placement.routeMoved") }}</BaseBadge>
                    </li>
                </ul>
            </template>
        </section>

        <section v-if="plan.warnings.length > 0" class="pp-section" data-cy="placement-warnings">
            <h4 class="pp-section-title">{{ t("ops.placement.warningsTitle") }}</h4>
            <ul class="pp-warnings">
                <li v-for="(warning, index) in plan.warnings" :key="index" class="pp-warning">
                    <Icon name="alert" :size="13" />
                    <span>{{ warning }}</span>
                </li>
            </ul>
        </section>

        <section class="pp-section" data-cy="placement-candidates">
            <h4 class="pp-section-title">{{ t("ops.placement.candidatesTitle") }}</h4>
            <p v-if="sortedCandidates.length === 0" class="pp-note">{{ t("ops.placement.noCandidates") }}</p>
            <ul v-else class="pp-candidates">
                <li
                    v-for="candidate in sortedCandidates"
                    :key="candidate.nodeId"
                    class="pp-candidate"
                    :class="{ 'is-eligible': candidate.eligible }"
                    data-cy="placement-candidate"
                >
                    <div class="pp-candidate-head">
                        <div class="pp-candidate-name">
                            <strong>{{ candidate.name || candidate.nodeId }}</strong>
                            <span class="pp-node-id mono">{{ candidate.nodeId }}</span>
                        </div>
                        <div class="pp-candidate-badges">
                            <BaseBadge :tone="candidate.eligible ? 'ok' : 'err'">
                                {{ candidate.eligible ? t("ops.placement.candidateEligible") : t("ops.placement.candidateExcluded") }}
                            </BaseBadge>
                            <BaseBadge v-if="candidate.rank !== null" tone="neutral" mono>#{{ candidate.rank }}</BaseBadge>
                            <span v-if="candidate.score !== null" class="pp-score">
                                {{ t("ops.placement.scoreLabel", { score: formatPlacementScore(candidate.score) }) }}
                            </span>
                        </div>
                    </div>
                    <ul v-if="candidate.reasons.length > 0" class="pp-reasons" data-cy="placement-candidate-reasons">
                        <li v-for="reason in candidate.reasons" :key="reason.code + reason.message" class="pp-reason">
                            <BaseBadge tone="warn" mono>{{ reason.code }}</BaseBadge>
                            <span>{{ reason.message }}</span>
                        </li>
                    </ul>
                    <div v-if="candidate.facts.thresholds.length > 0" class="pp-table-wrap">
                        <table class="pp-table" :aria-label="t('ops.placement.thresholdFactsTitle')" data-cy="placement-thresholds">
                            <thead>
                                <tr>
                                    <th scope="col">{{ t("ops.placement.columns.metric") }}</th>
                                    <th scope="col">{{ t("ops.placement.columns.value") }}</th>
                                    <th scope="col">{{ t("ops.placement.columns.limit") }}</th>
                                    <th scope="col">{{ t("ops.placement.columns.result") }}</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="fact in candidate.facts.thresholds" :key="fact.metric">
                                    <td>{{ t(placementMetricLabelKey(fact.metric)) }}</td>
                                    <td>{{ formatPlacementMetricValue(fact.metric, fact.value) }}</td>
                                    <td>{{ formatPlacementMetricValue(fact.metric, fact.limit) }}</td>
                                    <td>
                                        <BaseBadge :tone="fact.passed ? 'ok' : 'err'">
                                            {{ fact.passed ? t("ops.placement.pass") : t("ops.placement.fail") }}
                                        </BaseBadge>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                    <div
                        v-if="candidate.facts.portConflicts.length > 0 || candidate.facts.ingressConflicts.length > 0"
                        class="pp-conflicts"
                    >
                        <BaseBadge v-if="candidate.facts.portConflicts.length > 0" tone="warn">
                            {{ t("ops.placement.portConflicts", { count: candidate.facts.portConflicts.length }) }}
                        </BaseBadge>
                        <BaseBadge v-if="candidate.facts.ingressConflicts.length > 0" tone="warn">
                            {{ t("ops.placement.ingressConflicts", { count: candidate.facts.ingressConflicts.length }) }}
                        </BaseBadge>
                    </div>
                    <ul v-if="candidate.warnings.length > 0" class="pp-warnings">
                        <li v-for="(warning, index) in candidate.warnings" :key="index" class="pp-warning">
                            <Icon name="alert" :size="12" />
                            <span>{{ warning }}</span>
                        </li>
                    </ul>
                </li>
            </ul>
        </section>
    </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import BaseBadge from "../ui/BaseBadge.vue";
import Icon from "../ui/Icon.vue";
import { useI18n } from "../../lib/i18n";
import {
    formatPlacementMetricValue,
    formatPlacementScore,
    placementHealthRows,
    placementMetricLabelKey,
    placementPreviewSummary,
    sortPlacementCandidates,
} from "../../lib/gateway-placement";
import type { GatewayPlacementPlan, PlacementRouteImpact } from "../../lib/gateway-placement";

const props = defineProps<{
    plan: GatewayPlacementPlan;
}>();

const { t } = useI18n();

const summary = computed(() => placementPreviewSummary(props.plan));
const sortedCandidates = computed(() => sortPlacementCandidates(props.plan.candidates));
const healthRows = computed(() => placementHealthRows(props.plan));

const summaryKey = computed(() => {
    if (summary.value.status === "executable") {
        return "ops.placement.status.executable";
    }
    if (summary.value.status === "disabled") {
        return "ops.placement.status.disabled";
    }
    return "ops.placement.status.blocked";
});

const summaryTone = computed<"ok" | "warn" | "err">(() => {
    if (summary.value.status === "executable") {
        return "ok";
    }
    if (summary.value.status === "disabled") {
        return "warn";
    }
    return "err";
});

const effectiveSettings = computed(() => {
    const settings = props.plan.settings;
    return t("ops.placement.effectiveSettings", {
        enabled: settings.enabled ? t("ops.placement.on") : t("ops.placement.off"),
        cpu: formatPlacementMetricValue("cpu-load-per-core", settings.maxCpuLoadPerCore),
        memory: formatPlacementMetricValue("memory-used-percent", settings.maxMemoryUsedPercent),
        disk: formatPlacementMetricValue("disk-free-percent", settings.minDiskFreePercent),
        stacks: settings.maxStacks,
        running: settings.maxRunningStacks,
    });
});

function markerLabel(value: string): string {
    const key = "ops.placement.markerValues." + value;
    const translated = t(key);
    return translated === key ? value : translated;
}

function markerSourceLabel(source: string): string {
    const key = "ops.placement.markerSources." + source;
    const translated = t(key);
    return translated === key ? source : translated;
}

function routeRoleLabel(role: string): string {
    const key = "ops.placement.routeRoles." + role;
    const translated = t(key);
    return translated === key ? role : translated;
}

function routeLabel(route: PlacementRouteImpact): string {
    if (route.ingressMode === "port") {
        return t("ops.placement.routePort", { port: route.listenPort ?? "—" });
    }
    if (route.hostnames.length > 0) {
        return route.hostnames.join(", ");
    }
    return route.id;
}
</script>

<style scoped>
.placement-plan {
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
}

.pp-summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
}

.pp-selected {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--ink);
}

.pp-meta {
    color: var(--muted);
    font-size: 11.5px;
}

.pp-settings {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.pp-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    padding-top: 12px;
    border-top: 1px solid var(--line-soft);
}

.pp-section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.pp-section-title {
    margin: 0;
    color: var(--ink);
    font-size: 12.5px;
    font-weight: 650;
}

.pp-subsection {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.pp-subtitle {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
}

.pp-note {
    margin: 0;
    color: var(--muted);
    font-size: 11.5px;
    line-height: 1.45;
}

.pp-reasons,
.pp-warnings,
.pp-routes,
.pp-candidates {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.pp-reason,
.pp-route,
.pp-warning {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 6px;
    min-width: 0;
    font-size: 11.5px;
    line-height: 1.45;
    color: var(--ink);
}

.pp-warning {
    color: var(--warn);
}

.pp-service {
    color: var(--muted);
}

.pp-cell-mono {
    font-family: var(--font-mono);
    font-size: 11.5px;
    overflow-wrap: anywhere;
}

.pp-cell-sub {
    color: var(--muted);
    font-size: 10.5px;
}

.pp-table-wrap {
    overflow-x: auto;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-panel);
}

.pp-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 11.5px;
}

.pp-table th,
.pp-table td {
    padding: 6px 10px;
    border-bottom: 1px solid var(--line-soft);
    text-align: left;
    vertical-align: top;
}

.pp-table th {
    color: var(--muted);
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    white-space: nowrap;
}

.pp-table tbody tr:last-child td {
    border-bottom: 0;
}

.pp-flags {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    color: var(--muted);
}

.pp-candidates {
    gap: 10px;
}

.pp-candidate {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    padding: 10px 12px;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-panel);
    background: var(--surface-2, var(--surface));
}

.pp-candidate.is-eligible {
    border-color: var(--ok-line, var(--line));
}

.pp-candidate-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
}

.pp-candidate-name {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
    font-size: 12.5px;
}

.pp-node-id,
.pp-score {
    color: var(--muted);
    font-size: 11px;
}

.pp-candidate-badges {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}

.pp-conflicts {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}
</style>
