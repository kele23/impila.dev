import type { DockerStatsEntry as HostDockerStatsEntry } from "../../util-hoststats";
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import type { IngressConflict, PortConflict, PortInventoryWarning, PortRemapEntry, PortRemapMap } from "../../../common/ports";

/** Normal ack envelope used by the backend socket handlers. */
export type StepUpMethod = "passkey" | "password";

export interface BaseRes {
    ok: boolean;
    msg?: string;
    msgi18n?: boolean;
    /** Machine-readable error code, e.g. STEP_UP_REQUIRED. */
    code?: string;
    /** True when the RPC requires a fresh admin/privileged re-authentication. */
    stepUpRequired?: boolean;
    /** Re-authentication methods available to the current account. */
    stepUpMethods?: StepUpMethod[];
}

export interface MoveStackInput {
    stackName: string;
    source: string;
    target: string;
    copyData?: boolean;
    keepSource?: boolean;
    portRemap?: PortRemapEntry[];
}

export interface MoveStackRes extends BaseRes {
    stackName?: string;
    source?: string;
    target?: string;
    mode?: "v2" | "legacy";
}

export type DrainStackStatus = "planned" | "moved" | "failed";

export interface DrainStackResult {
    stackName: string;
    status: DrainStackStatus;
    reason?: string;
    mode?: "v2" | "legacy";
    conflicts?: PortConflict[];
    ingressConflicts?: IngressConflict[];
    warnings?: PortInventoryWarning[];
}

export interface DrainResult {
    target: string;
    dryRun: boolean;
    stacks: DrainStackResult[];
    moved: number;
    failed: number;
    stopped: boolean;
}

export interface DrainNodeInput {
    target: string;
    dryRun?: boolean;
    keepSource?: boolean;
    stacks?: string[];
    portRemaps?: PortRemapMap;
}

export interface DrainNodeRes extends BaseRes, Partial<DrainResult> {}

export type UserRole = "admin" | "user";

export interface SessionUser {
    id: number;
    username: string;
    role: UserRole;
    active: boolean;
    hasPassword: boolean;
    pendingInvite: boolean;
    inviteExpiresAt: string | null;
}

export interface LoginRes extends BaseRes {
    token?: string;
    tokenRequired?: boolean;
    user?: SessionUser;
}

export interface LoginByTokenRes extends BaseRes {
    user?: SessionUser;
}

export interface CurrentUserRes extends BaseRes {
    user?: SessionUser;
}

export interface AuthSessionInfo {
    id: string;
    userId: number;
    username: string;
    role: UserRole;
    createdAt: string;
    lastSeenAt: string;
    expiresAt: string;
    revokedAt: string | null;
    revokedReason: string | null;
    active: boolean;
    current: boolean;
}

export interface ListSessionsOptions {
    all?: boolean;
    userId?: number;
    includeRevoked?: boolean;
}

export interface SessionListRes extends BaseRes {
    sessions?: AuthSessionInfo[];
}

export interface RevokeSessionRes extends BaseRes {
    revoked?: boolean;
}

export interface UserListRes extends BaseRes {
    users?: SessionUser[];
}

export interface InviteSecret {
    token: string;
    expiresAt: string;
}

export interface CreateUserInput {
    username: string;
    role: UserRole;
    expiresInHours?: number;
}

export interface CreateUserRes extends BaseRes {
    user?: SessionUser;
    invite?: InviteSecret;
}

export interface SetUserRoleRes extends BaseRes {
    user?: SessionUser;
}

export interface SetUserActiveRes extends BaseRes {
    user?: SessionUser;
}

export interface ResetUserCredentialsRes extends BaseRes {
    user?: SessionUser;
    invite?: InviteSecret;
}

export interface InviteInfoRes extends BaseRes {
    username?: string;
    expiresAt?: string;
}

export interface RedeemInviteRes extends BaseRes {
    username?: string;
}

export interface PasskeyInfo {
    id: number;
    label: string;
    createdAt: string;
    lastUsedAt: string | null;
}

export interface PasskeyStatusRes extends BaseRes {
    passkeys?: PasskeyInfo[];
    passwordLoginEnabled?: boolean;
    hasPassword?: boolean;
    recoveryCodesRemaining?: number;
    recoveryBypass?: boolean;
}

