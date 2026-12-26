import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { log } from "../log";
import { migrations } from "./migrations";

export type DbParams = SQLInputValue[];

/**
 * Thin synchronous wrapper around Node 24's built-in node:sqlite driver.
 * Replaces knex + @louislam/sqlite3 + redbean-node for Dockge's single-file DB.
 */
export class Database {
    readonly sqlitePath: string;
    private db?: DatabaseSync;
    private closed = false;
    private migrationsRun = false;

    constructor(dataDir: string) {
        this.sqlitePath = path.join(dataDir, "dockge.db");
    }

    open() {
        if (this.db) {
            return;
        }
        this.closed = false;
        this.db = new DatabaseSync(this.sqlitePath);

        // Pragmas mirror the legacy configuration.
        this.db.exec("PRAGMA foreign_keys = ON");
        this.pragma("PRAGMA journal_mode = WAL");
        this.pragma("PRAGMA cache_size = -12000");
        this.pragma("PRAGMA auto_vacuum = INCREMENTAL");
        // FULL synchronous is very safe, but it is also slower.
        this.pragma("PRAGMA synchronous = NORMAL");

        log.debug("db", "SQLite config:");
        log.debug("db", this.get("PRAGMA journal_mode"));
        log.debug("db", this.get("PRAGMA cache_size"));
        log.debug("db", "SQLite Version: " + this.getCell("SELECT sqlite_version()"));

        this.migrate();
    }

    private pragma(sql: string) {
        return this.handle.prepare(sql).get();
    }

    private migrate() {
        if (this.migrationsRun) {
            return;
        }
        const row = this.get<{ user_version: number }>("PRAGMA user_version");
        let current = Number(row?.user_version ?? 0);

        for (const migration of migrations) {
            if (migration.version <= current) {
                continue;
            }
            if (migration.version !== current + 1 && !migrations.some((m) => m.version === current + 1)) {
                // Gaps are fine as long as migrations are applied in ascending order.
            }
            this.handle.exec("BEGIN");
            try {
                migration.up(this.handle);
                this.handle.exec("PRAGMA user_version = " + migration.version);
                this.handle.exec("COMMIT");
                current = migration.version;
                log.debug("db", `Applied migration ${migration.version}-${migration.name}`);
            } catch (error) {
                try {
                    this.handle.exec("ROLLBACK");
                } catch {
                    // ignore rollback failures
                }
                throw error;
            }
        }
        this.migrationsRun = true;
    }

    get handle(): DatabaseSync {
        if (!this.db) {
            throw new Error("Database is not connected");
        }
        return this.db;
    }

    run(sql: string, params: DbParams = []) {
        const result = this.handle.prepare(sql).run(...params);
        return {
            changes: Number(result.changes),
            lastInsertRowid: Number(result.lastInsertRowid),
        };
    }

    get<T = Record<string, unknown>>(sql: string, params: DbParams = []): T | undefined {
        const row = this.handle.prepare(sql).get(...params);
        return row === undefined ? undefined : ({ ...row } as T);
    }

    all<T = Record<string, unknown>>(sql: string, params: DbParams = []): T[] {
        return this.handle
            .prepare(sql)
            .all(...params)
            .map((row) => ({ ...row }) as T);
    }

    getCell<T = unknown>(sql: string, params: DbParams = []): T | undefined {
        const row = this.get<Record<string, unknown>>(sql, params);
        if (!row) {
            return undefined;
        }
        const values = Object.values(row);
        return values[0] as T;
    }

    exec(sql: string) {
        this.handle.exec(sql);
    }

    close() {
        if (!this.db || this.closed) {
            return;
        }
        this.closed = true;
        log.info("db", "Closing the database");
        try {
            this.handle.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch (error) {
            if (error instanceof Error) {
                log.warn("db", "Failed to checkpoint WAL: " + error.message);
            }
        }
        try {
            this.db.close();
        } catch (error) {
            if (error instanceof Error) {
                log.warn("db", "Failed to close the database cleanly: " + error.message);
            }
        }
        this.db = undefined;
        log.info("db", "Database closed");
    }

    getSize() {
        try {
            return fs.statSync(this.sqlitePath).size;
        } catch {
            return 0;
        }
    }

    shrink() {
        this.exec("VACUUM");
    }
}
