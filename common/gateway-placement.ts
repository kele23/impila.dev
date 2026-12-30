/**
 * Shared placement contract for gateway-aware drain/move and placement.
 * Keep this module free of runtime imports: it is used by server services and the web app.
 */

/** Top-level compose extension that carries the stack-level movable default. */
export const GATEWAY_PLACEMENT_EXTENSION = "x-impila";
/** Key inside the top-level extension that marks every service movable by default. */
export const GATEWAY_PLACEMENT_MOVABLE_KEY = "movable";
/** Compose service label that marks (or opts out) one service as movable/stateless. */
export const GATEWAY_MOVABLE_LABEL = "impila.movable";

export type GatewayPlacementMarkerValue = "movable" | "immovable" | "unmarked" | "invalid";
export type GatewayPlacementMarkerSource = "stack" | "service" | "none";

export interface GatewayPlacementMarkerIssue {
    code: "invalid-extension" | "invalid-marker-value";
    scope: "stack" | "service";
    service: string | null;
    field: string;
    value: string;
    message: string;
}

/** Stack-level marker declaration from x-impila.movable. */
export interface GatewayStackPlacementMarker {
    value: GatewayPlacementMarkerValue;
    raw: string | null;
}

/** Effective marker for one compose service. */
export interface GatewayServicePlacementMarker {
    service: string;
    value: GatewayPlacementMarkerValue;
    /** True only when value is "movable". */
    movable: boolean;
    source: GatewayPlacementMarkerSource;
    raw: string | null;
}

export interface GatewayPlacementMarker {
    stack: GatewayStackPlacementMarker;
    services: GatewayServicePlacementMarker[];
    issues: GatewayPlacementMarkerIssue[];
}

export type GatewayPlacementVolumeKind = "named-volume" | "bind-mount" | "anonymous-volume" | "tmpfs" | "volumes-from" | "unknown";

/** One volume-like mount declared by a compose service. */
export interface GatewayPlacementVolume {
    service: string;
    kind: GatewayPlacementVolumeKind;
    source: string | null;
    target: string | null;
    /** True when the mount can hold state and therefore blocks placement (everything except tmpfs). */
    stateful: boolean;
}

export interface GatewayPlacementServiceAnalysis {
    service: string;
    marker: GatewayServicePlacementMarker;
    volumes: GatewayPlacementVolume[];
    /** Compose deploy.replicas when it is a positive integer; null otherwise. Informational only: never used as live eligibility input. */
    declaredReplicas: number | null;
}

export interface GatewayPlacementComposeAnalysis {
    parsed: boolean;
    parseError: string | null;
    /** Constructs (extends/include/unresolved merge keys) that require the resolved compose config. */
    unresolved: string[];
    marker: GatewayPlacementMarker;
    services: GatewayPlacementServiceAnalysis[];
}

/**
 * Live facts passed by the caller (3b/3c). Both fields are required for every marked
 * service: absent entries and missing/invalid values fail closed instead of falling
 * back to compose deploy.replicas.
 */
export interface GatewayPlacementHealth {
    replicas: number;
    alternativeHealthyTargets: number;
}

export interface GatewayPlacementInput {
    compose: string | Record<string, unknown>;
    health?: Record<string, GatewayPlacementHealth>;
}

export type GatewayPlacementReasonCode =
    | "compose-unparseable"
    | "compose-unresolved"
    | "no-services"
    | "not-marked"
    | "marker-disabled"
    | "invalid-marker"
    | "stateful-volume"
    | "missing-health"
    | "invalid-health"
    | "sole-replica"
    | "no-alternative-healthy-target";

export interface GatewayPlacementReasonDetails {
    kind?: GatewayPlacementVolumeKind;
    source?: string;
    target?: string;
    field?: string;
    value?: string;
    unresolved?: string[];
    invalidFields?: string[];
    replicas?: number;
    alternativeHealthyTargets?: number;
}

export interface GatewayPlacementReason {
    code: GatewayPlacementReasonCode;
    /** Service the reason belongs to, or null for stack-wide reasons. */
    service: string | null;
    message: string;
    details?: GatewayPlacementReasonDetails;
}

export interface GatewayPlacementServiceEligibility {
    service: string;
    eligible: boolean;
    marker: GatewayServicePlacementMarker;
    volumes: GatewayPlacementVolume[];
    reasons: GatewayPlacementReason[];
}

