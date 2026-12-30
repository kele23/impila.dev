<template>
    <div class="gw-participants-block" data-cy="gateway-participants">
        <span class="label">{{ t("gateway.participants.title") }}</span>
        <ul class="gw-participants">
            <li
                v-for="participant in summaries"
                :key="participant.nodeId || participant.name"
                class="gw-participant"
                :data-cy="'gateway-participant-' + (participant.nodeId || participant.name)"
            >
                <span class="gw-participant-main">
                    <span class="gw-participant-name">{{ participant.name }}</span>
                    <BaseBadge v-if="participant.isLocal" tone="accent">{{ t("gateway.participants.local") }}</BaseBadge>
                    <BaseBadge :tone="participant.online ? 'ok' : 'neutral'" dot>{{ t(participant.presenceKey) }}</BaseBadge>
                </span>
                <span class="gw-participant-meta mono">
                    <span>{{ t("gateway.participants.healthyTargetsValue", { count: participant.healthyTargets }) }}</span>
                    <span>{{ t(participant.weightLabelKey, participant.weightLabelParams) }}</span>
                </span>
                <p v-if="participant.warningKey" class="gw-participant-warning" role="status">
                    <Icon name="alert" :size="13" />
                    <span>{{ t(participant.warningKey, participant.warningParams) }}</span>
                </p>
            </li>
        </ul>
    </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { GatewayRouteParticipant } from "../../../../common/gateway";
import { summarizeGatewayRouteParticipants } from "../../lib/gateway-admin";
import { useI18n } from "../../lib/i18n";
import BaseBadge from "../ui/BaseBadge.vue";
import Icon from "../ui/Icon.vue";

const props = defineProps<{ participants: readonly GatewayRouteParticipant[] | null | undefined }>();
const { t } = useI18n();

const summaries = computed(() => summarizeGatewayRouteParticipants(props.participants));
</script>

<style scoped>
.gw-participants-block {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    margin-top: 12px;
}

.gw-participants {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
}

.gw-participant {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    padding: 8px 12px;
    border: 1px solid var(--line);
    border-radius: var(--radius-panel);
    background: var(--raised);
    font-size: 12px;
    min-width: 0;
}

.gw-participant-main {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;
}

.gw-participant-name {
    font-weight: 600;
    overflow-wrap: anywhere;
}

.gw-participant-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 12px;
    color: var(--muted);
    font-size: 11px;
    margin-left: auto;
}

.gw-participant-warning {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    flex-basis: 100%;
    margin: 0;
    color: var(--warn);
    font-size: 11px;
    line-height: 1.4;
}
</style>
