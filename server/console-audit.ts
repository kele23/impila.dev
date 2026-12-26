import { R } from "redbean-node";
import dayjs from "dayjs";
import { DockgeSocket } from "./util-server";
import { Settings } from "./settings";
import { log } from "./log";
import { LooseObject } from "../common/util-common";

export type ConsoleAuditEvent = "open-console" | "open-exec" | "command";

/**
 * Audit trail for the privileged web terminals (host console + container
 * exec). Writing is fire-and-forget on purpose: losing one audit row must
 * never take the console down with it, but failures are logged loudly.
 *
 * NOTE: rows land in the database of the process that hosts the PTY. With
 * remote Dockge agents that is the agent machine, not the hub; central
 * forwarding is tracked in plans/quality.md.
 */
export class ConsoleAudit {
    /**
     * Whether auditing is currently on (default: on unless explicitly disabled)
     */
    static async isEnabled() : Promise<boolean> {
        return (await Settings.get("consoleAudit")) !== false;
    }

    /**
     * @param socket Socket of the user performing the action
     * @param endpoint Agent endpoint ("" for the local host)
     * @param event Event kind
     * @param detail command / stack / service fields
     */
    static async record(socket : DockgeSocket, endpoint : string, event : ConsoleAuditEvent, detail : { command? : string, stack? : string, service? : string } = {}) : Promise<void> {
        try {
            if (! (await ConsoleAudit.isEnabled())) {
                return;
            }

            const bean = R.dispense("console_audit");
            bean.user_id = socket.userID ?? 0;
            bean.agent_endpoint = endpoint;
            bean.event = event;
            bean.command = ConsoleAudit.truncate(detail.command);
            bean.stack = detail.stack ?? null;
            bean.service = detail.service ?? null;
            bean.created = dayjs.utc().format("YYYY-MM-DD HH:mm:ss");
            await R.store(bean);
        } catch (e) {
            if (e instanceof Error) {
                log.error("ConsoleAudit", "Failed to record " + event + ": " + e.message);
            }
        }
    }

    /**
     * Newest-first page of audit rows, joined with the user name.
     */
    static async list(limit : number, offset : number) : Promise<LooseObject> {
        const rows = await R.getAll(
            "SELECT console_audit.*, user.username FROM console_audit " +
            "LEFT JOIN user ON user.id = console_audit.user_id " +
            "ORDER BY console_audit.id DESC LIMIT ? OFFSET ?",
            [ limit, offset ]
        );
        const total = await R.getCell("SELECT COUNT(*) FROM console_audit");
        return { list: rows,
            total: Number(total) };
    }

    /**
     * Defensive cap: 8192 matches the column; slice instead of throwing.
     */
    private static truncate(command? : string) : string | null {
        if (command === undefined) {
            return null;
        }
        return command.slice(0, 8192);
    }
}
