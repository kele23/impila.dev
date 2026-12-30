import yaml from "yaml";
import {
    GATEWAY_MOVABLE_LABEL,
    GATEWAY_PLACEMENT_EXTENSION,
    GATEWAY_PLACEMENT_MOVABLE_KEY,
    emptyGatewayPlacementMarker,
    evaluateGatewayPlacementAnalysis,
    normalizeGatewayMovableValue,
    type GatewayPlacementComposeAnalysis,
    type GatewayPlacementEligibility,
    type GatewayPlacementInput,
    type GatewayPlacementMarker,
    type GatewayPlacementMarkerIssue,
    type GatewayPlacementServiceAnalysis,
    type GatewayPlacementVolume,
    type GatewayServicePlacementMarker,
    type GatewayStackPlacementMarker,
} from "../../common/gateway-placement";

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function markerRawText(value: unknown): string {
    if (typeof value === "string") {
        return value;
    }
    if (typeof value === "number" || typeof value === "boolean" || value === null) {
        return String(value);
    }
    try {
        const text = JSON.stringify(value);
        return typeof text === "string" ? text : "";
    } catch {
        return "";
    }
}

interface ParsedComposeDocument {
    root: Record<string, unknown> | null;
    parseError: string | null;
}

function parseComposeDocument(compose: string | Record<string, unknown>): ParsedComposeDocument {
    if (typeof compose === "string") {
        if (compose.trim().length === 0) {
            return { root: null, parseError: "Compose configuration is empty" };
        }
        let parsed: unknown;
        try {
            // Enable YAML merge keys so anchors with `<<: *alias` are resolved
            // instead of being left as a literal "<<" property.
            parsed = yaml.parse(compose, { merge: true });
        } catch (error) {
            return { root: null, parseError: errorMessage(error) || "invalid YAML" };
        }
        if (!isPlainObject(parsed)) {
            return { root: null, parseError: "Compose configuration is not a mapping" };
        }
        return { root: parsed, parseError: null };
    }
    if (!isPlainObject(compose)) {
        return { root: null, parseError: "Compose configuration is not a mapping" };
    }
    return { root: compose, parseError: null };
}

interface StackMarkerResult {
    marker: GatewayStackPlacementMarker;
    issues: GatewayPlacementMarkerIssue[];
}

function parseStackMarker(root: Record<string, unknown>): StackMarkerResult {
    const extension = root[GATEWAY_PLACEMENT_EXTENSION];
    if (extension === undefined || extension === null) {
        return { marker: { value: "unmarked", raw: null }, issues: [] };
    }
    if (!isPlainObject(extension)) {
        const raw = markerRawText(extension);
        return {
            marker: { value: "invalid", raw },
            issues: [
                {
                    code: "invalid-extension",
                    scope: "stack",
                    service: null,
                    field: GATEWAY_PLACEMENT_EXTENSION,
                    value: raw,
                    message: `Top-level "${GATEWAY_PLACEMENT_EXTENSION}" must be a mapping with a "${GATEWAY_PLACEMENT_MOVABLE_KEY}" key; got ${raw || "an invalid value"}.`,
                },
            ],
        };
    }
    if (!(GATEWAY_PLACEMENT_MOVABLE_KEY in extension) || extension[GATEWAY_PLACEMENT_MOVABLE_KEY] === undefined) {
        return { marker: { value: "unmarked", raw: null }, issues: [] };
    }
    const value = extension[GATEWAY_PLACEMENT_MOVABLE_KEY];
    const raw = markerRawText(value);
    const parsed = normalizeGatewayMovableValue(value);
    if (parsed === null) {
        return {
            marker: { value: "invalid", raw },
            issues: [
                {
                    code: "invalid-marker-value",
                    scope: "stack",
                    service: null,
                    field: `${GATEWAY_PLACEMENT_EXTENSION}.${GATEWAY_PLACEMENT_MOVABLE_KEY}`,
                    value: raw,
                    message: `Invalid ${GATEWAY_PLACEMENT_EXTENSION}.${GATEWAY_PLACEMENT_MOVABLE_KEY} value "${raw}"; expected true or false.`,
                },
            ],
        };
    }
    return { marker: { value: parsed ? "movable" : "immovable", raw }, issues: [] };
}