export interface PasskeyRegistrationStartRes extends BaseRes {
    flowId?: string;
    options?: PublicKeyCredentialCreationOptionsJSON;
}

export interface PasskeyRegistrationFinishRes extends BaseRes {
    credential?: PasskeyInfo;
    recoveryCodes?: string[] | null;
    firstPasskey?: boolean;
    token?: string;
    user?: SessionUser;
}

export interface PasskeyStepUpStartRes extends BaseRes {
    flowId?: string;
    options?: PublicKeyCredentialRequestOptionsJSON;
}

export interface PasskeyStepUpFinishRes extends BaseRes {
    stepUpToken?: string;
    expiresAt?: string;
    method?: StepUpMethod;
}

export interface PasskeyRemoveRes extends BaseRes {
    token?: string;
    remaining?: number;
    user?: SessionUser;
}

export interface PasskeyAuthenticationStartRes extends BaseRes {
    flowId?: string;
    options?: PublicKeyCredentialRequestOptionsJSON;
}

export interface PasskeyAuthenticationFinishRes extends BaseRes {
    token?: string;
    user?: SessionUser;
}

export interface RecoveryLoginRes extends BaseRes {
    token?: string;
    user?: SessionUser;
}

export interface PasskeyRegistrationInput {
    currentPassword?: string;
    stepUpToken?: string;
    label?: string;
}

export interface PasskeyRemoveInput {
    id: number;
    currentPassword?: string;
    stepUpToken?: string;
}

export interface AccessTag {
    id: number;
    name: string;
    canView: boolean;
    canManage: boolean;
    canCreate: boolean;
}

export interface InstanceOption {
    endpoint: string;
    name: string;
    isLocal: boolean;
}

export interface MyAccessRes extends BaseRes {
    role?: UserRole;
    tags?: AccessTag[];
    instances?: InstanceOption[];
}

export interface AccessGrant {
    tagId: number;
    canView: boolean;
    canManage: boolean;
    canCreate: boolean;
}

export interface UserAccessRes extends BaseRes {
    userId?: number;
    instances?: string[];
    grants?: AccessGrant[];
}

export interface CreateTagRes extends BaseRes {
    tag?: {
        id: number;
        name: string;
    };
}

export interface SetStackTagsRes extends BaseRes {
    tags?: string[];
}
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
    managedKind?: string | null;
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

export type PeerStatus = "connecting" | "online" | "offline";

export interface PeerInfo {
    nodeId: string;
    name: string;
    url: string | null;
    addresses: string[];
    status: PeerStatus;
    version: string | null;
    scopes: ApiTokenScope[];
    capabilities: string[];
    fingerprint: string;
    pairingSas: string | null;
    lastSeenAt: string | null;
    createdAt: string;
}

export interface LocalNodeInfo {
    nodeId: string;
    name: string;
    url: string | null;
    fingerprint: string;
}

export interface PeerListPush extends BaseRes {
    local?: LocalNodeInfo;
    peers?: PeerInfo[];
}

export type PeerListRes = PeerListPush;

export interface DiscoveredNodeInfo {
    nodeId: string;
    name: string;
    version: string | null;
    url: string;
    addresses: string[];
    fingerprint: string;
    lastSeenAt: string;
}

export interface DiscoveredNodesRes extends BaseRes {
    discovered?: DiscoveredNodeInfo[];
}

export interface PeerInvite {
    id: number;
    url: string;
    secret: string;
    code: string;
    expiresAt: string;
}

export type PairCredentialKind = "secret" | "code";

export interface CreatePeerInviteRes extends BaseRes {
    invite?: PeerInvite;
}

export interface ConsumePeerInviteRes extends BaseRes {
    peer?: PeerInfo;
    sas?: string;
    inviter?: LocalNodeInfo;
}

export interface UpdatePeerRes extends BaseRes {
    peer?: PeerInfo;
}

export interface UpdateLocalNodeRes extends BaseRes {
    local?: LocalNodeInfo;
}

export interface PingPeerRes extends BaseRes {
    latencyMs?: number;
}

export interface InfoPush {
    version?: string;
    latestVersion?: string;
    isContainer?: boolean;
    primaryHostname?: string;
    dockerMode?: "rootless" | "rootful" | "unavailable" | "unknown";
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
