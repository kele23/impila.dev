import type { Database, DbParams } from "./database";

export type UserRole = "admin" | "user";

export const USER_ROLES: readonly UserRole[] = ["admin", "user"];

export function isUserRole(value: unknown): value is UserRole {
    return value === "admin" || value === "user";
}

export interface UserRow {
    id: number;
    username: string;
    password: string | null;
    active: number;
    timezone: string | null;
    twofa_secret: string | null;
    twofa_status: number;
    twofa_last_token: string | null;
    role: UserRole;
    auth_version: number;
    password_login_enabled: number;
}

export interface UserInviteRow {
    id: number;
    user_id: number;
    token_hash: string;
    created_by: number | null;
    created_at: string;
    expires_at: string;
    used_at: string | null;
}

export interface WebAuthnCredentialRow {
    id: number;
    user_id: number;
    credential_id: string;
    public_key: string;
    counter: number;
    transports: string | null;
    aaguid: string | null;
    label: string;
    created_at: string;
    last_used_at: string | null;
}

export interface RecoveryCodeRow {
    id: number;
    user_id: number;
    code_hash: string;
    created_at: string;
    used_at: string | null;
}

export interface TagRow {
    id: number;
    name: string;
    created_by: number | null;
    created_at: string;
}

export interface UserTagGrantRow {
    user_id: number;
    tag_id: number;
    can_view: number;
    can_manage: number;
    can_create: number;
}

export interface UserInstanceRow {
    user_id: number;
    endpoint: string;
}

export interface StackTagRow {
    endpoint: string;
    stack_name: string;
    tag_id: number;
    assigned_by: number | null;
    assigned_at: string;
}

export interface StackTagNameRow {
    endpoint: string;
    stack_name: string;
    tag_id: number;
    tag_name: string;
}

export interface SettingRow {
    id: number;
    key: string;
    value: string | null;
    type: string | null;
}

export interface ConsoleAuditRow {
    id: number;
    user_id: number;
    agent_endpoint: string;
    event: string;
    command: string | null;
    stack: string | null;
    service: string | null;
    created: string;
}

export interface ApiTokenRow {
    id: number;
    user_id: number;
    label: string;
    prefix: string;
    token_hash: string;
    scopes: string;
    expires_at: string | null;
    revoked_at: string | null;
    last_used_at: string | null;
    created_at: string;
    kind: string;
    oauth_client_id: string | null;
    oauth_family_id: string | null;
    resource: string | null;
    auth_version: number | null;
}

export interface McpAuditRow {
    id: number;
    token_id: number | null;
    user_id: number | null;
    tool: string;
    required_scope: string;
    ok: number;
    error_code: string | null;
    duration_ms: number;
    details: string | null;
    created_at: string;
}

export interface NodeIdentityRow {
    id: number;
    node_id: string;
    name: string;
    url: string | null;
    ed_private_key: string;
    ed_public_key: string;
    x_private_key: string;
    x_public_key: string;
    gateway_ed_private_key: string | null;
    gateway_ed_public_key: string | null;
    gateway_x_private_key: string | null;
    gateway_x_public_key: string | null;
    gateway_credential_not_before: string | null;
    gateway_credential_expires_at: string | null;
    gateway_internal_token: string | null;
    created_at: string;
    updated_at: string;
}

export interface PeerRow {
    id: number;
    node_id: string;
    name: string;
    url: string | null;
    addresses: string;
    ed_public_key: string;
    x_public_key: string;
    scopes: string;
    remote_version: string | null;
    remote_name: string | null;
    pairing_sas: string | null;
    last_seen_at: string | null;
    capabilities: string;
    gateway_data: string | null;
    created_at: string;
    updated_at: string;
}

export interface PeerInviteRow {
    id: number;
    secret_hash: string;
    code_hash: string;
    scopes: string;
    created_at: string;
    expires_at: string;
    used_at: string | null;
    used_by_node_id: string | null;
}

/** Last-known sanitized host-port inventory snapshot of one node. */
export interface PortInventoryCacheRow {
    node_id: string;
    name: string;
    captured_at: string;
    entries: string;
    warnings: string;
    ingress: string;
}

export class UserRepository {
    constructor(private db: Database) {}

    findFirst(): UserRow | undefined {
        return this.db.get<UserRow>("SELECT * FROM `user` LIMIT 1");
    }

    findById(id: number): UserRow | undefined {
        return this.db.get<UserRow>("SELECT * FROM `user` WHERE id = ?", [id]);
    }

    findByIdActive(id: number): UserRow | undefined {
        return this.db.get<UserRow>("SELECT * FROM `user` WHERE id = ? AND active = 1", [id]);
    }

    findByUsernameActive(username: string): UserRow | undefined {
        return this.db.get<UserRow>("SELECT * FROM `user` WHERE username = ? AND active = 1", [username]);
    }

    findByUsername(username: string): UserRow | undefined {
        return this.db.get<UserRow>("SELECT * FROM `user` WHERE username = ? COLLATE NOCASE", [username]);
    }

    list(): UserRow[] {
        return this.db.all<UserRow>("SELECT * FROM `user` ORDER BY id");
    }

    count(): number {
        const row = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM `user`");
        return Number(row?.count ?? 0);
    }

    countActiveAdmins(): number {
        const row = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM `user` WHERE role = 'admin' AND active = 1");
        return Number(row?.count ?? 0);
    }

    create(username: string, passwordHash: string | null, role: UserRole = "admin"): UserRow {
        const result = this.db.run("INSERT INTO `user` (username, password, active, role) VALUES (?, ?, 1, ?)", [
            username,
            passwordHash,
            role,
        ]);
        return this.findById(result.lastInsertRowid) as UserRow;
    }

    updatePassword(id: number, passwordHash: string | null) {
        this.db.run("UPDATE `user` SET password = ? WHERE id = ?", [passwordHash, id]);
    }

    updateRole(id: number, role: UserRole) {
        this.db.run("UPDATE `user` SET role = ? WHERE id = ?", [role, id]);
    }

    setActive(id: number, active: boolean) {
        this.db.run("UPDATE `user` SET active = ? WHERE id = ?", [active ? 1 : 0, id]);
    }

    setPasswordLoginEnabled(id: number, enabled: boolean) {
        this.db.run("UPDATE `user` SET password_login_enabled = ? WHERE id = ?", [enabled ? 1 : 0, id]);
    }

    bumpAuthVersion(id: number): number {
        this.db.run("UPDATE `user` SET auth_version = auth_version + 1 WHERE id = ?", [id]);
        return this.findById(id)?.auth_version ?? 0;
    }

    bumpAllAuthVersions(): number {
        const result = this.db.run("UPDATE `user` SET auth_version = auth_version + 1");
        return result.changes;
    }
}

export interface AuthSessionRow {
    id: string;
    user_id: number;
    auth_version: number;
    created_at: string;
    last_seen_at: string;
    expires_at: string;
    revoked_at: string | null;
    revoked_reason: string | null;
}

export class AuthSessionRepository {
    constructor(private db: Database) {}

    insert(row: {
        id: string;
        userId: number;
        authVersion: number;
        createdAt: string;
        lastSeenAt: string;
        expiresAt: string;
    }): AuthSessionRow {
        this.db.run(
            "INSERT INTO auth_session (id, user_id, auth_version, created_at, last_seen_at, expires_at, revoked_at, revoked_reason) " +
                "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)",
            [row.id, row.userId, row.authVersion, row.createdAt, row.lastSeenAt, row.expiresAt],
        );
        return this.findById(row.id) as AuthSessionRow;
    }

    findById(id: string): AuthSessionRow | undefined {
        return this.db.get<AuthSessionRow>("SELECT * FROM auth_session WHERE id = ?", [id]);
    }

    touch(id: string, lastSeenAt: string): void {
        this.db.run("UPDATE auth_session SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL", [lastSeenAt, id]);
    }

    revoke(id: string, revokedAt: string, reason: string | null): boolean {
        const result = this.db.run("UPDATE auth_session SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL", [
            revokedAt,
            reason,
            id,
        ]);
        return result.changes > 0;
    }

    revokeAllForUser(userId: number, revokedAt: string, reason: string | null): number {
        const result = this.db.run("UPDATE auth_session SET revoked_at = ?, revoked_reason = ? WHERE user_id = ? AND revoked_at IS NULL", [
            revokedAt,
            reason,
            userId,
        ]);
        return result.changes;
    }

    revokeAll(revokedAt: string, reason: string | null): number {
        const result = this.db.run("UPDATE auth_session SET revoked_at = ?, revoked_reason = ? WHERE revoked_at IS NULL", [
            revokedAt,
            reason,
        ]);
        return result.changes;
    }

    list(options: { userId?: number; includeRevoked?: boolean } = {}): AuthSessionRow[] {
        const clauses: string[] = [];
        const params: DbParams = [];
        if (options.userId !== undefined) {
            clauses.push("user_id = ?");
            params.push(options.userId);
        }
        if (!options.includeRevoked) {
            clauses.push("revoked_at IS NULL");
        }
        const where = clauses.length > 0 ? " WHERE " + clauses.join(" AND ") : "";
        return this.db.all<AuthSessionRow>("SELECT * FROM auth_session" + where + " ORDER BY created_at DESC, rowid DESC", params);
    }

