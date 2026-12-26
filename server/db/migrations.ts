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
];
