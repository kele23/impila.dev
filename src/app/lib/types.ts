import type { DockerStatsEntry as HostDockerStatsEntry } from "../../util-hoststats";

/** Normal ack envelope used by the backend socket handlers. */
export interface BaseRes {
    ok: boolean;
    msg?: string;
    msgi18n?: boolean;
}

export interface LoginRes extends BaseRes {
    token?: string;
    tokenRequired?: boolean;
}

export type LoginByTokenRes = BaseRes;

export type ApiTokenScope = "read" | "write" | "admin";

/** Metadata for a personal access token; the plaintext secret is only returned at creation. */
export interface ApiTokenMeta {
    id: number;
    label: string;
    prefix: string;
    scopes: ApiTokenScope[];
    expiresAt: string | null;
    lastUsedAt: string | null;
    createdAt: string;
    revokedAt: string | null;
}

export interface ApiTokenListRes extends BaseRes {
    tokens?: ApiTokenMeta[];
}

export interface ApiTokenCreateRes extends BaseRes {
    token?: string;
    meta?: ApiTokenMeta;
}

export interface ApiTokenCreateInput {
    label: string;
    scopes: ApiTokenScope[];
    expiresInDays: number | null;
}

export interface StackOperation {
    command: string;
    startedAt: number;
}

/** Stack shape returned by both `stackList` pushes and `getStack`. */
export interface StackInfo {
    name: string;
    status: number;
    tags: string[];
    isManagedByDockge: boolean;
    composeFileName: string;
    endpoint: string;
    operation: StackOperation | null;
    composeYAML?: string;
    composeENV?: string;
    primaryHostname?: string;
}

export interface StackListPush extends BaseRes {
    stackList?: Record<string, StackInfo>;
    endpoint?: string;
}

export interface GetStackRes extends BaseRes {
    stack?: StackInfo;
}

export interface StackOperationRes extends BaseRes {
    operation?: StackOperation | null;
}

export interface ServiceStatusEntry {
    status: string;
    name: string;
}

export type ServiceStatusMap = Record<string, ServiceStatusEntry[]>;

export interface ServiceStatusListRes extends BaseRes {
    serviceStatusList?: ServiceStatusMap;
}

export interface DockerStatsEntry extends HostDockerStatsEntry {
    Name?: string;
    MemPerc?: string;
    NetIO?: string;
    BlockIO?: string;
    PIDs?: string;
}

export interface DockerStatsRes extends BaseRes {
    dockerStats?: Record<string, DockerStatsEntry>;
}

export interface AgentInfo {
    url: string;
    username: string;
    endpoint: string;
    name: string;
    updatedName?: string;
}

export type AgentStatusKind = "connecting" | "online" | "offline";

export interface AgentListRes extends BaseRes {
    agentList?: Record<string, AgentInfo>;
}

export interface AgentStatusPush {
    endpoint: string;
    status: AgentStatusKind;
    msg?: string;
}

export interface InfoPush {
    version?: string;
    latestVersion?: string;
    isContainer?: boolean;
    primaryHostname?: string;
}
export interface SelectOption {
    value: string;
    label: string;
    disabled?: boolean;
}

export interface TabItem {
    key: string;
    label: string;
    count?: number;
    icon?: string;
}
