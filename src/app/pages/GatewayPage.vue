<template>
    <div class="gateway-page" data-cy="gateway-page">
        <header class="page-head">
            <div>
                <h1>{{ t("gateway.title") }}</h1>
                <p class="page-sub">{{ t("gateway.subtitle") }}</p>
            </div>
        </header>

        <BaseCard v-if="session.role === null" padding="md">
            <div class="gw-state" role="status">
                <BaseSpinner size="md" :label="t('stacks.balancing.loading')" />
                <p>{{ t("stacks.balancing.loading") }}</p>
            </div>
        </BaseCard>

        <BaseCard v-else-if="!isAdmin" padding="md" data-cy="gateway-admin-only">
            <BaseEmptyState icon="shield" :title="t('gateway.adminOnly.title')" :description="adminOnlyDescription" />
        </BaseCard>

        <template v-else>
            <p v-if="offline" class="gw-alert" role="status" data-cy="gateway-offline">
                <Icon name="alert" :size="15" />
                <span class="gw-alert-text">{{ t("gateway.offline") }}</span>
            </p>

            <div v-if="loading && !overview" class="gw-state" role="status" data-cy="gateway-loading">
                <BaseSpinner size="md" :label="t('stacks.balancing.loading')" />
                <p>{{ t("stacks.balancing.loading") }}</p>
            </div>

            <BaseCard v-else-if="!overview" padding="md">
                <BaseEmptyState icon="alert" :title="t('gateway.errors.load')" :description="fetchError">
                    <template #action>
                        <BaseButton
                            variant="secondary"
                            icon="rotate"
                            :loading="refreshing"
                            :disabled="offline || loading"
                            data-cy="gateway-retry"
                            @click="refresh"
                        >
                            {{ t("stacks.balancing.refresh") }}
                        </BaseButton>
                    </template>
                </BaseEmptyState>
            </BaseCard>

            <template v-else>
                <p v-if="fetchError" class="gw-alert" role="alert" data-cy="gateway-load-error">
                    <Icon name="alert" :size="15" />
                    <span class="gw-alert-text">{{ fetchError }}</span>
                    <BaseButton
                        size="sm"
                        variant="secondary"
                        icon="rotate"
                        :loading="refreshing"
                        :disabled="offline || refreshing"
                        @click="refresh"
                    >
                        {{ t("stacks.balancing.refresh") }}
                    </BaseButton>
                </p>
                <p v-if="overview?.error" class="gw-alert" role="alert" data-cy="gateway-error">
                    <Icon name="alert" :size="15" />
                    <span class="gw-alert-text">{{ overview.error }}</span>
                </p>

                <BaseCard v-if="warningViews.length > 0" padding="md" data-cy="gateway-warnings">
                    <div class="gw-card-head">
                        <div class="gw-card-heading">
                            <h2 class="section-label gw-card-title">{{ t("gateway.warnings.title") }}</h2>
                        </div>
                    </div>
                    <ul class="gw-warnings">
                        <li
                            v-for="(warning, index) in warningViews"
                            :key="warning.code + '|' + (warning.peerNodeId ?? '') + '|' + (warning.routeId ?? '') + '|' + index"
                            class="gw-warning"
                            role="status"
                        >
                            <Icon name="alert" :size="14" />
                            <span class="gw-warning-body">
                                <span class="gw-warning-title">{{ t(warning.titleKey) }}</span>
                                <span v-if="warning.message" class="gw-warning-message">{{ warning.message }}</span>
                            </span>
                        </li>
                    </ul>
                </BaseCard>

                <BaseCard padding="md">
                    <div class="gw-card-head">
                        <div class="gw-card-heading">
                            <h2 class="section-label gw-card-title">{{ t("stacks.balancing.gateway.title") }}</h2>
                            <span class="gw-gateway-name mono">{{ gateway?.name ?? "" }}</span>
                        </div>
                        <div class="gw-badges">
                            <BaseBadge v-if="gatewaySettings?.enabled === false" tone="warn" dot>
                                {{ t("stacks.balancing.gateway.disabled") }}
                            </BaseBadge>
                            <BaseBadge :tone="gatewayTone" dot data-cy="gateway-state">{{ gatewayLabel }}</BaseBadge>
                            <BaseButton
                                size="sm"
                                variant="secondary"
                                icon="rotate"
                                :loading="refreshing"
                                :disabled="offline || loading || refreshing"
                                data-cy="gateway-refresh"
                                @click="refresh"
                            >
                                {{ t("stacks.balancing.refresh") }}
                            </BaseButton>
                        </div>
                    </div>
                    <dl class="gw-facts">
                        <div v-for="fact in gatewayFacts" :key="fact.key" class="gw-fact">
                            <dt class="label">{{ fact.label }}</dt>
                            <dd class="mono" :title="fact.value">{{ fact.value }}</dd>
                        </div>
                    </dl>
                </BaseCard>

                <BaseCard padding="md" data-cy="gateway-stack-routes">
                    <div class="gw-card-head">
                        <div class="gw-card-heading">
                            <h2 class="section-label gw-card-title">{{ t("gateway.routes.title") }}</h2>
                        </div>
                    </div>
                    <p class="gw-desc">{{ t("gateway.routes.description") }}</p>
                    <BaseEmptyState
                        v-if="stackRoutes.length === 0"
                        icon="boxes"
                        :title="t('gateway.routes.empty')"
                        :description="t('gateway.routes.emptyHint')"
                    />
                    <div v-else class="gw-routes">
                        <article
                            v-for="route in stackRoutes"
                            :key="route.id"
                            class="gw-route"
                            :data-cy="'gateway-route-' + route.stack + '-' + route.service"
                        >
                            <header class="gw-route-head">
                                <div class="gw-route-title">
                                    <span class="svc-ico"><Icon name="boxes" :size="15" /></span>
                                    <span class="gw-route-name">{{ route.stack }} / {{ route.service }}</span>
                                    <BaseBadge :tone="endpointEnabledTone(route.enabled)" dot>
                                        {{ endpointEnabledLabel(route.enabled) }}
                                    </BaseBadge>
                                    <BaseBadge :tone="route.applied ? 'ok' : 'warn'" dot>
                                        {{
                                            route.applied
                                                ? t("stacks.balancing.services.applied")
                                                : t("stacks.balancing.services.notApplied")
                                        }}
                                    </BaseBadge>
                                </div>
                            </header>
                            <dl class="gw-route-facts">
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("gateway.routes.facts.stack") }}</dt>
                                    <dd class="mono">{{ route.stack }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("gateway.routes.facts.service") }}</dt>
                                    <dd class="mono">{{ route.service }}</dd>
                                </div>
                                <div class="gw-route-fact gw-route-fact-wide">
                                    <dt class="label">{{ t("stacks.balancing.services.ingress") }}</dt>
                                    <dd class="mono">{{ ingressLabel(route) }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.targetPort") }}</dt>
                                    <dd class="mono">{{ route.targetPort }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.algorithm") }}</dt>
                                    <dd>{{ algorithmLabel(route.algorithm) }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.tlsMode") }}</dt>
                                    <dd>{{ tlsLabel(route.tlsMode) }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.healthPath") }}</dt>
                                    <dd class="mono">{{ route.healthPath }}</dd>
                                </div>
                            </dl>
                            <p v-if="route.error" class="gw-route-error" role="alert">
                                <Icon name="alert" :size="14" />
                                <span>{{ route.error }}</span>
                            </p>
                            <div class="gw-targets-block">
                                <span class="label">{{ t("stacks.balancing.services.targets") }}</span>
                                <p v-if="route.targets.length === 0" class="gw-targets-empty">
                                    {{ t("stacks.balancing.services.noTargets") }}
                                </p>
                                <ul v-else class="gw-targets">
                                    <li
                                        v-for="target in route.targets"
                                        :key="target.containerId + '|' + target.address + '|' + target.port"
                                        class="gw-target"
                                    >
                                        <span class="gw-target-main">
                                            <BaseBadge :tone="healthTone(target.health)" dot>{{ healthLabel(target.health) }}</BaseBadge>
                                            <span class="gw-target-address mono" :title="targetTitle(target)">{{ target.address }}</span>
                                            <span v-if="target.containerName" class="gw-target-name">{{ target.containerName }}</span>
                                        </span>
                                        <span v-if="hasCount(target.requests) || hasCount(target.fails)" class="gw-target-stats mono">
                                            <span v-if="hasCount(target.requests)">
                                                {{ t("stacks.balancing.services.requests") }}: {{ target.requests }}
                                            </span>
                                            <span v-if="hasCount(target.fails)">
                                                {{ t("stacks.balancing.services.fails") }}: {{ target.fails }}
                                            </span>
                                        </span>
                                    </li>
                                </ul>
                            </div>
                            <GatewayRouteParticipants :participants="route.participants" />
                        </article>
                    </div>
                </BaseCard>

                <BaseCard padding="md" data-cy="gateway-shared-routes">
                    <div class="gw-card-head">
                        <div class="gw-card-heading">
                            <h2 class="section-label gw-card-title">{{ t("gateway.shared.title") }}</h2>
                        </div>
                    </div>
                    <p class="gw-desc">{{ t("gateway.shared.description") }}</p>
                    <BaseEmptyState
                        v-if="remoteRouteRows.length === 0"
                        icon="link"
                        :title="t('gateway.shared.empty')"
                        :description="t('gateway.shared.emptyHint')"
                    />
                    <div v-else class="gw-routes">
                        <article
                            v-for="row in remoteRouteRows"
                            :key="row.remote.id + '|' + row.remote.peerNodeId"
                            class="gw-route gw-remote-route"
                            :data-cy="'gateway-remote-' + row.remote.id + '-' + row.remote.peerNodeId"
                        >
                            <header class="gw-route-head">
                                <div class="gw-route-title">
                                    <span class="svc-ico"><Icon name="link" :size="15" /></span>
                                    <span class="gw-route-name">{{ row.remote.stack }} / {{ row.remote.service }}</span>
                                    <BaseBadge :tone="row.remote.peerOnline ? 'ok' : 'neutral'" dot>
                                        {{ row.remote.peerName }} ·
                                        {{ row.remote.peerOnline ? t("gateway.shared.peerOnline") : t("gateway.shared.peerOffline") }}
                                    </BaseBadge>
                                    <BaseBadge v-if="row.remote.joinable" tone="ok">{{ t("gateway.shared.joinable") }}</BaseBadge>
                                    <BaseBadge v-if="row.remote.hasLocalRow" tone="accent">
                                        {{ t("gateway.shared.hasLocalRow") }}
                                    </BaseBadge>
                                    <BaseBadge v-if="row.remote.conflict" tone="err">{{ t("gateway.shared.conflict") }}</BaseBadge>
                                    <BaseBadge v-if="!row.remote.eligible" tone="warn">
                                        {{ t("gateway.shared.notEligible") }}
                                    </BaseBadge>
                                </div>
                                <div v-if="row.remote.joinable" class="gw-route-actions">
                                    <BaseButton
                                        size="sm"
                                        variant="primary"
                                        icon="link"
                                        :disabled="offline"
                                        :data-cy="'gateway-remote-join-' + row.remote.id"
                                        @click="openJoin(row.remote)"
                                    >
                                        {{ t("gateway.shared.join") }}
                                    </BaseButton>
                                </div>
                            </header>
                            <dl class="gw-route-facts">
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("gateway.shared.peer") }}</dt>
                                    <dd>{{ row.remote.peerName }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("gateway.shared.ingress") }}</dt>
                                    <dd class="mono">{{ remoteIngressLabel(row.remote) }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("gateway.shared.service") }}</dt>
                                    <dd class="mono">{{ row.remote.stack }} / {{ row.remote.service }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("gateway.shared.healthyTargets") }}</dt>
                                    <dd class="mono">{{ row.remote.healthyTargets }}</dd>
                                </div>
                            </dl>
                            <p v-if="row.reason" class="gw-remote-reason" role="status">
                                <Icon name="alert" :size="14" />
                                <span>{{ row.reason.detail || t(row.reason.key) }}</span>
                            </p>
                        </article>
                    </div>
                </BaseCard>

                <BaseCard padding="md" data-cy="gateway-certificates">
                    <div class="gw-card-head">
                        <div class="gw-card-heading">
                            <h2 class="section-label gw-card-title">{{ t("gateway.certificates.title") }}</h2>
                        </div>
                    </div>
                    <p class="gw-desc">{{ t("gateway.certificates.description") }}</p>
                    <BaseEmptyState
                        v-if="certificateViews.length === 0"
                        icon="shield"
                        :title="t('gateway.certificates.empty')"
                        :description="t('gateway.certificates.emptyHint')"
                    />
                    <div v-else class="gw-routes">
                        <article
                            v-for="(certificate, index) in certificateViews"
                            :key="certificate.key + '|' + index"
                            class="gw-route"
                            data-cy="gateway-certificate"
                        >
                            <header class="gw-route-head">
                                <div class="gw-route-title">
                                    <span class="svc-ico"><Icon name="shield" :size="15" /></span>
                                    <span class="gw-route-name">{{ certificate.hostnamesLabel }}</span>
                                    <BaseBadge tone="neutral">{{ t(certificate.sourceLabelKey) }}</BaseBadge>
                                    <BaseBadge :tone="certificate.expiryTone" dot>
                                        {{ t(certificate.expiryStatusKey) }}
                                    </BaseBadge>
                                </div>
                            </header>
                            <dl class="gw-route-facts">
                                <div class="gw-route-fact gw-route-fact-wide">
                                    <dt class="label">{{ t("gateway.certificates.facts.hostnames") }}</dt>
                                    <dd class="mono">{{ certificate.hostnamesLabel }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("gateway.certificates.facts.issuer") }}</dt>
                                    <dd>{{ certificate.issuer }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("gateway.certificates.facts.expiry") }}</dt>
                                    <dd :class="'gw-cert-expiry-' + certificate.expiryTone">{{ certificate.expiryLabel }}</dd>
                                </div>
                                <div class="gw-route-fact gw-route-fact-wide">
                                    <dt class="label">{{ t("gateway.certificates.facts.holders") }}</dt>
                                    <dd class="gw-cert-holders">
                                        <span class="gw-badges">
                                            <BaseBadge tone="neutral">
                                                {{ t("gateway.certificates.holdersCount", { count: certificate.holderCount }) }}
                                            </BaseBadge>
                                            <BaseBadge v-if="certificate.shared" tone="accent">
                                                {{ t("gateway.certificates.shared") }}
                                            </BaseBadge>
                                        </span>
                                        <span class="mono">{{ certificate.holderNamesLabel }}</span>
                                    </dd>
                                </div>
                            </dl>
                        </article>
                    </div>
                </BaseCard>

                <BaseCard v-if="dataPlaneView || dataPlaneUnavailable" padding="md" data-cy="gateway-data-plane">
                    <div class="gw-card-head">
                        <div class="gw-card-heading">
                            <h2 class="section-label gw-card-title">{{ t("gateway.dataPlane.title") }}</h2>
                        </div>
                        <div v-if="dataPlaneView" class="gw-badges">
                            <BaseBadge :tone="dataPlaneView.ready ? 'ok' : 'warn'" dot>
                                {{ t(dataPlaneView.readyKey) }}
                            </BaseBadge>
                        </div>
                    </div>
                    <template v-if="dataPlaneView">
                        <p class="gw-desc">{{ t("gateway.dataPlane.description") }}</p>
                        <dl class="gw-facts">
                            <div class="gw-fact">
                                <dt class="label">{{ t("gateway.dataPlane.version") }}</dt>
                                <dd class="mono">{{ dataPlaneView.version }}</dd>
                            </div>
                            <div class="gw-fact">
                                <dt class="label">{{ t("gateway.dataPlane.nodeId") }}</dt>
                                <dd class="mono">{{ dataPlaneView.nodeId }}</dd>
                            </div>
                            <div class="gw-fact">
                                <dt class="label">{{ t("gateway.dataPlane.activeStreams") }}</dt>
                                <dd class="mono">{{ dataPlaneView.activeStreams }}</dd>
                            </div>
                        </dl>
                        <div class="gw-targets-block">
                            <span class="label">{{ t("gateway.dataPlane.peers") }}</span>
                            <p v-if="dataPlaneView.peers.length === 0" class="gw-targets-empty">
                                {{ t("gateway.dataPlane.noPeers") }}
                            </p>
                            <ul v-else class="gw-dp-peers">
                                <li
                                    v-for="peer in dataPlaneView.peers"
                                    :key="peer.nodeId"
                                    class="gw-dp-peer"
                                    :data-cy="'gateway-dp-peer-' + peer.nodeId"
                                >
                                    <span class="gw-dp-peer-main">
                                        <BaseBadge :tone="peer.stateTone" dot>
                                            {{ peer.stateKey ? t(peer.stateKey) : peer.state }}
                                        </BaseBadge>
                                        <span class="gw-dp-peer-name">{{ peer.name }}</span>
                                        <span class="gw-dp-peer-mode mono">{{ t(peer.modeKey) }}</span>
                                    </span>
                                    <span class="gw-dp-peer-streams mono">
                                        {{ t("gateway.dataPlane.streams") }}: {{ peer.activeStreams }}
                                    </span>
                                    <p v-if="peer.lastError" class="gw-dp-peer-error" role="alert">
                                        <Icon name="alert" :size="13" />
                                        <span>{{ t("gateway.dataPlane.lastError") }}: {{ peer.lastError }}</span>
                                    </p>
                                </li>
                            </ul>
                        </div>
                        <div v-if="dataPlaneView.routes.length > 0" class="gw-targets-block">
                            <span class="label">{{ t("gateway.dataPlane.routes") }}</span>
                            <ul class="gw-dp-routes">
                                <li
                                    v-for="route in dataPlaneView.routes"
                                    :key="route.id"
                                    class="gw-dp-route mono"
                                    :data-cy="'gateway-dp-route-' + route.id"
                                >
                                    <span>{{ route.id }}</span>
                                    <span>{{ t("gateway.dataPlane.streams") }}: {{ route.activeStreams }}</span>
                                </li>
                            </ul>
                        </div>
                    </template>
                    <p v-else-if="dataPlaneUnavailable" class="gw-hint" role="status">
                        {{ t("gateway.dataPlane.unavailable") }}
                    </p>
                </BaseCard>

                <BaseCard padding="md">
                    <div class="gw-card-head">
                        <div class="gw-card-heading">
                            <h2 class="section-label gw-card-title">{{ t("gateway.endpoint.title") }}</h2>
                        </div>
                        <BaseButton
                            variant="primary"
                            size="sm"
                            icon="plus"
                            :disabled="offline"
                            data-cy="gateway-endpoint-new"
                            @click="openCreate"
                        >
                            {{ t("gateway.endpoint.new") }}
                        </BaseButton>
                    </div>
                    <p class="gw-desc">{{ t("gateway.endpoint.description") }}</p>
                    <BaseEmptyState
                        v-if="endpointRoutes.length === 0"
                        icon="link"
                        :title="t('gateway.endpoint.empty')"
                        :description="t('gateway.endpoint.emptyHint')"
                    />
                    <div v-else class="gw-routes">
                        <article
                            v-for="route in endpointRoutes"
                            :key="route.id"
                            class="gw-route"
                            :data-cy="'gateway-endpoint-' + route.service"
                        >
                            <header class="gw-route-head">
                                <div class="gw-route-title">
                                    <span class="svc-ico"><Icon name="link" :size="15" /></span>
                                    <span class="gw-route-name">{{ route.service }}</span>
                                    <BaseBadge :tone="endpointEnabledTone(route.enabled)" dot>
                                        {{ endpointEnabledLabel(route.enabled) }}
                                    </BaseBadge>
                                    <BaseBadge :tone="route.applied ? 'ok' : 'warn'" dot>
                                        {{
                                            route.applied
                                                ? t("stacks.balancing.services.applied")
                                                : t("stacks.balancing.services.notApplied")
                                        }}
                                    </BaseBadge>
                                </div>
                                <div class="gw-route-actions">
                                    <label class="gw-toggle" :title="t('gateway.endpoint.actions.toggle', { name: route.service })">
                                        <input
                                            type="checkbox"
                                            :checked="route.enabled"
                                            :disabled="isSaving(route.id) || offline"
                                            :aria-label="t('gateway.endpoint.actions.toggle', { name: route.service })"
                                            :data-cy="'gateway-endpoint-enabled-' + route.service"
                                            @change="onToggle(route, $event)"
                                        />
                                        <span>{{ t("stacks.balancing.actions.enabled") }}</span>
                                        <BaseSpinner v-if="isSaving(route.id)" size="sm" />
                                    </label>
                                    <BaseButton
                                        size="sm"
                                        variant="secondary"
                                        icon="edit"
                                        :disabled="isSaving(route.id) || offline"
                                        :data-cy="'gateway-endpoint-edit-' + route.service"
                                        @click="openEdit(route)"
                                    >
                                        {{ t("stacks.balancing.actions.edit") }}
                                    </BaseButton>
                                    <BaseButton
                                        size="sm"
                                        variant="danger"
                                        icon="trash"
                                        :disabled="isSaving(route.id) || offline"
                                        :data-cy="'gateway-endpoint-delete-' + route.service"
                                        @click="onDelete(route)"
                                    >
                                        {{ t("stacks.balancing.actions.delete") }}
                                    </BaseButton>
                                </div>
                            </header>
                            <dl class="gw-route-facts">
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.ingress") }}</dt>
                                    <dd class="mono">{{ ingressLabel(route) }}</dd>
                                </div>
                                <div class="gw-route-fact gw-route-fact-wide">
                                    <dt class="label">{{ t("gateway.endpoint.facts.upstreams") }}</dt>
                                    <dd class="mono">{{ upstreamsLabel(route) }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("gateway.endpoint.facts.healthChecks") }}</dt>
                                    <dd>
                                        {{
                                            route.healthChecks
                                                ? t("stacks.balancing.actions.enabled")
                                                : t("stacks.balancing.services.disabled")
                                        }}
                                    </dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.healthPath") }}</dt>
                                    <dd class="mono">{{ route.healthPath }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.algorithm") }}</dt>
                                    <dd>{{ algorithmLabel(route.algorithm) }}</dd>
                                </div>
                                <div class="gw-route-fact">
                                    <dt class="label">{{ t("stacks.balancing.services.tlsMode") }}</dt>
                                    <dd>{{ tlsLabel(route.tlsMode) }}</dd>
                                </div>
                            </dl>
                            <p v-if="route.error" class="gw-route-error" role="alert">
                                <Icon name="alert" :size="14" />
                                <span>{{ route.error }}</span>
                            </p>
                            <div class="gw-targets-block">
                                <span class="label">{{ t("stacks.balancing.services.targets") }}</span>
                                <p v-if="route.targets.length === 0" class="gw-targets-empty">
                                    {{ t("stacks.balancing.services.noTargets") }}
                                </p>
                                <ul v-else class="gw-targets">
                                    <li
                                        v-for="target in route.targets"
                                        :key="target.containerId + '|' + target.address + '|' + target.port"
                                        class="gw-target"
                                    >
                                        <span class="gw-target-main">
                                            <BaseBadge :tone="healthTone(target.health)" dot>{{ healthLabel(target.health) }}</BaseBadge>
                                            <span class="gw-target-address mono" :title="targetTitle(target)">{{ target.address }}</span>
                                            <span v-if="target.containerName" class="gw-target-name">{{ target.containerName }}</span>
                                        </span>
                                        <span v-if="hasCount(target.requests) || hasCount(target.fails)" class="gw-target-stats mono">
                                            <span v-if="hasCount(target.requests)">
                                                {{ t("stacks.balancing.services.requests") }}: {{ target.requests }}
                                            </span>
                                            <span v-if="hasCount(target.fails)">
                                                {{ t("stacks.balancing.services.fails") }}: {{ target.fails }}
                                            </span>
                                        </span>
                                    </li>
                                </ul>
                            </div>
                            <GatewayRouteParticipants :participants="route.participants" />
                        </article>
                    </div>
                </BaseCard>

                <BaseCard padding="md">
                    <form class="gw-form" novalidate data-cy="gateway-settings-form" @submit.prevent="saveSettings">
                        <div class="gw-card-head">
                            <div class="gw-card-heading">
                                <h2 class="section-label gw-card-title">{{ t("gateway.settings.title") }}</h2>
                                <p class="gw-desc">{{ t("gateway.settings.description") }}</p>
                            </div>
                        </div>
                        <p class="gw-desc">{{ t("gateway.settings.portsHint") }}</p>
                        <dl class="gw-facts">
                            <div class="gw-fact">
                                <dt class="label">{{ t("stacks.balancing.gateway.httpPort") }}</dt>
                                <dd class="mono">{{ formatPort(gatewaySettings?.httpPort ?? null) }}</dd>
                            </div>
                            <div class="gw-fact">
                                <dt class="label">{{ t("stacks.balancing.gateway.httpsPort") }}</dt>
                                <dd class="mono">{{ formatPort(gatewaySettings?.httpsPort ?? null) }}</dd>
                            </div>
                            <div class="gw-fact">
                                <dt class="label">{{ t("stacks.balancing.gateway.portPool") }}</dt>
                                <dd class="mono">{{ portPoolLabel(gatewaySettings?.portPool ?? []) }}</dd>
                            </div>
                        </dl>
                        <div class="gw-form-grid">
                            <BaseField
                                id="gateway-settings-image"
                                class="gw-field-wide"
                                :label="t('gateway.settings.fields.image')"
                                :hint="t('gateway.settings.fields.imageHint')"
                                :error="settingsErrorFor('image')"
                                required
                            >
                                <BaseInput
                                    id="gateway-settings-image"
                                    v-model="settingsForm.image"
                                    :disabled="savingSettings || offline"
                                    :invalid="Boolean(settingsErrorFor('image'))"
                                    mono
                                    data-cy="gateway-settings-image"
                                />
                            </BaseField>
                            <BaseField
                                id="gateway-settings-acme-directory"
                                class="gw-field-wide"
                                :label="t('gateway.settings.fields.acmeDirectory')"
                                :hint="t('gateway.settings.fields.acmeDirectoryHint')"
                                :error="settingsErrorFor('acmeDirectory')"
                            >
                                <BaseInput
                                    id="gateway-settings-acme-directory"
                                    v-model="settingsForm.acmeDirectory"
                                    :disabled="savingSettings || offline"
                                    :invalid="Boolean(settingsErrorFor('acmeDirectory'))"
                                    placeholder="https://step-ca.example.com/acme/acme/directory"
                                    mono
                                    data-cy="gateway-settings-acme-directory"
                                />
                            </BaseField>
                            <BaseField
                                id="gateway-settings-acme-root"
                                class="gw-field-wide"
                                :label="t('gateway.settings.fields.acmeTrustedRootPem')"
                                :hint="t('gateway.settings.fields.acmeTrustedRootPemHint')"
                            >
                                <textarea
                                    id="gateway-settings-acme-root"
                                    v-model="settingsForm.acmeTrustedRootPem"
                                    class="field-input gw-textarea"
                                    rows="5"
                                    spellcheck="false"
                                    placeholder="-----BEGIN CERTIFICATE-----"
                                    :disabled="savingSettings || offline"
                                    data-cy="gateway-settings-acme-root"
                                ></textarea>
                            </BaseField>
                            <BaseField
                                id="gateway-settings-dns"
                                class="gw-field-wide"
                                :label="t('gateway.settings.fields.dnsServers')"
                                :hint="t('gateway.settings.fields.dnsServersHint')"
                                :error="settingsErrorFor('dnsServers')"
                            >
                                <textarea
                                    id="gateway-settings-dns"
                                    v-model="settingsForm.dnsServersInput"
                                    class="field-input gw-textarea"
                                    rows="3"
                                    spellcheck="false"
                                    placeholder="1.1.1.1, 9.9.9.9"
                                    :disabled="savingSettings || offline"
                                    :aria-invalid="settingsErrorFor('dnsServers') ? 'true' : undefined"
                                    data-cy="gateway-settings-dns"
                                ></textarea>
                            </BaseField>
                            <BaseField
                                id="gateway-settings-trusted-proxies"
                                class="gw-field-wide"
                                :label="t('gateway.settings.fields.trustedProxies')"
                                :hint="t('gateway.settings.fields.trustedProxiesHint')"
                                :error="settingsErrorFor('trustedProxies')"
                            >
                                <textarea
                                    id="gateway-settings-trusted-proxies"
                                    v-model="settingsForm.trustedProxiesInput"
                                    class="field-input gw-textarea"
                                    rows="3"
                                    spellcheck="false"
                                    placeholder="10.0.0.0/8, 192.168.1.10"
                                    :disabled="savingSettings || offline"
                                    :aria-invalid="settingsErrorFor('trustedProxies') ? 'true' : undefined"
                                    data-cy="gateway-settings-trusted-proxies"
                                ></textarea>
                            </BaseField>
                            <label class="gw-check gw-field-wide">
                                <input
                                    v-model="settingsForm.acmeDisableTlsAlpn"
                                    type="checkbox"
                                    :disabled="savingSettings || offline"
                                    data-cy="gateway-settings-acme-disable-tls-alpn"
                                />
                                <span class="gw-check-body">
                                    <span class="gw-check-label">{{ t("gateway.settings.fields.acmeDisableTlsAlpn") }}</span>
                                    <span class="gw-check-hint">{{ t("gateway.settings.fields.acmeDisableTlsAlpnHint") }}</span>
                                </span>
                            </label>
                            <label class="gw-check gw-field-wide">
                                <input
                                    v-model="settingsForm.hstsEnabled"
                                    type="checkbox"
                                    :disabled="savingSettings || offline"
                                    data-cy="gateway-settings-hsts-enabled"
                                />
                                <span class="gw-check-body">
                                    <span class="gw-check-label">{{ t("gateway.settings.fields.hstsEnabled") }}</span>
                                    <span class="gw-check-hint">{{ t("gateway.settings.fields.hstsEnabledHint") }}</span>
                                </span>
                            </label>
                            <label class="gw-check gw-field-wide">
                                <input
                                    v-model="settingsForm.enabled"
                                    type="checkbox"
                                    :disabled="savingSettings || offline"
                                    data-cy="gateway-settings-enabled"
                                />
                                <span class="gw-check-body">
                                    <span class="gw-check-label">{{ t("gateway.settings.fields.enabled") }}</span>
                                    <span class="gw-check-hint">{{ t("gateway.settings.fields.enabledHint") }}</span>
                                </span>
                            </label>
                        </div>
                        <p v-if="settingsError" class="gw-form-error" role="alert" data-cy="gateway-settings-error">
                            <Icon name="alert" :size="15" />
                            <span>{{ settingsError }}</span>
                        </p>
                        <p v-if="settingsSaved" class="gw-success" role="status" data-cy="gateway-settings-saved">
                            <Icon name="check" :size="15" />
                            <span>{{ t("gateway.settings.saved") }}</span>
                        </p>
                        <div class="gw-settings-actions">
                            <BaseButton
                                type="submit"
                                variant="primary"
                                icon="save"
                                :loading="savingSettings"
                                :disabled="offline || savingSettings"
                                data-cy="gateway-settings-save"
                            >
                                {{ savingSettings ? t("gateway.settings.saving") : t("gateway.settings.save") }}
                            </BaseButton>
                        </div>
                    </form>
                </BaseCard>
            </template>
        </template>

        <GatewayJoinRouteModal v-if="joinModal" :open="true" :remote="joinModal.remote" @saved="onJoinSaved" @close="joinModal = null" />

        <GatewayEndpointRouteModal
            v-if="routeModal && overview"
            :open="true"
            :existing-route="routeModal.route"
            :overview="overview"
            @saved="onRouteSaved"
            @close="routeModal = null"
        />
    </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { GATEWAY_MAX_TRUSTED_PROXIES } from "../../../common/gateway";
import type {
    GatewayAlgorithm,
    GatewayOverview,
    GatewayRemoteRoute,
    GatewayRouteStatus,
    GatewaySettings,
    GatewayStackStatus,
    GatewayTarget,
    GatewayTargetHealth,
    GatewayTlsMode,
} from "../../../common/gateway";
import GatewayEndpointRouteModal from "../components/gateway/GatewayEndpointRouteModal.vue";
import GatewayJoinRouteModal from "../components/gateway/GatewayJoinRouteModal.vue";
import GatewayRouteParticipants from "../components/gateway/GatewayRouteParticipants.vue";
import BaseBadge from "../components/ui/BaseBadge.vue";
import BaseButton from "../components/ui/BaseButton.vue";
import BaseCard from "../components/ui/BaseCard.vue";
import BaseEmptyState from "../components/ui/BaseEmptyState.vue";
import BaseField from "../components/ui/BaseField.vue";
import BaseInput from "../components/ui/BaseInput.vue";
import BaseSpinner from "../components/ui/BaseSpinner.vue";
import Icon from "../components/ui/Icon.vue";
import { deleteGatewayEndpointRoute, getGatewayOverview, saveGatewayEndpointRoute, saveGatewaySettings } from "../lib/gateway";
import {
    buildGatewayPeerNameMap,
    buildGatewaySettingsPatch,
    defaultGatewaySettingsFormState,
    gatewaySharedRouteBlockedReason,
    isGatewayDataPlaneUnavailable,
    isValidGatewayAcmeDirectoryUrl,
    isValidGatewayImage,
    mapGatewayCertificates,
    mapGatewayDataPlaneStatus,
    mapGatewayWarnings,
    parseGatewayDnsServersInput,
    parseGatewayTrustedProxiesInput,
} from "../lib/gateway-admin";
import type { GatewaySettingsFormState, GatewaySharedRouteReason } from "../lib/gateway-admin";
import { translateMessage, useI18n } from "../lib/i18n";
import { connection } from "../lib/socket";
import type { BaseRes } from "../lib/types";
import { confirm } from "../stores/confirm";
import { session } from "../stores/session";
import { toastError, toastSuccess } from "../stores/toasts";

type Tone = "neutral" | "ok" | "warn" | "err" | "accent";

interface GatewayFact {
    key: string;
    label: string;
    value: string;
}

const { t, locale } = useI18n();

const overview = ref<GatewayOverview | null>(null);
const loading = ref(false);
const refreshing = ref(false);
const fetchError = ref("");
const savingIds = ref<string[]>([]);
const routeModal = ref<{ route: GatewayRouteStatus | null } | null>(null);
const joinModal = ref<{ remote: GatewayRemoteRoute } | null>(null);
const settingsForm = reactive<GatewaySettingsFormState>(defaultGatewaySettingsFormState());
const savingSettings = ref(false);
const settingsTouched = ref(false);
const settingsError = ref("");
const settingsSaved = ref(false);
let syncingSettings = false;
let alive = true;
let requestSeq = 0;

const isAdmin = computed(() => session.role === "admin");
const offline = computed(() => !connection.connected);
const gateway = computed<GatewayStackStatus | null>(() => overview.value?.gateway ?? null);
const gatewaySettings = computed<GatewaySettings | null>(() => overview.value?.settings ?? null);
const endpointRoutes = computed<GatewayRouteStatus[]>(() => (overview.value?.routes ?? []).filter((route) => route.kind === "endpoint"));
const stackRoutes = computed<GatewayRouteStatus[]>(() => (overview.value?.routes ?? []).filter((route) => route.kind === "stack"));
const warningViews = computed(() => mapGatewayWarnings(overview.value?.warnings));
const remoteRouteRows = computed<{ remote: GatewayRemoteRoute; reason: GatewaySharedRouteReason | null }[]>(() =>
    (overview.value?.remoteRoutes ?? []).map((remote) => ({
        remote,
        reason: gatewaySharedRouteBlockedReason(remote),
    })),
);
const peerNames = computed(() => buildGatewayPeerNameMap(overview.value));
const certificateViews = computed(() => mapGatewayCertificates(overview.value?.certificates, peerNames.value, { locale: locale.value }));
const dataPlaneView = computed(() => mapGatewayDataPlaneStatus(overview.value?.dataPlane, peerNames.value));
const dataPlaneUnavailable = computed(() => isGatewayDataPlaneUnavailable(overview.value?.dataPlane, overview.value?.settings?.image));

const adminOnlyDescription = computed(() => fetchError.value || t("gateway.adminOnly.description"));

const gatewayTone = computed<Tone>(() => {
    const current = gateway.value;
    if (!current) {
        return "neutral";
    }
    return current.running ? "ok" : current.present ? "warn" : "neutral";
});

const gatewayLabel = computed(() => {
    const current = gateway.value;
    if (!current) {
        return "";
    }
    if (current.running) {
        return t("stacks.balancing.gateway.running");
    }
    return current.present ? t("stacks.balancing.gateway.stopped") : t("stacks.balancing.gateway.notCreated");
});

function formatPort(port: number | null): string {
    return port === null ? "—" : String(port);
}

function portPoolLabel(ports: readonly number[]): string {
    return ports.length > 0 ? ports.join(", ") : t("stacks.balancing.gateway.portPoolEmpty");
}

const gatewayFacts = computed<GatewayFact[]>(() => {
    const current = gateway.value;
    if (!current) {
        return [];
    }
    const settings = gatewaySettings.value;
    const pool = current.portPool.length > 0 ? current.portPool : (settings?.portPool ?? []);
    return [
        {
            key: "enabled",
            label: t("gateway.state.enabled"),
            value: settings?.enabled ? t("stacks.balancing.actions.enabled") : t("stacks.balancing.services.disabled"),
        },
        { key: "image", label: t("stacks.balancing.gateway.image"), value: current.image ?? settings?.image ?? "—" },
        { key: "version", label: t("stacks.balancing.gateway.version"), value: current.version ?? "—" },
        {
            key: "httpPort",
            label: t("stacks.balancing.gateway.httpPort"),
            value: formatPort(current.httpPort ?? settings?.httpPort ?? null),
        },
        {
            key: "httpsPort",
            label: t("stacks.balancing.gateway.httpsPort"),
            value: formatPort(current.httpsPort ?? settings?.httpsPort ?? null),
        },
        { key: "portPool", label: t("stacks.balancing.gateway.portPool"), value: portPoolLabel(pool) },
    ];
});

function message(res: BaseRes, fallbackKey: string): string {
    return translateMessage(res.msg, res.msgi18n === true) || t(fallbackKey);
}

function assignSettingsForm(settings?: GatewaySettings | null): void {
    syncingSettings = true;
    Object.assign(settingsForm, defaultGatewaySettingsFormState(settings));
    syncingSettings = false;
}

function syncSettingsForm(): void {
    assignSettingsForm(overview.value?.settings);
    settingsTouched.value = false;
    settingsError.value = "";
    settingsSaved.value = false;
}

async function loadOverview(manual = false): Promise<void> {
    if (session.role === null || offline.value) {
        return;
    }
    const seq = ++requestSeq;
    if (manual) {
        refreshing.value = true;
    }
    if (!overview.value) {
        loading.value = true;
    }
    const res = await getGatewayOverview();
    if (!alive || seq !== requestSeq) {
        return;
    }
    loading.value = false;
    refreshing.value = false;
    if (res.ok && res.overview) {
        overview.value = res.overview;
        fetchError.value = "";
        syncSettingsForm();
        return;
    }
    fetchError.value = message(res, "gateway.errors.load");
}

function refresh(): void {
    if (loading.value || refreshing.value) {
        return;
    }
    void loadOverview(true);
}

function applyOverview(next?: GatewayOverview): void {
    if (next) {
        overview.value = next;
        fetchError.value = "";
        return;
    }
    void loadOverview();
}

function isSaving(id: string): boolean {
    return savingIds.value.includes(id);
}

function startSaving(id: string): void {
    if (!savingIds.value.includes(id)) {
        savingIds.value = [...savingIds.value, id];
    }
}

function stopSaving(id: string): void {
    savingIds.value = savingIds.value.filter((item) => item !== id);
}

function openCreate(): void {
    routeModal.value = { route: null };
}

function openEdit(route: GatewayRouteStatus): void {
    routeModal.value = { route };
}

function onRouteSaved(next?: GatewayOverview): void {
    applyOverview(next);
}

function openJoin(remote: GatewayRemoteRoute): void {
    joinModal.value = { remote };
}

async function refreshOverviewAfterJoin(): Promise<void> {
    if (session.role === null || offline.value) {
        return;
    }
    const seq = ++requestSeq;
    const res = await getGatewayOverview();
    if (!alive || seq !== requestSeq) {
        return;
    }
    if (res.ok && res.overview) {
        overview.value = res.overview;
        fetchError.value = "";
        return;
    }
    fetchError.value = message(res, "gateway.errors.load");
}

function onJoinSaved(): void {
    joinModal.value = null;
    void refreshOverviewAfterJoin();
}

function remoteIngressLabel(remote: GatewayRemoteRoute): string {
    if (remote.ingressMode === "port") {
        return t("stacks.balancing.services.port", { port: remote.listenPort === null ? "—" : remote.listenPort });
    }
    const hostnames = remote.hostnames.filter((hostname) => hostname.length > 0);
    return hostnames.length > 0 ? hostnames.join(", ") : "—";
}

function endpointEnabledLabel(enabled: boolean): string {
    return enabled ? t("stacks.balancing.services.active") : t("stacks.balancing.services.disabled");
}

function endpointEnabledTone(enabled: boolean): Tone {
    return enabled ? "ok" : "warn";
}

function ingressLabel(route: GatewayRouteStatus): string {
    if (route.ingressMode === "port") {
        return t("stacks.balancing.services.port", { port: route.listenPort === null ? "—" : route.listenPort });
    }
    const hostnames = route.hostnames.filter((hostname) => hostname.length > 0);
    return hostnames.length > 0 ? hostnames.join(", ") : "—";
}

function upstreamsLabel(route: GatewayRouteStatus): string {
    const upstreams = route.upstreams.filter((upstream) => upstream.length > 0);
    return upstreams.length > 0 ? upstreams.join(", ") : "—";
}

function algorithmLabel(algorithm: GatewayAlgorithm): string {
    return algorithm === "round_robin"
        ? t("stacks.balancing.options.algorithmRoundRobin")
        : t("stacks.balancing.options.algorithmLeastConn");
}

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

function healthLabel(health: GatewayTargetHealth): string {
    switch (health) {
        case "healthy":
            return t("stacks.balancing.health.healthy");
        case "unhealthy":
            return t("stacks.balancing.health.unhealthy");
        default:
            return t("stacks.balancing.health.unknown");
    }
}

function healthTone(health: GatewayTargetHealth): Tone {
    if (health === "healthy") {
        return "ok";
    }
    if (health === "unhealthy") {
        return "err";
    }
    return "neutral";
}

function hasCount(value: number | null | undefined): boolean {
    return typeof value === "number" && Number.isFinite(value);
}

function targetTitle(target: GatewayTarget): string {
    return [target.containerName, target.network].filter((part) => part.length > 0).join(" · ");
}

async function onToggle(route: GatewayRouteStatus, event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const enabled = input.checked;
    if (isSaving(route.id)) {
        input.checked = route.enabled;
        return;
    }
    startSaving(route.id);
    const res = await saveGatewayEndpointRoute({ id: route.id, enabled });
    stopSaving(route.id);
    if (!alive) {
        return;
    }
    if (res.ok) {
        toastSuccess(t(enabled ? "gateway.endpoint.toasts.enabled" : "gateway.endpoint.toasts.disabled"));
        applyOverview(res.overview);
        return;
    }
    input.checked = route.enabled;
    toastError(message(res, "gateway.endpoint.errors.toggle"));
}

async function onDelete(route: GatewayRouteStatus): Promise<void> {
    if (isSaving(route.id)) {
        return;
    }
    const confirmed = await confirm({
        title: t("gateway.endpoint.confirm.deleteTitle"),
        message: t("gateway.endpoint.confirm.deleteBody", { name: route.service }),
        confirmLabel: t("stacks.balancing.actions.delete"),
        cancelLabel: t("stacks.balancing.actions.cancel"),
        danger: true,
    });
    if (!confirmed) {
        return;
    }
    startSaving(route.id);
    const res = await deleteGatewayEndpointRoute(route.id);
    stopSaving(route.id);
    if (!alive) {
        return;
    }
    if (res.ok) {
        toastSuccess(t("gateway.endpoint.toasts.deleted"));
        applyOverview(res.overview);
        return;
    }
    toastError(message(res, "gateway.endpoint.errors.delete"));
}

const settingsErrors = computed<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    if (!isValidGatewayImage(settingsForm.image)) {
        out.image = t("gateway.settings.errors.image");
    }
    if (!isValidGatewayAcmeDirectoryUrl(settingsForm.acmeDirectory)) {
        out.acmeDirectory = t("gateway.settings.errors.acmeDirectory");
    }
    const dns = parseGatewayDnsServersInput(settingsForm.dnsServersInput);
    if (dns.invalid.length > 0) {
        out.dnsServers = t("gateway.settings.errors.dnsServers", { server: dns.invalid[0] });
    }
    const trustedProxies = parseGatewayTrustedProxiesInput(settingsForm.trustedProxiesInput);
    if (trustedProxies.invalid.length > 0) {
        out.trustedProxies = t("gateway.settings.errors.trustedProxies", { proxy: trustedProxies.invalid[0] });
    } else if (trustedProxies.proxies.length > GATEWAY_MAX_TRUSTED_PROXIES) {
        out.trustedProxies = t("gateway.settings.errors.trustedProxiesLimit", { count: GATEWAY_MAX_TRUSTED_PROXIES });
    }
    return out;
});