    /** Delete expired rows and old revoked records; returns rows removed. */
    prune(nowIso: string, revokedRetentionCutoffIso: string): number {
        const expired = this.db.run("DELETE FROM auth_session WHERE expires_at <= ?", [nowIso]);
        const revoked = this.db.run("DELETE FROM auth_session WHERE revoked_at IS NOT NULL AND revoked_at <= ?", [
            revokedRetentionCutoffIso,
        ]);
        return expired.changes + revoked.changes;
    }

    /** Keep at most `keep` sessions per user, removing the oldest rows first. */
    trimUser(userId: number, keep: number): number {
        const row = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM auth_session WHERE user_id = ?", [userId]);
        const excess = Number(row?.count ?? 0) - keep;
        if (excess <= 0) {
            return 0;
        }
        const result = this.db.run(
            "DELETE FROM auth_session WHERE id IN (" +
                "SELECT id FROM auth_session WHERE user_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?" +
                ")",
            [userId, excess],
        );
        return result.changes;
    }
}

export class UserInviteRepository {
    constructor(private db: Database) {}

    insert(row: { userId: number; tokenHash: string; createdBy: number; createdAt: string; expiresAt: string }): UserInviteRow {
        const result = this.db.run(
            "INSERT INTO user_invite (user_id, token_hash, created_by, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, NULL)",
            [row.userId, row.tokenHash, row.createdBy, row.createdAt, row.expiresAt],
        );
        return this.findById(result.lastInsertRowid) as UserInviteRow;
    }

    findById(id: number): UserInviteRow | undefined {
        return this.db.get<UserInviteRow>("SELECT * FROM user_invite WHERE id = ?", [id]);
    }

    findActiveByHash(tokenHash: string, nowIso: string): UserInviteRow | undefined {
        return this.db.get<UserInviteRow>("SELECT * FROM user_invite WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?", [
            tokenHash,
            nowIso,
        ]);
    }

    findActiveByUser(userId: number, nowIso: string): UserInviteRow | undefined {
        return this.db.get<UserInviteRow>(
            "SELECT * FROM user_invite WHERE user_id = ? AND used_at IS NULL AND expires_at > ? ORDER BY id DESC LIMIT 1",
            [userId, nowIso],
        );
    }

    deleteUnusedByUser(userId: number) {
        this.db.run("DELETE FROM user_invite WHERE user_id = ? AND used_at IS NULL", [userId]);
    }

    markUsed(id: number, usedAt: string): boolean {
        const result = this.db.run("UPDATE user_invite SET used_at = ? WHERE id = ? AND used_at IS NULL", [usedAt, id]);
        return result.changes > 0;
    }
}

export class WebAuthnCredentialRepository {
    constructor(private db: Database) {}

    findById(id: number): WebAuthnCredentialRow | undefined {
        return this.db.get<WebAuthnCredentialRow>("SELECT * FROM webauthn_credential WHERE id = ?", [id]);
    }

    findByUser(userId: number): WebAuthnCredentialRow[] {
        return this.db.all<WebAuthnCredentialRow>("SELECT * FROM webauthn_credential WHERE user_id = ? ORDER BY id", [userId]);
    }

    findByCredentialId(credentialId: string): WebAuthnCredentialRow | undefined {
        return this.db.get<WebAuthnCredentialRow>("SELECT * FROM webauthn_credential WHERE credential_id = ?", [credentialId]);
    }

    countByUser(userId: number): number {
        const row = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM webauthn_credential WHERE user_id = ?", [userId]);
        return Number(row?.count ?? 0);
    }

    insert(row: {
        userId: number;
        credentialId: string;
        publicKey: string;
        counter: number;
        transports: string | null;
        aaguid: string | null;
        label: string;
        createdAt: string;
    }): WebAuthnCredentialRow {
        const result = this.db.run(
            "INSERT INTO webauthn_credential (user_id, credential_id, public_key, counter, transports, aaguid, label, created_at, last_used_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)",
            [row.userId, row.credentialId, row.publicKey, row.counter, row.transports, row.aaguid, row.label, row.createdAt],
        );
        return this.findById(result.lastInsertRowid) as WebAuthnCredentialRow;
    }

    updateUsage(id: number, counter: number, lastUsedAt: string) {
        this.db.run("UPDATE webauthn_credential SET counter = ?, last_used_at = ? WHERE id = ?", [counter, lastUsedAt, id]);
    }

    deleteByIdForUser(id: number, userId: number): boolean {
        const result = this.db.run("DELETE FROM webauthn_credential WHERE id = ? AND user_id = ?", [id, userId]);
        return result.changes > 0;
    }

    deleteByUser(userId: number) {
        this.db.run("DELETE FROM webauthn_credential WHERE user_id = ?", [userId]);
    }
}

export class RecoveryCodeRepository {
    constructor(private db: Database) {}

    insertMany(userId: number, codeHashes: string[], createdAt: string) {
        for (const codeHash of codeHashes) {
            this.db.run("INSERT INTO recovery_code (user_id, code_hash, created_at, used_at) VALUES (?, ?, ?, NULL)", [
                userId,
                codeHash,
                createdAt,
            ]);
        }
    }

    listUnusedByUser(userId: number): RecoveryCodeRow[] {
        return this.db.all<RecoveryCodeRow>("SELECT * FROM recovery_code WHERE user_id = ? AND used_at IS NULL ORDER BY id", [userId]);
    }

    countUnused(userId: number): number {
        const row = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM recovery_code WHERE user_id = ? AND used_at IS NULL", [
            userId,
        ]);
        return Number(row?.count ?? 0);
    }

    markUsed(id: number, usedAt: string): boolean {
        const result = this.db.run("UPDATE recovery_code SET used_at = ? WHERE id = ? AND used_at IS NULL", [usedAt, id]);
        return result.changes > 0;
    }

    deleteByUser(userId: number) {
        this.db.run("DELETE FROM recovery_code WHERE user_id = ?", [userId]);
    }
}

export class TagRepository {
    constructor(private db: Database) {}

    list(): TagRow[] {
        return this.db.all<TagRow>("SELECT * FROM tag ORDER BY name COLLATE NOCASE");
    }

    findById(id: number): TagRow | undefined {
        return this.db.get<TagRow>("SELECT * FROM tag WHERE id = ?", [id]);
    }

    findByName(name: string): TagRow | undefined {
        return this.db.get<TagRow>("SELECT * FROM tag WHERE name = ?", [name]);
    }

    insert(name: string, createdBy: number | null, createdAt: string): TagRow {
        const result = this.db.run("INSERT INTO tag (name, created_by, created_at) VALUES (?, ?, ?)", [name, createdBy, createdAt]);
        return this.findById(result.lastInsertRowid) as TagRow;
    }

    deleteById(id: number): boolean {
        const result = this.db.run("DELETE FROM tag WHERE id = ?", [id]);
        return result.changes > 0;
    }
}

export class UserTagGrantRepository {
    constructor(private db: Database) {}

    listByUser(userId: number): UserTagGrantRow[] {
        return this.db.all<UserTagGrantRow>("SELECT * FROM user_tag_grant WHERE user_id = ? ORDER BY tag_id", [userId]);
    }

    find(userId: number, tagId: number): UserTagGrantRow | undefined {
        return this.db.get<UserTagGrantRow>("SELECT * FROM user_tag_grant WHERE user_id = ? AND tag_id = ?", [userId, tagId]);
    }

    replaceForUser(userId: number, grants: Array<{ tagId: number; canView: boolean; canManage: boolean; canCreate: boolean }>) {
        this.db.run("DELETE FROM user_tag_grant WHERE user_id = ?", [userId]);
        for (const grant of grants) {
            this.db.run("INSERT INTO user_tag_grant (user_id, tag_id, can_view, can_manage, can_create) VALUES (?, ?, ?, ?, ?)", [
                userId,
                grant.tagId,
                grant.canView ? 1 : 0,
                grant.canManage ? 1 : 0,
                grant.canCreate ? 1 : 0,
            ]);
        }
    }
}

export class UserInstanceRepository {
    constructor(private db: Database) {}

    listByUser(userId: number): UserInstanceRow[] {
        return this.db.all<UserInstanceRow>("SELECT * FROM user_instance WHERE user_id = ? ORDER BY endpoint", [userId]);
    }

    hasAccess(userId: number, endpoint: string): boolean {
        return (
            this.db.get<{ ok: number }>("SELECT 1 AS ok FROM user_instance WHERE user_id = ? AND endpoint = ?", [userId, endpoint]) !==
            undefined
        );
    }

    replaceForUser(userId: number, endpoints: string[]) {
        this.db.run("DELETE FROM user_instance WHERE user_id = ?", [userId]);
        for (const endpoint of endpoints) {
            this.db.run("INSERT INTO user_instance (user_id, endpoint) VALUES (?, ?)", [userId, endpoint]);
        }
    }

