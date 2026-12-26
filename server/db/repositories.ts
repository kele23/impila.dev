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

export interface AgentRow {
    id: number;
    url: string;
    username: string;
    password: string;
    name: string | null;
    active: number;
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

export class UserRepository {
    constructor(private db: Database) {}

    findFirst(): UserRow | undefined {
        return this.db.get<UserRow>("SELECT * FROM `user` LIMIT 1");
    }

    findById(id: number): UserRow | undefined {
        return this.db.get<UserRow>("SELECT * FROM `user` WHERE id = ?", [ id ]);
    }

    findByIdActive(id: number): UserRow | undefined {
        return this.db.get<UserRow>("SELECT * FROM `user` WHERE id = ? AND active = 1", [ id ]);
    }

    findByUsernameActive(username: string): UserRow | undefined {
        return this.db.get<UserRow>("SELECT * FROM `user` WHERE username = ? AND active = 1", [ username ]);
    }

    count(): number {
        const row = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM `user`");
        return Number(row?.count ?? 0);
    }

    create(username: string, passwordHash: string): UserRow {
        const result = this.db.run(
            "INSERT INTO `user` (username, password, active) VALUES (?, ?, 1)",
            [ username, passwordHash ],
        );
        return this.findById(result.lastInsertRowid) as UserRow;
    }

    updatePassword(id: number, passwordHash: string) {
        this.db.run("UPDATE `user` SET password = ? WHERE id = ?", [ passwordHash, id ]);
    }
}

export class AgentRepository {
    constructor(private db: Database) {}

    list(): AgentRow[] {
        return this.db.all<AgentRow>("SELECT * FROM agent");
    }

    findByUrl(url: string): AgentRow | undefined {
        return this.db.get<AgentRow>("SELECT * FROM agent WHERE url = ?", [ url ]);
    }

    insert(url: string, username: string, password: string, name: string): AgentRow {
        const result = this.db.run(
            "INSERT INTO agent (url, username, password, name, active) VALUES (?, ?, ?, ?, 1)",
            [ url, username, password, name ],
        );
        return this.db.get<AgentRow>("SELECT * FROM agent WHERE id = ?", [ result.lastInsertRowid ]) as AgentRow;
    }

    deleteByUrl(url: string) {
        this.db.run("DELETE FROM agent WHERE url = ?", [ url ]);
    }

    updateNameByUrl(url: string, name: string) {
        this.db.run("UPDATE agent SET name = ? WHERE url = ?", [ name, url ]);
    }
}

export class SettingRepository {
    constructor(private db: Database) {}

    findByKey(key: string): SettingRow | undefined {
        return this.db.get<SettingRow>("SELECT * FROM setting WHERE `key` = ?", [ key ]);
    }

    getValue(key: string): string | null {
        const row = this.findByKey(key);
        return row ? row.value : null;
    }

    insert(key: string, value: string, type: string | null) {
        this.db.run("INSERT INTO setting (`key`, value, type) VALUES (?, ?, ?)", [ key, value, type ] as DbParams);
    }

    updateById(id: number, value: string, type: string | null) {
        this.db.run("UPDATE setting SET value = ?, type = ? WHERE id = ?", [ value, type, id ]);
    }

    updateValueByKey(key: string, value: string) {
        this.db.run("UPDATE setting SET value = ? WHERE `key` = ?", [ value, key ]);
    }

    listByType(type: string): SettingRow[] {
        return this.db.all<SettingRow>("SELECT `key`, `value` FROM setting WHERE type = ?", [ type ]);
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
            [ row.userId, row.endpoint, row.event, row.command, row.stack, row.service, row.created ],
        );
    }

    list(limit: number, offset: number): Array<ConsoleAuditRow & { username: string | null }> {
        return this.db.all<ConsoleAuditRow & { username: string | null }>(
            "SELECT console_audit.*, `user`.username FROM console_audit " +
            "LEFT JOIN `user` ON `user`.id = console_audit.user_id " +
            "ORDER BY console_audit.id DESC LIMIT ? OFFSET ?",
            [ limit, offset ],
        );
    }

    count(): number {
        const row = this.db.get<{ count: number }>("SELECT COUNT(*) AS count FROM console_audit");
        return Number(row?.count ?? 0);
    }
}
