import type { McpAuditRepository, McpAuditRow } from "../db/repositories";
import { log } from "../log";

export interface McpAuditEntry {
    tokenId: number | null;
    userId: number | null;
    tool: string;
    requiredScope: string;
    ok: boolean;
    errorCode?: string | null;
    durationMs: number;
}

/**
 * Audit trail for MCP tool calls. Recording is best-effort: a broken audit
 * table must never prevent a tool from answering, but failures are logged.
 */
export class McpAuditService {
    constructor(
        private repo: McpAuditRepository,
        private now: () => Date = () => new Date(),
    ) {}

    record(entry: McpAuditEntry): void {
        try {
            this.repo.insert({
                tokenId: entry.tokenId,
                userId: entry.userId,
                tool: entry.tool,
                requiredScope: entry.requiredScope,
                ok: entry.ok,
                errorCode: entry.errorCode ?? null,
                durationMs: Math.max(0, Math.round(entry.durationMs)),
                createdAt: this.now().toISOString(),
            });
        } catch (error) {
            log.error("mcp-audit", "Failed to record " + entry.tool + ": " + (error instanceof Error ? error.message : String(error)));
        }
    }

    async list(limit: number, offset: number): Promise<{ list: McpAuditRow[]; total: number }> {
        return {
            list: this.repo.list(limit, offset),
            total: this.repo.count(),
        };
    }
}