    deleteByEndpoint(endpoint: string) {
        this.db.run("DELETE FROM user_instance WHERE endpoint = ?", [endpoint]);
    }
}

export class StackTagRepository {
    constructor(private db: Database) {}

    listByStack(endpoint: string, stackName: string): StackTagRow[] {
        return this.db.all<StackTagRow>("SELECT * FROM stack_tag WHERE endpoint = ? AND stack_name = ? ORDER BY tag_id", [
            endpoint,
            stackName,
        ]);
    }

    tagNamesForStack(endpoint: string, stackName: string): string[] {
        return this.db
            .all<{ name: string }>(
                "SELECT t.name AS name FROM stack_tag st JOIN tag t ON t.id = st.tag_id " +
                    "WHERE st.endpoint = ? AND st.stack_name = ? ORDER BY t.name COLLATE NOCASE",
                [endpoint, stackName],
            )
            .map((row) => row.name);
    }

    listByEndpoint(endpoint: string): StackTagNameRow[] {
        return this.db.all<StackTagNameRow>(
            "SELECT st.endpoint, st.stack_name, st.tag_id, t.name AS tag_name FROM stack_tag st " +
                "JOIN tag t ON t.id = st.tag_id WHERE st.endpoint = ? ORDER BY st.stack_name, t.name COLLATE NOCASE",
            [endpoint],
        );
    }

    distinctStackNames(endpoint: string): string[] {
        return this.db
            .all<{ stack_name: string }>("SELECT DISTINCT stack_name FROM stack_tag WHERE endpoint = ?", [endpoint])
            .map((row) => row.stack_name);
    }

    replaceForStack(endpoint: string, stackName: string, tagIds: number[], assignedBy: number | null, assignedAt: string) {
        this.db.run("DELETE FROM stack_tag WHERE endpoint = ? AND stack_name = ?", [endpoint, stackName]);
        for (const tagId of tagIds) {
            this.db.run("INSERT INTO stack_tag (endpoint, stack_name, tag_id, assigned_by, assigned_at) VALUES (?, ?, ?, ?, ?)", [
                endpoint,
                stackName,
                tagId,
                assignedBy,
                assignedAt,
            ]);
        }
    }

    deleteForStack(endpoint: string, stackName: string) {
        this.db.run("DELETE FROM stack_tag WHERE endpoint = ? AND stack_name = ?", [endpoint, stackName]);
    }

    deleteByEndpoint(endpoint: string) {
        this.db.run("DELETE FROM stack_tag WHERE endpoint = ?", [endpoint]);
    }

    canAccessStack(userId: number, endpoint: string, stackName: string, permission: "can_view" | "can_manage" | "can_create"): boolean {
        const row = this.db.get<{ ok: number }>(
            "SELECT 1 AS ok FROM stack_tag st " +
                "JOIN user_tag_grant g ON g.tag_id = st.tag_id " +
                "WHERE st.endpoint = ? AND st.stack_name = ? AND g.user_id = ? AND g." +
                permission +
                " = 1 LIMIT 1",
            [endpoint, stackName, userId],
        );
        return row !== undefined;
    }
}

export class NodeIdentityRepository {
    constructor(private db: Database) {}

    get(): NodeIdentityRow | undefined {
        return this.db.get<NodeIdentityRow>("SELECT * FROM node_identity WHERE id = 1");
    }

    insert(row: {
        nodeId: string;
        name: string;
        url: string | null;
        edPrivateKey: string;
        edPublicKey: string;
        xPrivateKey: string;
        xPublicKey: string;
        createdAt: string;
        updatedAt: string;
    }): NodeIdentityRow {
        this.db.run(
            "INSERT INTO node_identity (id, node_id, name, url, ed_private_key, ed_public_key, x_private_key, x_public_key, created_at, updated_at) " +
                "VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                row.nodeId,
                row.name,
                row.url,
                row.edPrivateKey,
                row.edPublicKey,
                row.xPrivateKey,
                row.xPublicKey,
                row.createdAt,
                row.updatedAt,
            ],
        );
        return this.get() as NodeIdentityRow;
    }

    update(id: number, patch: { name?: string; url?: string | null; updatedAt: string }): void {
        const sets = ["updated_at = ?"];
        const params: DbParams = [patch.updatedAt];
        if (patch.name !== undefined) {
            sets.push("name = ?");
            params.push(patch.name);
        }
        if (patch.url !== undefined) {
            sets.push("url = ?");
            params.push(patch.url);
        }
        params.push(id);
        this.db.run("UPDATE node_identity SET " + sets.join(", ") + " WHERE id = ?", params);
    }

    /** Persist gateway data plane keys and the validity window of their credential. */
    updateGatewayIdentity(
        id: number,
        patch: {
            gatewayEdPrivateKey?: string;
            gatewayEdPublicKey?: string;
            gatewayXPrivateKey?: string;
            gatewayXPublicKey?: string;
            gatewayCredentialNotBefore?: string;
            gatewayCredentialExpiresAt?: string;
            updatedAt: string;
        },
    ): void {
        const sets = ["updated_at = ?"];
        const params: DbParams = [patch.updatedAt];
        const columns: Array<[keyof typeof patch, string]> = [
            ["gatewayEdPrivateKey", "gateway_ed_private_key"],
            ["gatewayEdPublicKey", "gateway_ed_public_key"],
            ["gatewayXPrivateKey", "gateway_x_private_key"],
            ["gatewayXPublicKey", "gateway_x_public_key"],
            ["gatewayCredentialNotBefore", "gateway_credential_not_before"],
            ["gatewayCredentialExpiresAt", "gateway_credential_expires_at"],
        ];
        for (const [key, column] of columns) {
            if (patch[key] !== undefined) {
                sets.push(column + " = ?");
                params.push(patch[key]);
            }
        }
        params.push(id);
        this.db.run("UPDATE node_identity SET " + sets.join(", ") + " WHERE id = ?", params);
    }

    /** Persist the lazy internal gateway bearer token. Never returned to browsers. */
    updateGatewayInternalToken(id: number, token: string, updatedAt: string): void {
        this.db.run("UPDATE node_identity SET gateway_internal_token = ?, updated_at = ? WHERE id = ?", [token, updatedAt, id]);
    }
}

export class PeerRepository {
    constructor(private db: Database) {}

    list(): PeerRow[] {
        return this.db.all<PeerRow>("SELECT * FROM peer ORDER BY id ASC");
    }

    findByNodeId(nodeId: string): PeerRow | undefined {
        return this.db.get<PeerRow>("SELECT * FROM peer WHERE node_id = ?", [nodeId]);
    }

    insert(row: {
        nodeId: string;
        name: string;
        url: string | null;
        addresses?: string;
        edPublicKey: string;
        xPublicKey: string;
        scopes: string;
        remoteVersion?: string | null;
        remoteName?: string | null;
        pairingSas?: string | null;
        lastSeenAt?: string | null;
        capabilities?: string;
        gatewayData?: string | null;
        createdAt: string;
        updatedAt: string;
    }): PeerRow {
        this.db.run(
            "INSERT INTO peer (node_id, name, url, addresses, ed_public_key, x_public_key, scopes, remote_version, remote_name, pairing_sas, last_seen_at, capabilities, gateway_data, created_at, updated_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                row.nodeId,
                row.name,
                row.url,
                row.addresses ?? "[]",
                row.edPublicKey,
                row.xPublicKey,
                row.scopes,
                row.remoteVersion ?? null,
                row.remoteName ?? null,
                row.pairingSas ?? null,
                row.lastSeenAt ?? null,
                row.capabilities ?? "[]",
                row.gatewayData ?? null,
                row.createdAt,
                row.updatedAt,
            ],
        );
        return this.findByNodeId(row.nodeId) as PeerRow;
    }

    update(
        nodeId: string,
        patch: {
            name?: string;
            url?: string | null;
            addresses?: string;
            edPublicKey?: string;
            xPublicKey?: string;
            scopes?: string;
            remoteVersion?: string | null;
            remoteName?: string | null;
            pairingSas?: string | null;
            lastSeenAt?: string | null;
            capabilities?: string;
            gatewayData?: string | null;
            updatedAt: string;
        },
    ): void {
        const sets = ["updated_at = ?"];
        const params: DbParams = [patch.updatedAt];
        if (patch.name !== undefined) {
            sets.push("name = ?");
            params.push(patch.name);
        }
        if (patch.url !== undefined) {
            sets.push("url = ?");
            params.push(patch.url);
        }
        if (patch.addresses !== undefined) {
            sets.push("addresses = ?");
            params.push(patch.addresses);
        }
        if (patch.edPublicKey !== undefined) {
            sets.push("ed_public_key = ?");
            params.push(patch.edPublicKey);
        }
        if (patch.xPublicKey !== undefined) {
            sets.push("x_public_key = ?");
            params.push(patch.xPublicKey);
        }
        if (patch.scopes !== undefined) {
            sets.push("scopes = ?");
            params.push(patch.scopes);
        }
        if (patch.remoteVersion !== undefined) {
            sets.push("remote_version = ?");
            params.push(patch.remoteVersion);
        }
        if (patch.remoteName !== undefined) {
            sets.push("remote_name = ?");
            params.push(patch.remoteName);
        }
        if (patch.pairingSas !== undefined) {
            sets.push("pairing_sas = ?");
            params.push(patch.pairingSas);
        }
        if (patch.lastSeenAt !== undefined) {
            sets.push("last_seen_at = ?");
            params.push(patch.lastSeenAt);
        }
        if (patch.capabilities !== undefined) {
            sets.push("capabilities = ?");
            params.push(patch.capabilities);
        }
        if (patch.gatewayData !== undefined) {
            sets.push("gateway_data = ?");
            params.push(patch.gatewayData);
        }
        params.push(nodeId);
        this.db.run("UPDATE peer SET " + sets.join(", ") + " WHERE node_id = ?", params);
    }

    deleteByNodeId(nodeId: string): void {
        this.db.run("DELETE FROM peer WHERE node_id = ?", [nodeId]);
    }
}