interface LabelCandidate {
    present: boolean;
    value: unknown;
}

function findMovableLabel(labels: unknown): LabelCandidate {
    let found: LabelCandidate = { present: false, value: undefined };
    if (Array.isArray(labels)) {
        for (const entry of labels) {
            if (typeof entry !== "string") {
                continue;
            }
            const equals = entry.indexOf("=");
            const key = (equals === -1 ? entry : entry.slice(0, equals)).trim();
            if (key !== GATEWAY_MOVABLE_LABEL) {
                continue;
            }
            found = { present: true, value: equals === -1 ? "" : entry.slice(equals + 1) };
        }
        return found;
    }
    if (isPlainObject(labels)) {
        for (const [key, value] of Object.entries(labels)) {
            if (key.trim() !== GATEWAY_MOVABLE_LABEL) {
                continue;
            }
            found = { present: true, value };
        }
    }
    return found;
}

function resolveServiceMarker(
    service: string,
    label: LabelCandidate,
    stack: GatewayStackPlacementMarker,
    issues: GatewayPlacementMarkerIssue[],
): GatewayServicePlacementMarker {
    if (label.present) {
        const raw = markerRawText(label.value);
        const parsed = normalizeGatewayMovableValue(label.value);
        if (parsed === null) {
            issues.push({
                code: "invalid-marker-value",
                scope: "service",
                service,
                field: `labels.${GATEWAY_MOVABLE_LABEL}`,
                value: raw,
                message: `Service "${service}" has an invalid ${GATEWAY_MOVABLE_LABEL} label value "${raw}"; expected true or false.`,
            });
            return { service, value: "invalid", movable: false, source: "service", raw };
        }
        return { service, value: parsed ? "movable" : "immovable", movable: parsed, source: "service", raw };
    }
    if (stack.value === "movable" || stack.value === "immovable" || stack.value === "invalid") {
        return { service, value: stack.value, movable: stack.value === "movable", source: "stack", raw: stack.raw };
    }
    return { service, value: "unmarked", movable: false, source: "none", raw: null };
}

function isHostPathSource(source: string): boolean {
    return (
        source.startsWith("/") ||
        source.startsWith("./") ||
        source.startsWith("../") ||
        source.startsWith("~") ||
        source === "." ||
        source === ".." ||
        /^[A-Za-z]:[\\/]/.test(source)
    );
}

type VolumePush = (volume: Omit<GatewayPlacementVolume, "service">) => void;

function pushUnknownVolume(push: VolumePush): void {
    push({ kind: "unknown", source: null, target: null, stateful: true });
}

function parseShortVolumeEntry(entry: string, push: VolumePush): void {
    const trimmed = entry.trim();
    if (trimmed.length === 0) {
        pushUnknownVolume(push);
        return;
    }
    const parts = trimmed.split(":");
    let source: string | null;
    let target: string | null;
    if (/^[A-Za-z]:[\\/]/.test(trimmed) && parts.length >= 2) {
        source = `${parts[0]}:${parts[1]}`;
        target = parts.length >= 3 ? parts[2] : null;
    } else if (parts.length === 1) {
        source = null;
        target = parts[0];
    } else {
        source = parts[0];
        target = parts[1];
    }
    if (source === null) {
        const targetText = target ?? "";
        if (targetText.startsWith("/")) {
            push({ kind: "anonymous-volume", source: null, target: targetText, stateful: true });
        } else {
            push({ kind: "unknown", source: null, target: targetText || null, stateful: true });
        }
        return;
    }
    const trimmedSource = source.trim();
    const targetText = target && target.length > 0 ? target : null;
    if (trimmedSource.length === 0) {
        pushUnknownVolume(push);
        return;
    }
    if (trimmedSource.includes("$")) {
        push({ kind: "unknown", source: trimmedSource, target: targetText, stateful: true });
        return;
    }
    if (isHostPathSource(trimmedSource)) {
        push({ kind: "bind-mount", source: trimmedSource, target: targetText, stateful: true });
        return;
    }
    push({ kind: "named-volume", source: trimmedSource, target: targetText, stateful: true });
}