function settingsErrorFor(field: string): string {
    return settingsTouched.value ? (settingsErrors.value[field] ?? "") : "";
}

async function saveSettings(): Promise<void> {
    if (savingSettings.value || offline.value) {
        return;
    }
    settingsTouched.value = true;
    settingsError.value = "";
    settingsSaved.value = false;
    if (Object.keys(settingsErrors.value).length > 0) {
        settingsError.value = t("gateway.settings.errors.fixErrors");
        return;
    }
    savingSettings.value = true;
    const res = await saveGatewaySettings(buildGatewaySettingsPatch(settingsForm));
    if (!alive) {
        return;
    }
    savingSettings.value = false;
    if (!res.ok || !res.settings) {
        settingsError.value = message(res, "gateway.settings.errors.save");
        return;
    }
    if (res.overview) {
        overview.value = res.overview;
        fetchError.value = "";
    }
    assignSettingsForm(res.settings);
    settingsTouched.value = false;
    settingsError.value = "";
    settingsSaved.value = true;
    toastSuccess(t("gateway.settings.saved"));
}

watch(
    settingsForm,
    () => {
        if (syncingSettings) {
            return;
        }
        settingsError.value = "";
        settingsSaved.value = false;
    },
    { deep: true, flush: "sync" },
);

watch(
    () => [session.role, connection.connected] as const,
    ([role, online]) => {
        if (role === null || !online) {
            return;
        }
        void loadOverview();
    },
    { immediate: true },
);