export class PeerInviteRepository {
    constructor(private db: Database) {}

    insert(row: { secretHash: string; codeHash: string; scopes: string; createdAt: string; expiresAt: string }): PeerInviteRow {
        const result = this.db.run(
            "INSERT INTO peer_invite (secret_hash, code_hash, scopes, created_at, expires_at, used_at, used_by_node_id) " +
                "VALUES (?, ?, ?, ?, ?, NULL, NULL)",
            [row.secretHash, row.codeHash, row.scopes, row.createdAt, row.expiresAt],
        );
        return this.db.get<PeerInviteRow>("SELECT * FROM peer_invite WHERE id = ?", [result.lastInsertRowid]) as PeerInviteRow;
    }

    findBySecretHash(hash: string): PeerInviteRow | undefined {
        return this.db.get<PeerInviteRow>("SELECT * FROM peer_invite WHERE secret_hash = ?", [hash]);
    }

    findByCodeHash(hash: string): PeerInviteRow | undefined {
        return this.db.get<PeerInviteRow>("SELECT * FROM peer_invite WHERE code_hash = ?", [hash]);
    }

    markUsed(id: number, usedAt: string, usedByNodeId: string): boolean {
        const result = this.db.run("UPDATE peer_invite SET used_at = ?, used_by_node_id = ? WHERE id = ? AND used_at IS NULL", [
            usedAt,
            usedByNodeId,
            id,
        ]);
        return result.changes > 0;
    }

    deleteExpired(nowIso: string): number {
        const result = this.db.run("DELETE FROM peer_invite WHERE expires_at <= ?", [nowIso]);
        return result.changes;
    }
}

export class SettingRepository {
    constructor(private db: Database) {}

    findByKey(key: string): SettingRow | undefined {
        return this.db.get<SettingRow>("SELECT * FROM setting WHERE `key` = ?", [key]);
    }

    getValue(key: string): string | null {
        const row = this.findByKey(key);
        return row ? row.value : null;
    }

    insert(key: string, value: string, type: string | null) {
        this.db.run("INSERT INTO setting (`key`, value, type) VALUES (?, ?, ?)", [key, value, type] as DbParams);
    }

    updateById(id: number, value: string, type: string | null) {
        this.db.run("UPDATE setting SET value = ?, type = ? WHERE id = ?", [value, type, id]);
    }

    updateValueByKey(key: string, value: string) {
        this.db.run("UPDATE setting SET value = ? WHERE `key` = ?", [value, key]);
    }

    listByType(type: string): SettingRow[] {
        return this.db.all<SettingRow>("SELECT `key`, `value` FROM setting WHERE type = ?", [type]);
    }
}

export class ConsoleAuditRepository {
    constructor(private db: Database) {}

    insert(row: {
        userId: number;
        endpoint: string;
        event: string;
        command: string | null;
        stack: string | null;
        service: string | null;
        created: string;
    }) {
        this.db.run(
            "INSERT INTO console_audit (user_id, agent_endpoint, event, command, stack, service, created) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
            [row.userId, row.endpoint, row.event, row.command, row.stack, row.service, row.created],
        );
    }

    list(limit: number, offset: number): Array<ConsoleAuditRow & { username: string | null }> {
        return this.db.all<ConsoleAuditRow & { username: string | null }>(
            "SELECT console_audit.*, `user`.username FROM console_audit " +
                "LEFT JOIN `user` ON `user`.id = console_audit.user_id " +
                "ORDER BY console_audit.id DESC LIMIT ? OFFSET ?",
            [limit, offset],
        );
    }

    count(): number {
        const row = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM console_audit");
        return Number(row?.count ?? 0);
    }
}

export class ApiTokenRepository {
    constructor(private db: Database) {}

    insert(row: {
        userId: number;
        label: string;
        prefix: string;
        tokenHash: string;
        scopes: string;
        expiresAt: string | null;
        createdAt: string;
    }): ApiTokenRow {
        const result = this.db.run(
            "INSERT INTO api_token (user_id, label, prefix, token_hash, scopes, expires_at, revoked_at, last_used_at, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)",
            [row.userId, row.label, row.prefix, row.tokenHash, row.scopes, row.expiresAt, row.createdAt],
        );
        return this.findById(result.lastInsertRowid) as ApiTokenRow;
    }

    findById(id: number): ApiTokenRow | undefined {
        return this.db.get<ApiTokenRow>("SELECT * FROM api_token WHERE id = ?", [id]);
    }

    findByTokenHash(tokenHash: string): ApiTokenRow | undefined {
        return this.db.get<ApiTokenRow>("SELECT * FROM api_token WHERE token_hash = ?", [tokenHash]);
    }

    findByPrefix(prefix: string): ApiTokenRow[] {
        return this.db.all<ApiTokenRow>("SELECT * FROM api_token WHERE prefix = ?", [prefix]);
    }

    listByUser(userId: number): ApiTokenRow[] {
        return this.db.all<ApiTokenRow>("SELECT * FROM api_token WHERE user_id = ? AND kind = 'pat' ORDER BY id DESC", [userId]);
    }

    updateLastUsed(id: number, lastUsedAt: string) {
        this.db.run("UPDATE api_token SET last_used_at = ? WHERE id = ?", [lastUsedAt, id]);
    }

    revoke(id: number, userId: number, revokedAt: string): boolean {
        const result = this.db.run("UPDATE api_token SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL", [
            revokedAt,
            id,
            userId,
        ]);
        return result.changes > 0;
    }

    insertOAuth(row: {
        userId: number;
        label: string;
        prefix: string;
        tokenHash: string;
        scopes: string;
        expiresAt: string;
        createdAt: string;
        oauthClientId: string;
        familyId: string;
        resource: string;
        authVersion: number;
    }): ApiTokenRow {
        const result = this.db.run(
            "INSERT INTO api_token (user_id, label, prefix, token_hash, scopes, expires_at, revoked_at, last_used_at, created_at, kind, oauth_client_id, oauth_family_id, resource, auth_version) " +
                "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, 'oauth', ?, ?, ?, ?)",
            [
                row.userId,
                row.label,
                row.prefix,
                row.tokenHash,
                row.scopes,
                row.expiresAt,
                row.createdAt,
                row.oauthClientId,
                row.familyId,
                row.resource,
                row.authVersion,
            ],
        );
        return this.findById(result.lastInsertRowid) as ApiTokenRow;
    }

    revokeOAuthFamily(familyId: string, revokedAt: string): number {
        const result = this.db.run(
            "UPDATE api_token SET revoked_at = ? WHERE oauth_family_id = ? AND kind = 'oauth' AND revoked_at IS NULL",
            [revokedAt, familyId],
        );
        return result.changes;
    }
}

export class McpAuditRepository {
    constructor(private db: Database) {}

    insert(row: {
        tokenId: number | null;
        userId: number | null;
        tool: string;
        requiredScope: string;
        ok: boolean;
        errorCode: string | null;
        durationMs: number;
        details?: string | null;
        createdAt: string;
    }) {
        this.db.run(
            "INSERT INTO mcp_audit (token_id, user_id, tool, required_scope, ok, error_code, duration_ms, details, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                row.tokenId,
                row.userId,
                row.tool,
                row.requiredScope,
                row.ok ? 1 : 0,
                row.errorCode,
                row.durationMs,
                row.details ?? null,
                row.createdAt,
            ],
        );
    }

    list(limit: number, offset: number): McpAuditRow[] {
        return this.db.all<McpAuditRow>("SELECT * FROM mcp_audit ORDER BY id DESC LIMIT ? OFFSET ?", [limit, offset]);
    }

    count(): number {
        const row = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM mcp_audit");
        return Number(row?.count ?? 0);
    }
}

export interface OAuthClientRow {
    id: number;
    client_id: string;
    client_name: string;
    client_secret_hash: string | null;
    redirect_uris: string;
    grant_types: string;
    response_types: string;
    token_endpoint_auth_method: string;
    scope: string;
    created_at: string;
    last_used_at: string | null;
}

export class OAuthClientRepository {
    constructor(private db: Database) {}

