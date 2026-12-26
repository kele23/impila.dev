import type { Database, DbParams } from "./database";

export interface UserRow {
    id: number;
    username: string;
    password: string;
    active: number;
    timezone: string | null;
    twofa_secret: string | null;
    twofa_status: number;
    twofa_last_token: string | null;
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

    count(): number {
        const row = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM `user`");
        return Number(row?.count ?? 0);
    }

    create(username: string, passwordHash: string): UserRow {
        const result = this.db.run("INSERT INTO `user` (username, password, active) VALUES (?, ?, 1)", [username, passwordHash]);
        return this.findById(result.lastInsertRowid) as UserRow;
    }

    updatePassword(id: number, passwordHash: string) {
        this.db.run("UPDATE `user` SET password = ? WHERE id = ?", [passwordHash, id]);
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
        createdAt: string;
        updatedAt: string;
    }): PeerRow {
        this.db.run(
            "INSERT INTO peer (node_id, name, url, addresses, ed_public_key, x_public_key, scopes, remote_version, remote_name, pairing_sas, last_seen_at, created_at, updated_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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

    findByPrefix(prefix: string): ApiTokenRow[] {
        return this.db.all<ApiTokenRow>("SELECT * FROM api_token WHERE prefix = ?", [prefix]);
    }

    listByUser(userId: number): ApiTokenRow[] {
        return this.db.all<ApiTokenRow>("SELECT * FROM api_token WHERE user_id = ? ORDER BY id DESC", [userId]);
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
        createdAt: string;
    }) {
        this.db.run(
            "INSERT INTO mcp_audit (token_id, user_id, tool, required_scope, ok, error_code, duration_ms, created_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [row.tokenId, row.userId, row.tool, row.requiredScope, row.ok ? 1 : 0, row.errorCode, row.durationMs, row.createdAt],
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