export interface GatewayPlacementEligibility {
    eligible: boolean;
    reasons: GatewayPlacementReason[];
    services: GatewayPlacementServiceEligibility[];
    marker: GatewayPlacementMarker;
}

/** Accept booleans and the literal strings true/false (case-insensitive, trimmed). */
export function normalizeGatewayMovableValue(value: unknown): boolean | null {
    if (typeof value === "boolean") {
        return value;
    }
    if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (normalized === "true") {
            return true;
        }
        if (normalized === "false") {
            return false;
        }
    }
    return null;
}

export function emptyGatewayPlacementMarker(): GatewayPlacementMarker {
    return {
        stack: { value: "unmarked", raw: null },
        services: [],
        issues: [],
    };
}

function markerIssueReason(issue: GatewayPlacementMarkerIssue): GatewayPlacementReason {
    return {
        code: "invalid-marker",
        service: issue.service,
        message: issue.message,
        details: { field: issue.field, value: issue.value },
    };
}

function serviceMarkerReason(marker: GatewayServicePlacementMarker): GatewayPlacementReason | null {
    if (marker.value === "immovable") {
        return {
            code: "marker-disabled",
            service: marker.service,
            message: `Service "${marker.service}" is explicitly marked not movable.`,
        };
    }
    if (marker.value === "unmarked") {
        return {
            code: "not-marked",
            service: marker.service,
            message:
                `Service "${marker.service}" is not marked movable; set labels.${GATEWAY_MOVABLE_LABEL}=true ` +
                `or top-level ${GATEWAY_PLACEMENT_EXTENSION}.${GATEWAY_PLACEMENT_MOVABLE_KEY}: true.`,
        };
    }
    return null;
}

function statefulVolumeReason(volume: GatewayPlacementVolume): GatewayPlacementReason {
    const source = volume.source ?? "(anonymous)";
    const target = volume.target ?? "(unknown)";
    const details: GatewayPlacementReasonDetails = { kind: volume.kind, target };
    if (volume.source !== null) {
        details.source = volume.source;
    }
    return {
        code: "stateful-volume",
        service: volume.service,
        message: `Service "${volume.service}" has a stateful ${volume.kind} mount (${source} -> ${target}); only tmpfs mounts are allowed for movable services.`,
        details,
    };
}