    insert(row: {
        clientId: string;
        clientName: string;
        clientSecretHash: string | null;
        redirectUris: string;
        grantTypes: string;
        responseTypes: string;
        tokenEndpointAuthMethod: string;
        scope: string;
        createdAt: string;
    }): OAuthClientRow {
        this.db.run(
            "INSERT INTO oauth_client (client_id, client_name, client_secret_hash, redirect_uris, grant_types, response_types, token_endpoint_auth_method, scope, created_at, last_used_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
            [
                row.clientId,
                row.clientName,
                row.clientSecretHash,
                row.redirectUris,
                row.grantTypes,
                row.responseTypes,
                row.tokenEndpointAuthMethod,
                row.scope,
                row.createdAt,
            ],
        );
        return this.findByClientId(row.clientId) as OAuthClientRow;
    }

    findByClientId(clientId: string): OAuthClientRow | undefined {
        return this.db.get<OAuthClientRow>("SELECT * FROM oauth_client WHERE client_id = ?", [clientId]);
    }

    count(): number {
        const row = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM oauth_client");
        return Number(row?.count ?? 0);
    }

    touch(clientId: string, lastUsedAt: string) {
        this.db.run("UPDATE oauth_client SET last_used_at = ? WHERE client_id = ?", [lastUsedAt, clientId]);
    }
}

export interface OAuthAuthorizationCodeRow {
    id: number;
    code_hash: string;
    client_id: string;
    user_id: number;
    redirect_uri: string;
    scopes: string;
    resource: string;
    code_challenge: string;
    code_challenge_method: string;
    expires_at: string;
    used_at: string | null;
    created_at: string;
    auth_version: number | null;
}

export class OAuthAuthorizationCodeRepository {
    constructor(private db: Database) {}

    insert(row: {
        codeHash: string;
        clientId: string;
        userId: number;
        redirectUri: string;
        scopes: string;
        resource: string;
        codeChallenge: string;
        codeChallengeMethod: string;
        expiresAt: string;
        createdAt: string;
        authVersion: number;
    }): OAuthAuthorizationCodeRow {
        this.db.run(
            "INSERT INTO oauth_authorization_code (code_hash, client_id, user_id, redirect_uri, scopes, resource, code_challenge, code_challenge_method, expires_at, used_at, created_at, auth_version) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
            [
                row.codeHash,
                row.clientId,
                row.userId,
                row.redirectUri,
                row.scopes,
                row.resource,
                row.codeChallenge,
                row.codeChallengeMethod,
                row.expiresAt,
                row.createdAt,
                row.authVersion,
            ],
        );
        return this.findByCodeHash(row.codeHash) as OAuthAuthorizationCodeRow;
    }

    findByCodeHash(codeHash: string): OAuthAuthorizationCodeRow | undefined {
        return this.db.get<OAuthAuthorizationCodeRow>("SELECT * FROM oauth_authorization_code WHERE code_hash = ?", [codeHash]);
    }

    consume(id: number, usedAt: string): boolean {
        const result = this.db.run("UPDATE oauth_authorization_code SET used_at = ? WHERE id = ? AND used_at IS NULL", [usedAt, id]);
        return result.changes > 0;
    }

    deleteExpired(nowIso: string): number {
        const result = this.db.run("DELETE FROM oauth_authorization_code WHERE expires_at <= ?", [nowIso]);
        return result.changes;
    }
}

export interface OAuthRefreshTokenRow {
    id: number;
    token_hash: string;
    client_id: string;
    user_id: number;
    family_id: string;
    scopes: string;
    resource: string;
    expires_at: string;
    revoked_at: string | null;
    created_at: string;
    auth_version: number | null;
}

export class OAuthRefreshTokenRepository {
    constructor(private db: Database) {}

    insert(row: {
        tokenHash: string;
        clientId: string;
        userId: number;
        familyId: string;
        scopes: string;
        resource: string;
        expiresAt: string;
        createdAt: string;
        authVersion: number;
    }): OAuthRefreshTokenRow {
        this.db.run(
            "INSERT INTO oauth_refresh_token (token_hash, client_id, user_id, family_id, scopes, resource, expires_at, revoked_at, created_at, auth_version) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
            [
                row.tokenHash,
                row.clientId,
                row.userId,
                row.familyId,
                row.scopes,
                row.resource,
                row.expiresAt,
                row.createdAt,
                row.authVersion,
            ],
        );
        return this.findByTokenHash(row.tokenHash) as OAuthRefreshTokenRow;
    }

    findByTokenHash(tokenHash: string): OAuthRefreshTokenRow | undefined {
        return this.db.get<OAuthRefreshTokenRow>("SELECT * FROM oauth_refresh_token WHERE token_hash = ?", [tokenHash]);
    }

    revoke(id: number, revokedAt: string): boolean {
        const result = this.db.run("UPDATE oauth_refresh_token SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [revokedAt, id]);
        return result.changes > 0;
    }

    revokeFamily(familyId: string, revokedAt: string): number {
        const result = this.db.run("UPDATE oauth_refresh_token SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL", [
            revokedAt,
            familyId,
        ]);
        return result.changes;
    }
}

export interface SnapshotScheduleRow {
    id: number;
    stack_name: string;
    target: string;
    frequency: string;
    at_time: string;
    weekday: number | null;
    timezone: string;
    enabled: number;
    keep_last: number;
    keep_daily: number;
    keep_weekly: number;
    keep_monthly: number;
    next_run_at: string | null;
    created_at: string;
    updated_at: string;
}

export class SnapshotScheduleRepository {
    constructor(private db: Database) {}

    get(stackName: string): SnapshotScheduleRow | undefined {
        return this.db.get<SnapshotScheduleRow>("SELECT * FROM snapshot_schedule WHERE stack_name = ?", [stackName]);
    }

    getById(id: number): SnapshotScheduleRow | undefined {
        return this.db.get<SnapshotScheduleRow>("SELECT * FROM snapshot_schedule WHERE id = ?", [id]);
    }

    upsert(row: {
        stackName: string;
        target: string;
        frequency: string;
        atTime: string;
        weekday: number | null;
        timezone: string;
        enabled: boolean;
        keepLast: number;
        keepDaily: number;
        keepWeekly: number;
        keepMonthly: number;
        nextRunAt: string | null;
        createdAt: string;
        updatedAt: string;
    }): SnapshotScheduleRow {
        this.db.run(
            "INSERT INTO snapshot_schedule (stack_name, target, frequency, at_time, weekday, timezone, enabled, " +
                "keep_last, keep_daily, keep_weekly, keep_monthly, next_run_at, created_at, updated_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
                "ON CONFLICT(stack_name) DO UPDATE SET target = excluded.target, frequency = excluded.frequency, " +
                "at_time = excluded.at_time, weekday = excluded.weekday, timezone = excluded.timezone, " +
                "enabled = excluded.enabled, keep_last = excluded.keep_last, keep_daily = excluded.keep_daily, " +
                "keep_weekly = excluded.keep_weekly, keep_monthly = excluded.keep_monthly, " +
                "next_run_at = excluded.next_run_at, updated_at = excluded.updated_at",
            [
                row.stackName,
                row.target,
                row.frequency,
                row.atTime,
                row.weekday,
                row.timezone,
                row.enabled ? 1 : 0,
                row.keepLast,
                row.keepDaily,
                row.keepWeekly,
                row.keepMonthly,
                row.nextRunAt,
                row.createdAt,
                row.updatedAt,
            ],
        );
        return this.get(row.stackName) as SnapshotScheduleRow;
    }

    delete(stackName: string): boolean {
        return this.deleteByStack(stackName) > 0;
    }

    deleteByStack(stackName: string): number {
        const result = this.db.run("DELETE FROM snapshot_schedule WHERE stack_name = ?", [stackName]);
        return result.changes;
    }

    list(): SnapshotScheduleRow[] {
        return this.db.all<SnapshotScheduleRow>("SELECT * FROM snapshot_schedule ORDER BY stack_name ASC");
    }

    listDue(nowIso: string): SnapshotScheduleRow[] {
        return this.db.all<SnapshotScheduleRow>(
            "SELECT * FROM snapshot_schedule WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? " +
                "ORDER BY next_run_at ASC, stack_name ASC",
            [nowIso],
        );
    }

    /**
     * Advance next_run_at only when it still holds the value the caller observed.
     * Returns the updated row when this caller won the claim, otherwise undefined.
     */
    claim(id: number, oldNextRunAt: string | null, newNextRunAt: string | null, updatedAt: string): SnapshotScheduleRow | undefined {
        const result = this.db.run(
            "UPDATE snapshot_schedule SET next_run_at = ?, updated_at = ? WHERE id = ? AND enabled = 1 AND next_run_at IS ?",
            [newNextRunAt, updatedAt, id, oldNextRunAt],
        );
        if (result.changes === 0) {
            return undefined;
        }
        return this.getById(id);
    }
}

export interface SnapshotRunRow {
    id: number;
    schedule_id: number | null;
    stack_name: string;
    trigger: string;
    target: string;
    snapshot_id: string | null;
    status: string;
    started_at: string;
    finished_at: string | null;
    duration_ms: number | null;
    size_bytes: number | null;
    warnings: number;
    error: string | null;
    retention_deleted: number;
    retention_error: string | null;
}

export class SnapshotRunRepository {
    constructor(private db: Database) {}