function parseLongVolumeEntry(entry: Record<string, unknown>, push: VolumePush): void {
    const typeRaw = entry.type;
    const type = typeof typeRaw === "string" ? typeRaw.trim().toLowerCase() : "";
    const sourceRaw = entry.source ?? entry.src;
    const targetRaw = entry.target ?? entry.dst ?? entry.destination;
    const source = typeof sourceRaw === "string" && sourceRaw.trim().length > 0 ? sourceRaw.trim() : null;
    const target = typeof targetRaw === "string" && targetRaw.trim().length > 0 ? targetRaw.trim() : null;
    if (type === "tmpfs") {
        push({ kind: "tmpfs", source: null, target, stateful: false });
        return;
    }
    if (type === "bind") {
        push({ kind: "bind-mount", source, target, stateful: true });
        return;
    }
    if (type === "volume") {
        push({ kind: source ? "named-volume" : "anonymous-volume", source, target, stateful: true });
        return;
    }
    if (type.length === 0) {
        if (source !== null && isHostPathSource(source)) {
            push({ kind: "bind-mount", source, target, stateful: true });
        } else {
            push({ kind: source ? "named-volume" : "anonymous-volume", source, target, stateful: true });
        }
        return;
    }
    push({ kind: "unknown", source, target, stateful: true });
}

function parseTmpfsEntries(value: unknown, push: VolumePush): void {
    if (value === undefined) {
        return;
    }
    const entries = Array.isArray(value) ? value : [value];
    for (const entry of entries) {
        if (typeof entry !== "string") {
            pushUnknownVolume(push);
            continue;
        }
        const text = entry.trim();
        if (text.length === 0) {
            pushUnknownVolume(push);
            continue;
        }
        const colon = text.indexOf(":");
        push({ kind: "tmpfs", source: null, target: colon === -1 ? text : text.slice(0, colon), stateful: false });
    }
}

function parseVolumesFromEntries(value: unknown, push: VolumePush): void {
    if (value === undefined) {
        return;
    }
    const entries = Array.isArray(value) ? value : [value];
    for (const entry of entries) {
        if (typeof entry === "string") {
            const source = entry.trim();
            push({ kind: "volumes-from", source: source.length > 0 ? source : null, target: null, stateful: true });
        } else {
            pushUnknownVolume(push);
        }
    }
}

function collectServiceVolumes(service: string, config: Record<string, unknown>): GatewayPlacementVolume[] {
    const volumes: GatewayPlacementVolume[] = [];
    const push: VolumePush = (volume) => {
        volumes.push({ service, ...volume });
    };
    const rawVolumes = config.volumes;
    if (typeof rawVolumes === "string") {
        parseShortVolumeEntry(rawVolumes, push);
    } else if (Array.isArray(rawVolumes)) {
        for (const entry of rawVolumes) {
            if (typeof entry === "string") {
                parseShortVolumeEntry(entry, push);
            } else if (isPlainObject(entry)) {
                parseLongVolumeEntry(entry, push);
            } else {
                pushUnknownVolume(push);
            }
        }
    } else if (rawVolumes !== undefined) {
        pushUnknownVolume(push);
    }
    parseTmpfsEntries(config.tmpfs, push);
    parseVolumesFromEntries(config.volumes_from, push);
    return volumes;
}

function parseDeclaredReplicas(config: Record<string, unknown>): number | null {
    const deploy = config.deploy;
    if (!isPlainObject(deploy)) {
        return null;
    }
    if (typeof deploy.mode === "string" && deploy.mode.trim().toLowerCase() === "global") {
        return null;
    }
    const raw = deploy.replicas;
    let value: number;
    if (typeof raw === "number") {
        value = raw;
    } else if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
        value = Number(raw.trim());
    } else {
        return null;
    }
    return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Raw compose cannot resolve external extends/include, and any leftover merge key
 * means YAML merging left uncertainty. Report these constructs so eligibility fails
 * closed until the resolved compose config is supplied.
 */
