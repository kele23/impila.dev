import type { AgentRepository, AgentRow } from "../db/repositories";

export interface AgentInfo {
    url: string;
    username: string;
    endpoint: string;
    name: string | null;
}

export function agentEndpoint(url: string): string {
    return new URL(url).host;
}

export class AgentService {
    constructor(private repo: AgentRepository) {}

    /** All agents keyed by endpoint (URL host). */
    listAgents(): Record<string, AgentRow> {
        const result: Record<string, AgentRow> = {};
        for (const agent of this.repo.list()) {
            result[agentEndpoint(agent.url)] = agent;
        }
        return result;
    }

    findByUrl(url: string): AgentRow | undefined {
        return this.repo.findByUrl(url);
    }

    add(url: string, username: string, password: string, name: string): AgentRow {
        return this.repo.insert(url, username, password, name);
    }

    remove(url: string): AgentRow {
        const agent = typeof url === "string" ? this.repo.findByUrl(url) : undefined;
        if (!agent) {
            throw new Error("Agent not found");
        }
        this.repo.deleteByUrl(url);
        return agent;
    }

    update(url: string, updatedName: string): AgentRow {
        const agent = typeof url === "string" ? this.repo.findByUrl(url) : undefined;
        if (!agent) {
            throw new Error("Agent not found");
        }
        this.repo.updateNameByUrl(url, updatedName);
        agent.name = updatedName;
        return agent;
    }

    toJSON(agent: AgentRow): AgentInfo {
        return {
            url: agent.url,
            username: agent.username,
            endpoint: agentEndpoint(agent.url),
            name: agent.name,
        };
    }
}