    insert(row: {
        scheduleId: number | null;
        stackName: string;
        trigger: string;
        target: string;
        snapshotId?: string | null;
        status: string;
        startedAt: string;
        finishedAt?: string | null;
        durationMs?: number | null;
        sizeBytes?: number | null;
        warnings?: number;
        error?: string | null;
        retentionDeleted?: number;
        retentionError?: string | null;
    }): SnapshotRunRow {
        const result = this.db.run(
            "INSERT INTO snapshot_run (schedule_id, stack_name, `trigger`, target, snapshot_id, status, started_at, " +
                "finished_at, duration_ms, size_bytes, warnings, error, retention_deleted, retention_error) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                row.scheduleId,
                row.stackName,
                row.trigger,
                row.target,
                row.snapshotId ?? null,
                row.status,
                row.startedAt,
                row.finishedAt ?? null,
                row.durationMs ?? null,
                row.sizeBytes ?? null,
                row.warnings ?? 0,
                row.error ?? null,
                row.retentionDeleted ?? 0,
                row.retentionError ?? null,
            ],
        );
        return this.getById(result.lastInsertRowid) as SnapshotRunRow;
    }

    getById(id: number): SnapshotRunRow | undefined {
        return this.db.get<SnapshotRunRow>("SELECT * FROM snapshot_run WHERE id = ?", [id]);
    }

    update(
        id: number,
        patch: {
            scheduleId?: number | null;
            snapshotId?: string | null;
            status?: string;
            finishedAt?: string | null;
            durationMs?: number | null;
            sizeBytes?: number | null;
            warnings?: number;
            error?: string | null;
            retentionDeleted?: number;
            retentionError?: string | null;
        },
    ): SnapshotRunRow | undefined {
        const sets: string[] = [];
        const params: DbParams = [];
        const add = (column: string, value: string | number | null) => {
            sets.push(column + " = ?");
            params.push(value);
        };
        if (patch.scheduleId !== undefined) {
            add("schedule_id", patch.scheduleId);
        }
        if (patch.snapshotId !== undefined) {
            add("snapshot_id", patch.snapshotId);
        }
        if (patch.status !== undefined) {
            add("status", patch.status);
        }
        if (patch.finishedAt !== undefined) {
            add("finished_at", patch.finishedAt);
        }
        if (patch.durationMs !== undefined) {
            add("duration_ms", patch.durationMs);
        }
        if (patch.sizeBytes !== undefined) {
            add("size_bytes", patch.sizeBytes);
        }
        if (patch.warnings !== undefined) {
            add("warnings", patch.warnings);
        }
        if (patch.error !== undefined) {
            add("error", patch.error);
        }
        if (patch.retentionDeleted !== undefined) {
            add("retention_deleted", patch.retentionDeleted);
        }
        if (patch.retentionError !== undefined) {
            add("retention_error", patch.retentionError);
        }
        if (sets.length === 0) {
            return this.getById(id);
        }
        params.push(id);
        this.db.run("UPDATE snapshot_run SET " + sets.join(", ") + " WHERE id = ?", params);
        return this.getById(id);
    }

    deleteByStack(stackName: string): number {
        const result = this.db.run("DELETE FROM snapshot_run WHERE stack_name = ?", [stackName]);
        return result.changes;
    }

    /** Mark every still-running row failed (used after a crash or restart). */
    failRunning(error: string, finishedAt: string): number {
        const rows = this.db.all<SnapshotRunRow>("SELECT * FROM snapshot_run WHERE status = 'running'");
        const finishedMs = Date.parse(finishedAt);
        let count = 0;
        for (const row of rows) {
            const startedMs = Date.parse(row.started_at);
            const durationMs = Number.isFinite(finishedMs) && Number.isFinite(startedMs) ? Math.max(0, finishedMs - startedMs) : null;
            this.update(row.id, { status: "failed", error, finishedAt, durationMs });
            count += 1;
        }
        return count;
    }

    /** Keep run history after a schedule is deleted, without the dangling schedule id. */
    detachSchedule(stackName: string): number {
        const result = this.db.run("UPDATE snapshot_run SET schedule_id = NULL WHERE stack_name = ? AND schedule_id IS NOT NULL", [
            stackName,
        ]);
        return result.changes;
    }

    listByStack(stackName: string, limit = 20): SnapshotRunRow[] {
        return this.db.all<SnapshotRunRow>("SELECT * FROM snapshot_run WHERE stack_name = ? ORDER BY started_at DESC, id DESC LIMIT ?", [
            stackName,
            limit,
        ]);
    }

    latestByStack(stackName: string): SnapshotRunRow | undefined {
        return this.db.get<SnapshotRunRow>("SELECT * FROM snapshot_run WHERE stack_name = ? ORDER BY started_at DESC, id DESC LIMIT 1", [
            stackName,
        ]);
    }

    latestSuccessByStack(stackName: string): SnapshotRunRow | undefined {
        return this.db.get<SnapshotRunRow>(
            "SELECT * FROM snapshot_run WHERE stack_name = ? AND status = 'success' ORDER BY started_at DESC, id DESC LIMIT 1",
            [stackName],
        );
    }

    listStackNames(): string[] {
        return this.db
            .all<{ stack_name: string }>("SELECT DISTINCT stack_name FROM snapshot_run ORDER BY stack_name ASC")
            .map((row) => row.stack_name);
    }
}

export interface AlertEventRow {
    id: number;
    kind: string;
    dedupe_key: string;
    subject: string;
    message: string;
    payload: string | null;
    status: string;
    attempts: number;
    error: string | null;
    created_at: string;
    sent_at: string | null;
    /** JSON array of per-channel delivery results (null on legacy rows). */
    deliveries: string | null;
}

export class AlertEventRepository {
    constructor(private db: Database) {}

    insert(row: {
        kind: string;
        dedupeKey: string;
        subject: string;
        message: string;
        payload?: unknown;
        status?: string;
        attempts?: number;
        error?: string | null;
        createdAt: string;
        sentAt?: string | null;
        deliveries?: unknown;
    }): AlertEventRow {
        let payload: string | null = null;
        if (row.payload !== undefined) {
            try {
                const serialized = JSON.stringify(row.payload);
                payload = typeof serialized === "string" ? serialized : null;
            } catch {
                payload = null;
            }
        }
        let deliveries: string | null = null;
        if (row.deliveries !== undefined) {
            try {
                const serialized = JSON.stringify(row.deliveries);
                deliveries = typeof serialized === "string" ? serialized : null;
            } catch {
                deliveries = null;
            }
        }
        const result = this.db.run(
            "INSERT INTO alert_event (kind, dedupe_key, subject, message, payload, status, attempts, error, created_at, sent_at, deliveries) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                row.kind,
                row.dedupeKey,
                row.subject,
                row.message,
                payload,
                row.status ?? "pending",
                row.attempts ?? 0,
                row.error ?? null,
                row.createdAt,
                row.sentAt ?? null,
                deliveries,
            ],
        );
        return this.getById(result.lastInsertRowid) as AlertEventRow;
    }

    getById(id: number): AlertEventRow | undefined {
        return this.db.get<AlertEventRow>("SELECT * FROM alert_event WHERE id = ?", [id]);
    }

    update(
        id: number,
        patch: {
            status?: string;
            attempts?: number;
            error?: string | null;
            sentAt?: string | null;
            payload?: unknown;
            deliveries?: unknown;
        },
    ): AlertEventRow | undefined {
        const sets: string[] = [];
        const params: DbParams = [];
        const add = (column: string, value: string | number | null) => {
            sets.push(column + " = ?");
            params.push(value);
        };
        if (patch.status !== undefined) {
            add("status", patch.status);
        }
        if (patch.attempts !== undefined) {
            add("attempts", patch.attempts);
        }
        if (patch.error !== undefined) {
            add("error", patch.error);
        }
        if (patch.sentAt !== undefined) {
            add("sent_at", patch.sentAt);
        }
        if (patch.payload !== undefined) {
            let payload: string | null = null;
            try {
                const serialized = JSON.stringify(patch.payload);
                payload = typeof serialized === "string" ? serialized : null;
            } catch {
                payload = null;
            }
            add("payload", payload);
        }
        if (patch.deliveries !== undefined) {
            let deliveries: string | null = null;
            try {
                const serialized = JSON.stringify(patch.deliveries);
                deliveries = typeof serialized === "string" ? serialized : null;
            } catch {
                deliveries = null;
            }
            add("deliveries", deliveries);
        }
        if (sets.length === 0) {
            return this.getById(id);
        }
        params.push(id);
        this.db.run("UPDATE alert_event SET " + sets.join(", ") + " WHERE id = ?", params);
        return this.getById(id);
    }

    list(options: { limit?: number; kind?: string } = {}): AlertEventRow[] {
        const limit = options.limit ?? 50;
        if (options.kind !== undefined) {
            return this.db.all<AlertEventRow>("SELECT * FROM alert_event WHERE kind = ? ORDER BY created_at DESC, id DESC LIMIT ?", [
                options.kind,
                limit,
            ]);
        }
        return this.db.all<AlertEventRow>("SELECT * FROM alert_event ORDER BY created_at DESC, id DESC LIMIT ?", [limit]);
    }

    latestByDedupeKey(dedupeKey: string): AlertEventRow | undefined {
        return this.db.get<AlertEventRow>("SELECT * FROM alert_event WHERE dedupe_key = ? ORDER BY created_at DESC, id DESC LIMIT 1", [
            dedupeKey,
        ]);
    }

    /** Pending or failed events that still have delivery attempts left, oldest first. */
    listRetryable(maxAttempts = 3, limit = 100): AlertEventRow[] {
        return this.db.all<AlertEventRow>(
            "SELECT * FROM alert_event WHERE status IN ('pending', 'failed') AND attempts < ? ORDER BY created_at ASC, id ASC LIMIT ?",
            [maxAttempts, limit],
        );
    }
}

