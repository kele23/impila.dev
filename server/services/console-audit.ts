import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import type { ConsoleAuditRepository } from "../db/repositories";
import type { SettingsService } from "./settings";
import { log } from "../log";

dayjs.extend(utc);

export type ConsoleAuditEvent = "open-console" | "open-exec" | "command";

export interface ConsoleAuditActor {
    userId?: number;
}

/**
 * Audit trail for the privileged web terminals (host console + container
 * exec). Writing is fire-and-forget on purpose: losing one audit row must
 * never take the console down with it, but failures are logged loudly.
 *
 * NOTE: rows land in the database of the process that hosts the PTY. With
 * remote Dockge agents that is the agent machine, not the hub.
 */
export class ConsoleAuditService {
    constructor(
        private repo: ConsoleAuditRepository,
        private settings: SettingsService,
    ) {}

    async isEnabled(): Promise<boolean> {
        return (await this.settings.get("consoleAudit")) !== false;
    }

    async record(
        actor: ConsoleAuditActor,
        endpoint: string,
        event: ConsoleAuditEvent,
        detail: { command?: string; stack?: string; service?: string } = {},
    ): Promise<void> {
        try {
            if (!(await this.isEnabled())) {
                return;
            }

            this.repo.insert({
                userId: actor.userId ?? 0,
                endpoint,
                event,
                command: ConsoleAuditService.truncate(detail.command),
                stack: detail.stack ?? null,
                service: detail.service ?? null,
                created: dayjs.utc().format("YYYY-MM-DD HH:mm:ss"),
            });
        } catch (error) {
            if (error instanceof Error) {
                log.error("ConsoleAudit", "Failed to record " + event + ": " + error.message);
            }
        }
    }

    async list(limit: number, offset: number) {
        return {
            list: this.repo.list(limit, offset),
            total: this.repo.count(),
        };
    }

    private static truncate(command?: string): string | null {
        if (command === undefined) {
            return null;
        }
        return command.slice(0, 8192);
    }
}