onBeforeUnmount(() => {
    alive = false;
    requestSeq += 1;
});
</script>

<style scoped>
.gateway-page {
    display: flex;
    flex-direction: column;
    gap: 14px;
    width: 100%;
    max-width: 1200px;
    margin: 0 auto;
    padding: 20px 24px 26px;
}

.page-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
}

.page-head h1 {
    font-size: 20px;
    font-weight: 650;
    letter-spacing: -0.015em;
    line-height: 1.2;
}

.page-sub {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 11.5px;
}

.gw-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 32px 16px;
    color: var(--muted);
    font-size: 12px;
}

.gw-state p {
    margin: 0;
}

.gw-alert {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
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

.gw-alert-text {
    flex: 1;
    min-width: 140px;
    overflow-wrap: anywhere;
}

.gw-card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
}

.gw-card-heading {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
    flex-wrap: wrap;
}

.gw-card-title {
    margin: 0;
}

.gw-desc {
    margin: 4px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

.gw-gateway-name {
    color: var(--subtle);
    font-size: 11px;
    overflow-wrap: anywhere;
}

.gw-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

.gw-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 10px 16px;
    margin: 12px 0 0;
}

.gw-fact {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
}

.gw-fact dt,
.gw-route-fact dt {
    margin: 0;
}