export interface AlertChannelRow {
    channel: string;
    /** Non-secret channel settings as a JSON object string. */
    config: string;
    /** Encrypted secret envelope (AES-256-GCM), or null when no secret is stored. */
    secret: Uint8Array | null;
    updated_at: string;
}

/** Encrypted alert channel configuration/secrets (webhook, Telegram, email). */
export class AlertChannelRepository {
    constructor(private db: Database) {}

    get(channel: string): AlertChannelRow | undefined {
        return this.db.get<AlertChannelRow>("SELECT * FROM ops_alert_channel WHERE channel = ?", [channel]);
    }

    list(): AlertChannelRow[] {
        return this.db.all<AlertChannelRow>("SELECT * FROM ops_alert_channel ORDER BY channel ASC");
    }

    upsert(row: { channel: string; config: string; secret: Uint8Array | null; updatedAt: string }): AlertChannelRow {
        this.db.run(
            "INSERT INTO ops_alert_channel (channel, config, secret, updated_at) VALUES (?, ?, ?, ?) " +
                "ON CONFLICT(channel) DO UPDATE SET config = excluded.config, secret = excluded.secret, updated_at = excluded.updated_at",
            [row.channel, row.config, row.secret, row.updatedAt],
        );
        return this.get(row.channel) as AlertChannelRow;
    }

    countEncrypted(): number {
        return Number(this.db.getCell<number>("SELECT COUNT(*) FROM ops_alert_channel WHERE secret IS NOT NULL") ?? 0);
    }
}

export interface OpsRunRow {
    id: number;
    kind: string;
    stack_name: string | null;
    status: string;
    detail: string | null;
    started_at: string;
    finished_at: string | null;
    duration_ms: number | null;
}

export class OpsRunRepository {
    constructor(private db: Database) {}

    insert(row: {
        kind: string;
        stackName?: string | null;
        status: string;
        detail?: string | null;
        startedAt: string;
        finishedAt?: string | null;
    }): OpsRunRow {
        const finishedAt = row.finishedAt ?? null;
        let durationMs: number | null = null;
        if (finishedAt !== null) {
            const startedMs = Date.parse(row.startedAt);
            const finishedMs = Date.parse(finishedAt);
            if (Number.isFinite(startedMs) && Number.isFinite(finishedMs)) {
                durationMs = Math.max(0, finishedMs - startedMs);
            }
        }
        const result = this.db.run(
            "INSERT INTO ops_run (kind, stack_name, status, detail, started_at, finished_at, duration_ms) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
            [row.kind, row.stackName ?? null, row.status, row.detail ?? null, row.startedAt, finishedAt, durationMs],
        );
        return this.getById(result.lastInsertRowid) as OpsRunRow;
    }

    getById(id: number): OpsRunRow | undefined {
        return this.db.get<OpsRunRow>("SELECT * FROM ops_run WHERE id = ?", [id]);
    }

    update(
        id: number,
        patch: {
            status?: string;
            detail?: string | null;
            finishedAt?: string | null;
        },
    ): OpsRunRow | undefined {
        const existing = this.getById(id);
        if (!existing) {
            return undefined;
        }
        const sets: string[] = [];
        const params: DbParams = [];
        const add = (column: string, value: string | number | null) => {
            sets.push(column + " = ?");
            params.push(value);
        };
        if (patch.status !== undefined) {
            add("status", patch.status);
        }
        if (patch.detail !== undefined) {
            add("detail", patch.detail);
        }
        if (patch.finishedAt !== undefined) {
            add("finished_at", patch.finishedAt);
            let durationMs: number | null = null;
            if (patch.finishedAt !== null) {
                const startedMs = Date.parse(existing.started_at);
                const finishedMs = Date.parse(patch.finishedAt);
                if (Number.isFinite(startedMs) && Number.isFinite(finishedMs)) {
                    durationMs = Math.max(0, finishedMs - startedMs);
                }
            }
            add("duration_ms", durationMs);
        }
        if (sets.length === 0) {
            return existing;
        }
        params.push(id);
        this.db.run("UPDATE ops_run SET " + sets.join(", ") + " WHERE id = ?", params);
        return this.getById(id);
    }

    list(options: { limit?: number; kind?: string } = {}): OpsRunRow[] {
        const limit = options.limit ?? 50;
        if (options.kind !== undefined) {
            return this.db.all<OpsRunRow>("SELECT * FROM ops_run WHERE kind = ? ORDER BY started_at DESC, id DESC LIMIT ?", [
                options.kind,
                limit,
            ]);
        }
        return this.db.all<OpsRunRow>("SELECT * FROM ops_run ORDER BY started_at DESC, id DESC LIMIT ?", [limit]);
    }

    latestForStack(stackName: string, kind?: string): OpsRunRow | undefined {
        if (kind !== undefined) {
            return this.db.get<OpsRunRow>(
                "SELECT * FROM ops_run WHERE stack_name = ? AND kind = ? ORDER BY started_at DESC, id DESC LIMIT 1",
                [stackName, kind],
            );
        }
        return this.db.get<OpsRunRow>("SELECT * FROM ops_run WHERE stack_name = ? ORDER BY started_at DESC, id DESC LIMIT 1", [stackName]);
    }
}

export interface GatewayRouteRow {
    id: string;
    enabled: number;
    kind: string;
    role: string;
    stack: string;
    service: string;
    target_port: number;
    upstreams: string;
    health_checks: number;
    ingress_mode: string;
    hostnames: string;
    listen_port: number | null;
    health_path: string;
    health_interval_ms: number;
    health_timeout_ms: number;
    algorithm: string;
    tls_mode: string;
    tls_cert_ref: string | null;
    created_at: string;
    updated_at: string;
}

export class GatewayRouteRepository {
    constructor(private db: Database) {}

    list(): GatewayRouteRow[] {
        return this.db.all<GatewayRouteRow>("SELECT * FROM gateway_route ORDER BY created_at ASC, id ASC");
    }

    listByStack(stack: string): GatewayRouteRow[] {
        return this.db.all<GatewayRouteRow>("SELECT * FROM gateway_route WHERE stack = ? ORDER BY created_at ASC, id ASC", [stack]);
    }

    findById(id: string): GatewayRouteRow | undefined {
        return this.db.get<GatewayRouteRow>("SELECT * FROM gateway_route WHERE id = ?", [id]);
    }

    findByStackService(stack: string, service: string): GatewayRouteRow | undefined {
        return this.db.get<GatewayRouteRow>("SELECT * FROM gateway_route WHERE stack = ? AND service = ?", [stack, service]);
    }