function collectUnresolvedConstructs(root: Record<string, unknown>): string[] {
    const unresolved: string[] = [];
    if (root.include !== undefined && root.include !== null) {
        unresolved.push("include");
    }
    if (root.extends !== undefined && root.extends !== null) {
        unresolved.push("extends");
    }
    const services = root.services;
    if (isPlainObject(services)) {
        const serviceNames = Object.keys(services).sort((a, b) => a.localeCompare(b));
        for (const service of serviceNames) {
            const config = services[service];
            if (isPlainObject(config) && config.extends !== undefined && config.extends !== null) {
                unresolved.push(`services.${service}.extends`);
            }
        }
    }
    const seen = new WeakSet<object>();
    const walk = (value: unknown, path: string) => {
        if (typeof value !== "object" || value === null || seen.has(value)) {
            return;
        }
        seen.add(value);
        if (Array.isArray(value)) {
            value.forEach((entry, index) => walk(entry, `${path}[${index}]`));
            return;
        }
        if (!isPlainObject(value)) {
            return;
        }
        for (const key of Object.keys(value)) {
            const childPath = path.length > 0 ? `${path}.${key}` : key;
            if (key === "<<") {
                unresolved.push(childPath);
            }
            walk(value[key], childPath);
        }
    };
    walk(root, "");
    return unresolved;
}

/**
 * Analyze a raw compose YAML document or a resolved compose config object
 * (`docker compose config --format json`). Never mutates the input.
 */
export function analyzeGatewayPlacementCompose(compose: string | Record<string, unknown>): GatewayPlacementComposeAnalysis {
    const { root, parseError } = parseComposeDocument(compose);
    if (!root) {
        return {
            parsed: false,
            parseError: parseError ?? "Compose configuration could not be parsed",
            unresolved: [],
            marker: emptyGatewayPlacementMarker(),
            services: [],
        };
    }
    if (root.services !== undefined && !isPlainObject(root.services)) {
        return {
            parsed: false,
            parseError: "Compose services must be a mapping",
            unresolved: [],
            marker: emptyGatewayPlacementMarker(),
            services: [],
        };
    }
    const servicesRecord = isPlainObject(root.services) ? root.services : {};
    const stackResult = parseStackMarker(root);
    const issues: GatewayPlacementMarkerIssue[] = [...stackResult.issues];
    const serviceNames = Object.keys(servicesRecord).sort((a, b) => a.localeCompare(b));
    const services: GatewayPlacementServiceAnalysis[] = [];
    const serviceMarkers: GatewayServicePlacementMarker[] = [];
    for (const service of serviceNames) {
        const config = isPlainObject(servicesRecord[service]) ? servicesRecord[service] : {};
        const marker = resolveServiceMarker(service, findMovableLabel(config.labels), stackResult.marker, issues);
        serviceMarkers.push(marker);
        services.push({
            service,
            marker,
            volumes: collectServiceVolumes(service, config),
            declaredReplicas: parseDeclaredReplicas(config),
        });
    }
    return {
        parsed: true,
        parseError: null,
        unresolved: collectUnresolvedConstructs(root),
        marker: { stack: stackResult.marker, services: serviceMarkers, issues },
        services,
    };
}

/** Parse only the movable/stateless marker from a compose file or resolved config. */
export function parseGatewayPlacementMarker(compose: string | Record<string, unknown>): GatewayPlacementMarker {
    return analyzeGatewayPlacementCompose(compose).marker;
}

/** Parse compose, then run the pure placement guard with live replica/target facts. */
export function evaluateGatewayPlacement(input: GatewayPlacementInput): GatewayPlacementEligibility {
    return evaluateGatewayPlacementAnalysis(analyzeGatewayPlacementCompose(input.compose), input.health ?? {});
}