.gw-fact dd {
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    overflow-wrap: anywhere;
}

.gw-routes {
    display: flex;
    flex-direction: column;
    margin-top: 8px;
}

.gw-route {
    padding: 12px 0;
    border-top: 1px solid var(--line-soft);
    min-width: 0;
}

.gw-route:first-child {
    border-top: 0;
    padding-top: 4px;
}

.gw-route:last-child {
    padding-bottom: 0;
}

.gw-route-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
}

.gw-route-title {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex-wrap: wrap;
}

.svc-ico {
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    flex: none;
    border: 1px solid var(--line);
    border-radius: 5px;
    background: var(--raised);
    color: var(--muted);
}

.gw-route-name {
    color: var(--ink);
    font-size: 13px;
    font-weight: 600;
    overflow-wrap: anywhere;
}

.gw-route-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
}

.gw-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--muted);
    font-size: 11.5px;
    cursor: pointer;
}

.gw-toggle input {
    accent-color: var(--accent);
}

.gw-route-facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: 8px 14px;
    margin: 10px 0 0;
    padding: 10px 12px;
    border: 1px solid var(--line-soft);
    border-radius: var(--radius-panel);
    background: var(--raised);
}

.gw-route-fact {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.gw-route-fact-wide {
    grid-column: 1 / -1;
}

.gw-route-fact dd {
    margin: 0;
    color: var(--ink);
    font-size: 12px;
    overflow-wrap: anywhere;
}

.gw-cert-expiry-warn {
    color: var(--warn) !important;
    font-weight: 600;
}

.gw-cert-expiry-err {
    color: var(--err) !important;
    font-weight: 600;
}

.gw-cert-holders {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 8px;
}

.gw-route-error {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    margin: 8px 0 0;
    padding: 8px 10px;
    border: 1px solid var(--err-line);
    border-radius: var(--radius-panel);
    background: var(--err-soft);
    color: var(--err);
    font-size: 11.5px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.gw-targets-block {
    margin-top: 10px;
}

.gw-targets-empty {
    margin: 5px 0 0;
    color: var(--muted);
    font-size: 11.5px;
}

.gw-targets {
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin: 6px 0 0;
    padding: 0;
    list-style: none;
}

.gw-target {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 6px 8px;
    border: 1px solid var(--line-soft);
    border-radius: 4px;
    background: var(--surface);
    font-size: 11.5px;
    min-width: 0;
}

.gw-target-main {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
    min-width: 0;
}

.gw-target-address {
    color: var(--ink);
    overflow-wrap: anywhere;
}

.gw-target-name {
    color: var(--muted);
    overflow-wrap: anywhere;
}

.gw-target-stats {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    color: var(--muted);
}

.gw-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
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

.gw-success {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 9px 11px;
    border: 1px solid var(--ok-line, var(--line));
    border-radius: var(--radius-panel);
    background: var(--ok-soft, var(--raised));
    color: var(--ok, var(--ink));
    font-size: 12px;
    line-height: 1.45;
}

.gw-settings-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    flex-wrap: wrap;
}

.gw-warnings {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 10px 0 0;
    padding: 0;
    list-style: none;
}

.gw-warning {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 8px 10px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-panel);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.45;
}