    insert(row: {
        id: string;
        enabled: boolean;
        kind: string;
        role?: string;
        stack: string;
        service: string;
        targetPort: number;
        upstreams: string;
        healthChecks: boolean;
        ingressMode: string;
        hostnames: string;
        listenPort: number | null;
        healthPath: string;
        healthIntervalMs: number;
        healthTimeoutMs: number;
        algorithm: string;
        tlsMode: string;
        tlsCertRef: string | null;
        createdAt: string;
        updatedAt: string;
    }): GatewayRouteRow {
        this.db.run(
            "INSERT INTO gateway_route (id, enabled, kind, role, stack, service, target_port, upstreams, health_checks, ingress_mode, hostnames, listen_port, " +
                "health_path, health_interval_ms, health_timeout_ms, algorithm, tls_mode, tls_cert_ref, created_at, updated_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [
                row.id,
                row.enabled ? 1 : 0,
                row.kind,
                row.role ?? "local",
                row.stack,
                row.service,
                row.targetPort,
                row.upstreams,
                row.healthChecks ? 1 : 0,
                row.ingressMode,
                row.hostnames,
                row.listenPort,
                row.healthPath,
                row.healthIntervalMs,
                row.healthTimeoutMs,
                row.algorithm,
                row.tlsMode,
                row.tlsCertRef,
                row.createdAt,
                row.updatedAt,
            ],
        );
        return this.findById(row.id) as GatewayRouteRow;
    }

    update(
        id: string,
        patch: {
            enabled?: boolean;
            targetPort?: number;
            upstreams?: string;
            healthChecks?: boolean;
            ingressMode?: string;
            hostnames?: string;
            listenPort?: number | null;
            healthPath?: string;
            healthIntervalMs?: number;
            healthTimeoutMs?: number;
            algorithm?: string;
            tlsMode?: string;
            tlsCertRef?: string | null;
            updatedAt: string;
        },
    ): GatewayRouteRow | undefined {
        const sets = ["updated_at = ?"];
        const params: DbParams = [patch.updatedAt];
        if (patch.enabled !== undefined) {
            sets.push("enabled = ?");
            params.push(patch.enabled ? 1 : 0);
        }
        if (patch.targetPort !== undefined) {
            sets.push("target_port = ?");
            params.push(patch.targetPort);
        }
        if (patch.upstreams !== undefined) {
            sets.push("upstreams = ?");
            params.push(patch.upstreams);
        }
        if (patch.healthChecks !== undefined) {
            sets.push("health_checks = ?");
            params.push(patch.healthChecks ? 1 : 0);
        }
        if (patch.ingressMode !== undefined) {
            sets.push("ingress_mode = ?");
            params.push(patch.ingressMode);
        }
        if (patch.hostnames !== undefined) {
            sets.push("hostnames = ?");
            params.push(patch.hostnames);
        }
        if (patch.listenPort !== undefined) {
            sets.push("listen_port = ?");
            params.push(patch.listenPort);
        }
        if (patch.healthPath !== undefined) {
            sets.push("health_path = ?");
            params.push(patch.healthPath);
        }
        if (patch.healthIntervalMs !== undefined) {
            sets.push("health_interval_ms = ?");
            params.push(patch.healthIntervalMs);
        }
        if (patch.healthTimeoutMs !== undefined) {
            sets.push("health_timeout_ms = ?");
            params.push(patch.healthTimeoutMs);
        }
        if (patch.algorithm !== undefined) {
            sets.push("algorithm = ?");
            params.push(patch.algorithm);
        }
        if (patch.tlsMode !== undefined) {
            sets.push("tls_mode = ?");
            params.push(patch.tlsMode);
        }
        if (patch.tlsCertRef !== undefined) {
            sets.push("tls_cert_ref = ?");
            params.push(patch.tlsCertRef);
        }
        params.push(id);
        this.db.run(`UPDATE gateway_route SET ${sets.join(", ")} WHERE id = ?`, params);
        return this.findById(id);
    }

    delete(id: string): boolean {
        return this.db.run("DELETE FROM gateway_route WHERE id = ?", [id]).changes > 0;
    }

    deleteByStack(stack: string): number {
        return this.db.run("DELETE FROM gateway_route WHERE stack = ?", [stack]).changes;
    }

    deleteByStackService(stack: string, service: string): boolean {
        return this.db.run("DELETE FROM gateway_route WHERE stack = ? AND service = ?", [stack, service]).changes > 0;
    }
}

export interface CertStoreRow {
    key: string;
    value: Uint8Array;
    version: number;
    writer: string;
    updated_at: number;
    tombstone: number;
}

export interface CertLockRow {
    name: string;
    owner: string;
    expires_at: number;
    updated_at: number;
}

function escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, (match) => "\\" + match);
}

/** Replicated certificate store replica: one row per key with version and tombstone. */
export class CertStoreRepository {
    constructor(private db: Database) {}

    get(key: string): CertStoreRow | undefined {
        return this.db.get<CertStoreRow>("SELECT * FROM cert_store WHERE key = ?", [key]);
    }

    all(): CertStoreRow[] {
        return this.db.all<CertStoreRow>("SELECT * FROM cert_store ORDER BY key ASC");
    }

    maxVersion(): number {
        return Number(this.db.getCell<number>("SELECT MAX(version) FROM cert_store") ?? 0);
    }

    /** Rows strictly below a directory prefix (key + "/..."). */
    listDescendants(prefix: string): CertStoreRow[] {
        return this.db.all<CertStoreRow>("SELECT * FROM cert_store WHERE key LIKE ? ESCAPE '\\' ORDER BY key ASC", [
            escapeLike(prefix) + "/%",
        ]);
    }

    /** Rows equal to the prefix or below it as a directory. */
    listUnder(prefix: string): CertStoreRow[] {
        return this.db.all<CertStoreRow>("SELECT * FROM cert_store WHERE key = ? OR key LIKE ? ESCAPE '\\' ORDER BY key ASC", [
            prefix,
            escapeLike(prefix) + "/%",
        ]);
    }

    upsert(row: { key: string; value: Uint8Array; version: number; writer: string; updatedAt: number; tombstone: boolean }): CertStoreRow {
        this.db.run(
            "INSERT INTO cert_store (key, value, version, writer, updated_at, tombstone) VALUES (?, ?, ?, ?, ?, ?) " +
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, version = excluded.version, writer = excluded.writer, " +
                "updated_at = excluded.updated_at, tombstone = excluded.tombstone",
            [row.key, row.value, row.version, row.writer, row.updatedAt, row.tombstone ? 1 : 0],
        );
        return this.get(row.key) as CertStoreRow;
    }

    delete(key: string): boolean {
        return this.db.run("DELETE FROM cert_store WHERE key = ?", [key]).changes > 0;
    }

    pruneTombstones(olderThanMs: number): number {
        return this.db.run("DELETE FROM cert_store WHERE tombstone = 1 AND updated_at < ?", [olderThanMs]).changes;
    }
}

/** Replicated lease locks held by gateway nodes. */
export class CertLockRepository {
    constructor(private db: Database) {}

    get(name: string): CertLockRow | undefined {
        return this.db.get<CertLockRow>("SELECT * FROM cert_lock WHERE name = ?", [name]);
    }

    all(): CertLockRow[] {
        return this.db.all<CertLockRow>("SELECT * FROM cert_lock ORDER BY name ASC");
    }

    upsert(row: { name: string; owner: string; expiresAt: number; updatedAt: number }): CertLockRow {
        this.db.run(
            "INSERT INTO cert_lock (name, owner, expires_at, updated_at) VALUES (?, ?, ?, ?) " +
                "ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at, updated_at = excluded.updated_at",
            [row.name, row.owner, row.expiresAt, row.updatedAt],
        );
        return this.get(row.name) as CertLockRow;
    }

    delete(name: string): boolean {
        return this.db.run("DELETE FROM cert_lock WHERE name = ?", [name]).changes > 0;
    }

    deleteOwned(name: string, owner: string): boolean {
        return this.db.run("DELETE FROM cert_lock WHERE name = ? AND owner = ?", [name, owner]).changes > 0;
    }

    deleteExpired(nowMs: number): number {
        return this.db.run("DELETE FROM cert_lock WHERE expires_at <= ?", [nowMs]).changes;
    }
}

/** Persisted last-known port/ingress inventory per node (read-only Ops fallback). */
export class PortInventoryCacheRepository {
    constructor(private db: Database) {}

    get(nodeId: string): PortInventoryCacheRow | undefined {
        return this.db.get<PortInventoryCacheRow>("SELECT * FROM port_inventory_cache WHERE node_id = ?", [nodeId]);
    }

    list(): PortInventoryCacheRow[] {
        return this.db.all<PortInventoryCacheRow>("SELECT * FROM port_inventory_cache ORDER BY captured_at DESC, node_id ASC");
    }

    count(): number {
        return Number(this.db.getCell<number>("SELECT COUNT(*) FROM port_inventory_cache") ?? 0);
    }

    upsert(row: {
        nodeId: string;
        name: string;
        capturedAt: string;
        entries: string;
        warnings: string;
        ingress: string;
    }): PortInventoryCacheRow {
        this.db.run(
            "INSERT INTO port_inventory_cache (node_id, name, captured_at, entries, warnings, ingress) VALUES (?, ?, ?, ?, ?, ?) " +
                "ON CONFLICT(node_id) DO UPDATE SET name = excluded.name, captured_at = excluded.captured_at, " +
                "entries = excluded.entries, warnings = excluded.warnings, ingress = excluded.ingress",
            [row.nodeId, row.name, row.capturedAt, row.entries, row.warnings, row.ingress],
        );
        return this.get(row.nodeId) as PortInventoryCacheRow;
    }

    delete(nodeId: string): boolean {
        return this.db.run("DELETE FROM port_inventory_cache WHERE node_id = ?", [nodeId]).changes > 0;
    }

    /** Delete snapshots older than the cutoff (ISO timestamp) and keep at most maxRows newest nodes. */
    prune(cutoffIso: string, maxRows: number): number {
        let removed = this.db.run("DELETE FROM port_inventory_cache WHERE captured_at < ?", [cutoffIso]).changes;
        const limit = Number.isInteger(maxRows) && maxRows > 0 ? maxRows : 0;
        if (limit > 0) {
            removed += this.db.run(
                "DELETE FROM port_inventory_cache WHERE node_id NOT IN " +
                    "(SELECT node_id FROM port_inventory_cache ORDER BY captured_at DESC, node_id ASC LIMIT ?)",
                [limit],
            ).changes;
        }
        return removed;
    }
}