function isNonNegativeInteger(value: unknown): boolean {
    return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Pure guard over a parsed compose analysis. Markers gate the remaining checks:
 * services that are not effectively movable report the marker reason only.
 */
export function evaluateGatewayPlacementAnalysis(
    analysis: GatewayPlacementComposeAnalysis,
    health: Record<string, GatewayPlacementHealth> = {},
): GatewayPlacementEligibility {
    if (!analysis.parsed) {
        const message = analysis.parseError
            ? `Compose configuration could not be parsed (${analysis.parseError}), so placement eligibility cannot be established.`
            : "Compose configuration could not be parsed, so placement eligibility cannot be established.";
        return {
            eligible: false,
            reasons: [{ code: "compose-unparseable", service: null, message }],
            services: [],
            marker: analysis.marker,
        };
    }
    if (analysis.unresolved.length > 0) {
        return {
            eligible: false,
            reasons: [
                {
                    code: "compose-unresolved",
                    service: null,
                    message: `Compose configuration uses constructs that require the resolved compose config (${analysis.unresolved.join(", ")}), so placement eligibility cannot be established from the raw file.`,
                    details: { unresolved: [...analysis.unresolved] },
                },
            ],
            services: [],
            marker: analysis.marker,
        };
    }
    if (analysis.services.length === 0) {
        return {
            eligible: false,
            reasons: [
                {
                    code: "no-services",
                    service: null,
                    message: "Compose configuration declares no services, so placement eligibility cannot be established.",
                },
            ],
            services: [],
            marker: analysis.marker,
        };
    }

    const reasons: GatewayPlacementReason[] = [];
    const seenReasons = new Set<GatewayPlacementReason>();
    const addReason = (reason: GatewayPlacementReason) => {
        if (!seenReasons.has(reason)) {
            seenReasons.add(reason);
            reasons.push(reason);
        }
    };

    const issueEntries = analysis.marker.issues.map((issue) => ({ issue, reason: markerIssueReason(issue) }));
    const stackIssueReasons = issueEntries.filter((entry) => entry.issue.scope === "stack").map((entry) => entry.reason);
    const serviceIssueReasons = new Map<string, GatewayPlacementReason[]>();
    for (const entry of issueEntries) {
        if (entry.issue.scope !== "service" || entry.issue.service === null) {
            continue;
        }
        const list = serviceIssueReasons.get(entry.issue.service) ?? [];
        list.push(entry.reason);
        serviceIssueReasons.set(entry.issue.service, list);
    }

    const serviceResults: GatewayPlacementServiceEligibility[] = [];
    for (const service of analysis.services) {
        const serviceReasons: GatewayPlacementReason[] = [];
        const addServiceReason = (reason: GatewayPlacementReason) => {
            serviceReasons.push(reason);
            addReason(reason);
        };

        if (service.marker.value === "invalid") {
            const issueList = serviceIssueReasons.get(service.service) ?? [];
            const stackIssues = service.marker.source === "stack" ? stackIssueReasons : [];
            const matchingIssues = [...stackIssues, ...issueList];
            if (matchingIssues.length > 0) {
                matchingIssues.forEach(addServiceReason);
            } else {
                addServiceReason({
                    code: "invalid-marker",
                    service: service.service,
                    message: `Service "${service.service}" has an invalid movable marker value; expected true or false.`,
                    details: {
                        field:
                            service.marker.source === "stack"
                                ? `${GATEWAY_PLACEMENT_EXTENSION}.${GATEWAY_PLACEMENT_MOVABLE_KEY}`
                                : `labels.${GATEWAY_MOVABLE_LABEL}`,
                        value: service.marker.raw ?? "",
                    },
                });
            }
        } else {
            const markerReason = serviceMarkerReason(service.marker);
            if (markerReason) {
                addServiceReason(markerReason);
            } else {
                for (const volume of service.volumes) {
                    if (volume.stateful) {
                        addServiceReason(statefulVolumeReason(volume));
                    }
                }
                const declaredHealth = health[service.service];
                if (!declaredHealth) {
                    addServiceReason({
                        code: "missing-health",
                        service: service.service,
                        message: `Service "${service.service}" has no live health facts; replicas and alternativeHealthyTargets are required for placement.`,
                    });
                } else {
                    const invalidFields: string[] = [];
                    if (!isNonNegativeInteger(declaredHealth.replicas)) {
                        invalidFields.push("replicas");
                    }
                    if (!isNonNegativeInteger(declaredHealth.alternativeHealthyTargets)) {
                        invalidFields.push("alternativeHealthyTargets");
                    }
                    if (invalidFields.length > 0) {
                        addServiceReason({
                            code: "invalid-health",
                            service: service.service,
                            message: `Service "${service.service}" has invalid live health facts (${invalidFields.join(", ")}); replicas and alternativeHealthyTargets must be non-negative finite integers.`,
                            details: { invalidFields },
                        });
                    } else {
                        const replicas = declaredHealth.replicas;
                        if (replicas < 2) {
                            addServiceReason({
                                code: "sole-replica",
                                service: service.service,
                                message: `Service "${service.service}" has ${replicas} replica(s); at least 2 replicas are required for placement.`,
                                details: { replicas },
                            });
                        }
                        const alternatives = declaredHealth.alternativeHealthyTargets;
                        if (alternatives < 1) {
                            addServiceReason({
                                code: "no-alternative-healthy-target",
                                service: service.service,
                                message: `Service "${service.service}" has no alternative healthy target while moving; at least one healthy target must remain available.`,
                                details: { alternativeHealthyTargets: alternatives },
                            });
                        }
                    }
                }
            }
        }

        serviceResults.push({
            service: service.service,
            eligible: serviceReasons.length === 0,
            marker: service.marker,
            volumes: service.volumes,
            reasons: serviceReasons,
        });
    }

    // Stack-scoped issues (including x-impila invalid values and invalid values
    // shadowed by service overrides) always block the stack.
    for (const entry of issueEntries) {
        addReason(entry.reason);
    }

    return {
        eligible: reasons.length === 0 && serviceResults.every((service) => service.eligible),
        reasons,
        services: serviceResults,
        marker: analysis.marker,
    };
}