.gw-warning-body {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
}

.gw-warning-title {
    font-weight: 600;
}

.gw-warning-message {
    overflow-wrap: anywhere;
}

.gw-remote-reason {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    margin: 8px 0 0;
    padding: 8px 10px;
    border: 1px solid var(--warn-line);
    border-radius: var(--radius-panel);
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 11.5px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.gw-dp-peers {
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin: 6px 0 0;
    padding: 0;
    list-style: none;
}

.gw-dp-peer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 6px 8px;
    border: 1px solid var(--line-soft);
    border-radius: 4px;
    background: var(--surface);
    font-size: 11.5px;
    min-width: 0;
}

.gw-dp-peer-main {
    display: flex;
    align-items: center;
    gap: 7px;
    flex-wrap: wrap;
    min-width: 0;
}

.gw-dp-peer-name {
    font-weight: 600;
    overflow-wrap: anywhere;
}

.gw-dp-peer-mode,
.gw-dp-peer-streams {
    color: var(--muted);
    font-size: 11px;
}

.gw-dp-peer-streams {
    margin-left: auto;
}

.gw-dp-peer-error {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    flex-basis: 100%;
    margin: 0;
    color: var(--err);
    font-size: 11px;
    line-height: 1.4;
    overflow-wrap: anywhere;
}

.gw-dp-routes {
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin: 6px 0 0;
    padding: 0;
    list-style: none;
}

.gw-dp-route {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 6px 8px;
    border: 1px solid var(--line-soft);
    border-radius: 4px;
    background: var(--surface);
    color: var(--muted);
    font-size: 11px;
}

.gw-hint {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.45;
}

@media (max-width: 767px) {
    .gateway-page {
        padding: 14px 12px 22px;
    }

    .gw-route-actions {
        width: 100%;
    }
}

@media (max-width: 560px) {
    .gw-form-grid {
        grid-template-columns: 1fr;
    }
}
</style>
