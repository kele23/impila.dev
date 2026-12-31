import type { DatabaseSync } from "node:sqlite";

export interface Migration {
    version: number;
    name: string;
    up: (db: DatabaseSync) => void;
}

/**
 * Ordered schema migrations for the greenfield node:sqlite database.
 * The applied version is stored in SQLite's PRAGMA user_version. Statements
 * use IF NOT EXISTS so an existing pre-migration (knex) database is adopted
 * without losing data and a fresh database is created from scratch.
 */
export const migrations: Migration[] = [
    {
        version: 1,
        name: "initial-schema",
        up(db: DatabaseSync) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS setting (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    key VARCHAR(200) NOT NULL UNIQUE,
                    value TEXT,
                    type VARCHAR(20)
                );

                CREATE TABLE IF NOT EXISTS \`user\` (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username VARCHAR(255) NOT NULL UNIQUE,
                    password VARCHAR(255),
                    active BOOLEAN NOT NULL DEFAULT 1,
                    timezone VARCHAR(150),
                    twofa_secret VARCHAR(64),
                    twofa_status BOOLEAN NOT NULL DEFAULT 0,
                    twofa_last_token VARCHAR(6)
                );

                CREATE TABLE IF NOT EXISTS agent (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    url VARCHAR(255) NOT NULL UNIQUE,
                    username VARCHAR(255) NOT NULL,
                    password VARCHAR(255) NOT NULL,
                    name VARCHAR(255),
                    active BOOLEAN NOT NULL DEFAULT 1
                );

                CREATE TABLE IF NOT EXISTS console_audit (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL DEFAULT 0,
                    agent_endpoint VARCHAR(255) NOT NULL DEFAULT '',
                    event VARCHAR(32) NOT NULL,
                    command VARCHAR(8192),
                    stack VARCHAR(255),
                    service VARCHAR(255),
                    created DATETIME NOT NULL
                );

                CREATE INDEX IF NOT EXISTS index_console_audit_created ON console_audit(created);
            `);
        },
    },
    {
        version: 2,
        name: "mcp-api-tokens-and-audit",
        up(db: DatabaseSync) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS api_token (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    label TEXT NOT NULL,
                    prefix TEXT NOT NULL,
                    token_hash TEXT NOT NULL UNIQUE,
                    scopes TEXT NOT NULL,
                    expires_at TEXT,
                    revoked_at TEXT,
                    last_used_at TEXT,
                    created_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS index_api_token_user_id ON api_token(user_id);
                CREATE INDEX IF NOT EXISTS index_api_token_prefix ON api_token(prefix);

                CREATE TABLE IF NOT EXISTS mcp_audit (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    token_id INTEGER,
                    user_id INTEGER,
                    tool TEXT NOT NULL,
                    required_scope TEXT NOT NULL,
                    ok INTEGER NOT NULL,
                    error_code TEXT,
                    duration_ms INTEGER NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS index_mcp_audit_created_at ON mcp_audit(created_at);
            `);
        },
    },
    {
        version: 3,
        name: "peer-mesh",
        up(db: DatabaseSync) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS node_identity (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    node_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, url TEXT,
                    ed_private_key TEXT NOT NULL, ed_public_key TEXT NOT NULL,
                    x_private_key TEXT NOT NULL, x_public_key TEXT NOT NULL,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS peer (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, url TEXT,
                    addresses TEXT NOT NULL DEFAULT '[]', ed_public_key TEXT NOT NULL, x_public_key TEXT NOT NULL,
                    scopes TEXT NOT NULL, remote_version TEXT, remote_name TEXT, pairing_sas TEXT, last_seen_at TEXT,
                    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS peer_invite (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, secret_hash TEXT NOT NULL, code_hash TEXT NOT NULL UNIQUE,
                    scopes TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, used_by_node_id TEXT
                );

                CREATE INDEX IF NOT EXISTS index_peer_invite_secret_hash ON peer_invite(secret_hash);

                DROP TABLE IF EXISTS agent;
            `);
        },
    },
    {
        version: 4,
        name: "multi-user-auth",
        up(db: DatabaseSync) {
            db.exec(`
                ALTER TABLE \`user\` ADD COLUMN role TEXT NOT NULL DEFAULT 'admin' CHECK(role IN ('admin', 'user'));
                ALTER TABLE \`user\` ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
                ALTER TABLE \`user\` ADD COLUMN password_login_enabled BOOLEAN NOT NULL DEFAULT 1;

                CREATE TABLE IF NOT EXISTS user_invite (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    token_hash TEXT NOT NULL UNIQUE,
                    created_by INTEGER,
                    created_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    used_at TEXT,
                    FOREIGN KEY (user_id) REFERENCES \`user\`(id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS index_user_invite_user_id ON user_invite(user_id);
                CREATE INDEX IF NOT EXISTS index_user_invite_token_hash ON user_invite(token_hash);

                CREATE TABLE IF NOT EXISTS webauthn_credential (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    credential_id TEXT NOT NULL UNIQUE,
                    public_key TEXT NOT NULL,
                    counter INTEGER NOT NULL DEFAULT 0,
                    transports TEXT,
                    aaguid TEXT,
                    label TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    last_used_at TEXT,
                    FOREIGN KEY (user_id) REFERENCES \`user\`(id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS index_webauthn_credential_user_id ON webauthn_credential(user_id);

                CREATE TABLE IF NOT EXISTS recovery_code (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    code_hash TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    used_at TEXT,
                    FOREIGN KEY (user_id) REFERENCES \`user\`(id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS index_recovery_code_user_id ON recovery_code(user_id);
            `);
        },
    },
    {
        version: 5,
        name: "tags-grants-and-instances",
        up(db: DatabaseSync) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS tag (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
                    created_by INTEGER,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS user_tag_grant (
                    user_id INTEGER NOT NULL,
                    tag_id INTEGER NOT NULL,
                    can_view BOOLEAN NOT NULL DEFAULT 0,
                    can_manage BOOLEAN NOT NULL DEFAULT 0,
                    can_create BOOLEAN NOT NULL DEFAULT 0,
                    PRIMARY KEY (user_id, tag_id),
                    FOREIGN KEY (user_id) REFERENCES \`user\`(id) ON DELETE CASCADE,
                    FOREIGN KEY (tag_id) REFERENCES tag(id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS index_user_tag_grant_tag_id ON user_tag_grant(tag_id);

                CREATE TABLE IF NOT EXISTS user_instance (
                    user_id INTEGER NOT NULL,
                    endpoint TEXT NOT NULL,
                    PRIMARY KEY (user_id, endpoint),
                    FOREIGN KEY (user_id) REFERENCES \`user\`(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS stack_tag (
                    endpoint TEXT NOT NULL,
                    stack_name TEXT NOT NULL,
                    tag_id INTEGER NOT NULL,
                    assigned_by INTEGER,
                    assigned_at TEXT NOT NULL,
                    PRIMARY KEY (endpoint, stack_name, tag_id),
                    FOREIGN KEY (tag_id) REFERENCES tag(id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS index_stack_tag_endpoint_stack ON stack_tag(endpoint, stack_name);
                CREATE INDEX IF NOT EXISTS index_stack_tag_tag_id ON stack_tag(tag_id);
            `);
        },
    },
    {
        version: 6,
        name: "mcp-oauth",
        up(db: DatabaseSync) {
            const apiTokenTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'api_token'").get();
            if (apiTokenTable) {
                db.exec(`
                    ALTER TABLE api_token ADD COLUMN kind TEXT NOT NULL DEFAULT 'pat';
                    ALTER TABLE api_token ADD COLUMN oauth_client_id TEXT;
                    ALTER TABLE api_token ADD COLUMN oauth_family_id TEXT;
                    ALTER TABLE api_token ADD COLUMN resource TEXT;
                `);
            } else {
                db.exec(`
                    CREATE TABLE IF NOT EXISTS api_token (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        user_id INTEGER NOT NULL,
                        label TEXT NOT NULL,
                        prefix TEXT NOT NULL,
                        token_hash TEXT NOT NULL UNIQUE,
                        scopes TEXT NOT NULL,
                        expires_at TEXT,
                        revoked_at TEXT,
                        last_used_at TEXT,
                        created_at TEXT NOT NULL,
                        kind TEXT NOT NULL DEFAULT 'pat',
                        oauth_client_id TEXT,
                        oauth_family_id TEXT,
                        resource TEXT
                    );
                    CREATE INDEX IF NOT EXISTS index_api_token_user_id ON api_token(user_id);
                    CREATE INDEX IF NOT EXISTS index_api_token_prefix ON api_token(prefix);
                `);
            }
            db.exec(`
                CREATE INDEX IF NOT EXISTS index_api_token_oauth_client ON api_token(oauth_client_id);
                CREATE INDEX IF NOT EXISTS index_api_token_oauth_family ON api_token(oauth_family_id);

                CREATE TABLE IF NOT EXISTS oauth_client (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    client_id TEXT NOT NULL UNIQUE,
                    client_name TEXT NOT NULL,
                    client_secret_hash TEXT,
                    redirect_uris TEXT NOT NULL,
                    grant_types TEXT NOT NULL,
                    response_types TEXT NOT NULL,
                    token_endpoint_auth_method TEXT NOT NULL,
                    scope TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    last_used_at TEXT
                );

                CREATE TABLE IF NOT EXISTS oauth_authorization_code (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    code_hash TEXT NOT NULL UNIQUE,
                    client_id TEXT NOT NULL,
                    user_id INTEGER NOT NULL,
                    redirect_uri TEXT NOT NULL,
                    scopes TEXT NOT NULL,
                    resource TEXT NOT NULL,
                    code_challenge TEXT NOT NULL,
                    code_challenge_method TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    used_at TEXT,
                    created_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS index_oauth_auth_code_client ON oauth_authorization_code(client_id);
                CREATE INDEX IF NOT EXISTS index_oauth_auth_code_expires ON oauth_authorization_code(expires_at);

                CREATE TABLE IF NOT EXISTS oauth_refresh_token (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    token_hash TEXT NOT NULL UNIQUE,
                    client_id TEXT NOT NULL,
                    user_id INTEGER NOT NULL,
                    family_id TEXT NOT NULL,
                    scopes TEXT NOT NULL,
                    resource TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    revoked_at TEXT,
                    created_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS index_oauth_refresh_client ON oauth_refresh_token(client_id);
                CREATE INDEX IF NOT EXISTS index_oauth_refresh_family ON oauth_refresh_token(family_id);
                CREATE INDEX IF NOT EXISTS index_oauth_refresh_user ON oauth_refresh_token(user_id);
            `);
        },
    },
    {
        version: 7,
        name: "snapshot-schedules-and-runs",
        up(db: DatabaseSync) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS snapshot_schedule (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    stack_name TEXT NOT NULL UNIQUE,
                    target TEXT NOT NULL DEFAULT 'local',
                    frequency TEXT NOT NULL CHECK(frequency IN ('daily', 'weekly')),
                    at_time TEXT NOT NULL,
                    weekday INTEGER,
                    timezone TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    keep_last INTEGER NOT NULL DEFAULT 7,
                    keep_daily INTEGER NOT NULL DEFAULT 0,
                    keep_weekly INTEGER NOT NULL DEFAULT 0,
                    keep_monthly INTEGER NOT NULL DEFAULT 0,
                    next_run_at TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS snapshot_run (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    schedule_id INTEGER,
                    stack_name TEXT NOT NULL,
                    \`trigger\` TEXT NOT NULL,
                    target TEXT NOT NULL,
                    snapshot_id TEXT,
                    status TEXT NOT NULL,
                    started_at TEXT NOT NULL,
                    finished_at TEXT,
                    duration_ms INTEGER,
                    size_bytes INTEGER,
                    warnings INTEGER NOT NULL DEFAULT 0,
                    error TEXT,
                    retention_deleted INTEGER NOT NULL DEFAULT 0,
                    retention_error TEXT
                );

                CREATE INDEX IF NOT EXISTS index_snapshot_run_stack_started ON snapshot_run(stack_name, started_at);
            `);
        },
    },
    {
        version: 8,
        name: "peer-capabilities",
        up(db: DatabaseSync) {
            db.exec(`
                ALTER TABLE peer ADD COLUMN capabilities TEXT NOT NULL DEFAULT '[]';
            `);
        },
    },
    {
        version: 9,
        name: "ops-alerts-and-runs",
        up(db: DatabaseSync) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS alert_event (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    kind TEXT,
                    dedupe_key TEXT,
                    subject TEXT,
                    message TEXT,
                    payload TEXT,
                    status TEXT,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    error TEXT,
                    created_at TEXT NOT NULL,
                    sent_at TEXT
                );

                CREATE INDEX IF NOT EXISTS index_alert_event_dedupe_created ON alert_event(dedupe_key, created_at);
                CREATE INDEX IF NOT EXISTS index_alert_event_status_created ON alert_event(status, created_at);

                CREATE TABLE IF NOT EXISTS ops_run (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    kind TEXT,
                    stack_name TEXT,
                    status TEXT,
                    detail TEXT,
                    started_at TEXT NOT NULL,
                    finished_at TEXT,
                    duration_ms INTEGER
                );

                CREATE INDEX IF NOT EXISTS index_ops_run_kind_started ON ops_run(kind, started_at);
                CREATE INDEX IF NOT EXISTS index_ops_run_stack_started ON ops_run(stack_name, started_at);
            `);
        },
    },
    {
        version: 10,
        name: "gateway-routes",
        up(db: DatabaseSync) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS gateway_route (
                    id TEXT PRIMARY KEY,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    kind TEXT NOT NULL DEFAULT 'stack',
                    stack TEXT NOT NULL,
                    service TEXT NOT NULL,
                    target_port INTEGER NOT NULL,
                    upstreams TEXT NOT NULL DEFAULT '[]',
                    health_checks INTEGER NOT NULL DEFAULT 1,
                    ingress_mode TEXT NOT NULL,
                    hostnames TEXT NOT NULL DEFAULT '[]',
                    listen_port INTEGER,
                    health_path TEXT NOT NULL DEFAULT '/',
                    health_interval_ms INTEGER NOT NULL DEFAULT 5000,
                    health_timeout_ms INTEGER NOT NULL DEFAULT 2000,
                    algorithm TEXT NOT NULL DEFAULT 'least_conn',
                    tls_mode TEXT NOT NULL DEFAULT 'none',
                    tls_cert_ref TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE UNIQUE INDEX IF NOT EXISTS index_gateway_route_stack_service ON gateway_route(stack, service);
            `);
        },
    },
    {
        version: 11,
        name: "gateway-data-plane",
        up(db: DatabaseSync) {
            db.exec(`
                ALTER TABLE node_identity ADD COLUMN gateway_ed_private_key TEXT;
                ALTER TABLE node_identity ADD COLUMN gateway_ed_public_key TEXT;
                ALTER TABLE node_identity ADD COLUMN gateway_x_private_key TEXT;
                ALTER TABLE node_identity ADD COLUMN gateway_x_public_key TEXT;
                ALTER TABLE node_identity ADD COLUMN gateway_credential_not_before TEXT;
                ALTER TABLE node_identity ADD COLUMN gateway_credential_expires_at TEXT;
                ALTER TABLE peer ADD COLUMN gateway_data TEXT;
            `);
        },
    },
    {
        version: 12,
        name: "gateway-certificate-store",
        up(db: DatabaseSync) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS cert_store (
                    key TEXT PRIMARY KEY,
                    value BLOB NOT NULL,
                    version INTEGER NOT NULL,
                    writer TEXT NOT NULL,
                    updated_at INTEGER NOT NULL,
                    tombstone INTEGER NOT NULL DEFAULT 0
                );

                CREATE INDEX IF NOT EXISTS index_cert_store_updated_at ON cert_store(updated_at);

                CREATE TABLE IF NOT EXISTS cert_lock (
                    name TEXT PRIMARY KEY,
                    owner TEXT NOT NULL,
                    expires_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE INDEX IF NOT EXISTS index_cert_lock_expires_at ON cert_lock(expires_at);

                ALTER TABLE node_identity ADD COLUMN gateway_internal_token TEXT;
            `);
        },
    },
    {
        version: 13,
        name: "gateway-route-roles",
        up(db: DatabaseSync) {
            db.exec("ALTER TABLE gateway_route ADD COLUMN role TEXT NOT NULL DEFAULT 'local';");
        },
    },
    {
        version: 14,
        name: "auth-sessions-and-oauth-auth-version",
        up(db: DatabaseSync) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS auth_session (
                    id TEXT PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    auth_version INTEGER NOT NULL,
                    created_at TEXT NOT NULL,
                    last_seen_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    revoked_at TEXT,
                    revoked_reason TEXT
                );

                CREATE INDEX IF NOT EXISTS index_auth_session_user ON auth_session(user_id);
                CREATE INDEX IF NOT EXISTS index_auth_session_expires ON auth_session(expires_at);
                CREATE INDEX IF NOT EXISTS index_auth_session_revoked ON auth_session(revoked_at);

                -- OAuth tokens/codes are bound to the user's auth_version so a
                -- credential change or resetAllSessions invalidates them. PATs keep
                -- auth_version NULL and remain standalone credentials.
                ALTER TABLE api_token ADD COLUMN auth_version INTEGER;
                ALTER TABLE oauth_authorization_code ADD COLUMN auth_version INTEGER;
                ALTER TABLE oauth_refresh_token ADD COLUMN auth_version INTEGER;
            `);
        },
    },
    {
        version: 15,
        name: "mcp-audit-details",
        up(db: DatabaseSync) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS mcp_audit (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    token_id INTEGER,
                    user_id INTEGER,
                    tool TEXT NOT NULL,
                    required_scope TEXT NOT NULL,
                    ok INTEGER NOT NULL,
                    error_code TEXT,
                    duration_ms INTEGER NOT NULL,
                    details TEXT,
                    created_at TEXT NOT NULL
                );
            `);
            const columns = db.prepare("PRAGMA table_info(mcp_audit)").all() as Array<{ name?: string }>;
            if (!columns.some((column) => column.name === "details")) {
                db.exec("ALTER TABLE mcp_audit ADD COLUMN details TEXT;");
            }
        },
    },
    {
        version: 16,
        name: "ops-alert-channels",
        up(db: DatabaseSync) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS ops_alert_channel (
                    channel TEXT PRIMARY KEY,
                    config TEXT NOT NULL,
                    secret BLOB,
                    updated_at TEXT NOT NULL
                );
            `);
            const columns = db.prepare("PRAGMA table_info(alert_event)").all() as Array<{ name?: string }>;
            if (columns.length > 0 && !columns.some((column) => column.name === "deliveries")) {
                db.exec("ALTER TABLE alert_event ADD COLUMN deliveries TEXT;");
            }
        },
    },
    {
        version: 17,
        name: "port-inventory-cache",
        up(db: DatabaseSync) {
            db.exec(`
                CREATE TABLE IF NOT EXISTS port_inventory_cache (
                    node_id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    captured_at TEXT NOT NULL,
                    entries TEXT NOT NULL,
                    warnings TEXT NOT NULL,
                    ingress TEXT NOT NULL
                );
            `);
            db.exec("CREATE INDEX IF NOT EXISTS index_port_inventory_cache_captured ON port_inventory_cache (captured_at);");
        },
    },
];
