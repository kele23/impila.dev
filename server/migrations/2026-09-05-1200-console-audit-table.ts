import { Knex } from "knex";

export async function up(knex: Knex): Promise<void> {
    // Audit trail for privileged web-terminal usage (see console-audit.ts)
    return knex.schema.createTable("console_audit", (table) => {
        table.increments("id");
        table.integer("user_id").notNullable().defaultTo(0);
        // "" = local docker host; otherwise the agent endpoint name
        table.string("agent_endpoint", 255).notNullable().defaultTo("");
        // open-console | open-exec | command
        table.string("event", 32).notNullable();
        // Best-effort reconstruction for command events only
        table.string("command", 8192).nullable();
        table.string("stack", 255).nullable();
        table.string("service", 255).nullable();
        table.datetime("created").notNullable();
        table.index([ "created" ], "index_console_audit_created");
    });
}

export async function down(knex: Knex): Promise<void> {
    return knex.schema.dropTable("console_audit");
}
