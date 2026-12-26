import type {
    StackTagRepository,
    TagRepository,
    TagRow,
    UserInstanceRepository,
    UserRepository,
    UserRow,
    UserTagGrantRepository,
} from "../db/repositories";

export const TAG_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface AccessTagView {
    id: number;
    name: string;
    canView: boolean;
    canManage: boolean;
    canCreate: boolean;
}

export interface AccessGrant {
    tagId: number;
    canView: boolean;
    canManage: boolean;
    canCreate: boolean;
}

export interface UserAccess {
    userId: number;
    instances: string[];
    grants: AccessGrant[];
}

export interface InstanceView {
    endpoint: string;
    name: string;
    isLocal: boolean;
}

export interface MyAccess {
    role: "admin" | "user";
    tags: AccessTagView[];
    instances: InstanceView[];
}

export function normalizeTagName(value: unknown): string {
    if (typeof value !== "string") {
        throw new Error("Tag name must be a string");
    }
    const normalized = value.trim().toLowerCase();
    if (!TAG_NAME_RE.test(normalized)) {
        throw new Error("Tag names must be 1-64 characters: lowercase letters, digits, dot, underscore or dash.");
    }
    return normalized;
}

export function normalizeTagNames(value: unknown): string[] {
    if (value === undefined || value === null) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw new Error("Tags must be an array of strings");
    }
    const unique = new Set<string>();
    for (const item of value) {
        unique.add(normalizeTagName(item));
    }
    return Array.from(unique);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireId(value: unknown, label: string): number {
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        throw new Error(label + " is invalid");
    }
    return value;
}

/**
 * Admin-facing management of tags, per-user tag grants, per-user instances and
 * stack tags. Authorization of stack operations lives in AuthzService; this
 * service stores and validates the access-control data.
 */
export class AccessControlService {
    constructor(
        private users: UserRepository,
        private tags: TagRepository,
        private grants: UserTagGrantRepository,
        private instances: UserInstanceRepository,
        private stackTags: StackTagRepository,
        private now: () => Date = () => new Date(),
    ) {}

    private nowIso(): string {
        return this.now().toISOString();
    }

    private requireAdminActor(actorId: unknown): UserRow {
        if (typeof actorId !== "number" || !Number.isInteger(actorId) || actorId <= 0) {
            throw new Error("Administrator access required");
        }
        const actor = this.users.findByIdActive(actorId);
        if (!actor || actor.role !== "admin") {
            throw new Error("Administrator access required");
        }
        return actor;
    }

    private requireTargetUser(targetId: unknown): UserRow {
        const id = requireId(targetId, "User id");
        const target = this.users.findById(id);
        if (!target) {
            throw new Error("User not found");
        }
        return target;
    }

    listTags(): TagRow[] {
        return this.tags.list();
    }

    createTag(actorId: unknown, name: unknown): TagRow {
        const actor = this.requireAdminActor(actorId);
        const normalized = normalizeTagName(name);
        if (this.tags.findByName(normalized)) {
            throw new Error("Tag already exists");
        }
        return this.tags.insert(normalized, actor.id, this.nowIso());
    }

    deleteTag(actorId: unknown, tagId: unknown): number {
        this.requireAdminActor(actorId);
        const id = requireId(tagId, "Tag id");
        if (!this.tags.findById(id)) {
            throw new Error("Tag not found");
        }
        this.tags.deleteById(id);
        return id;
    }

    setStackTags(actorId: unknown, endpoint: unknown, stackName: unknown, rawTags: unknown): string[] {
        const actor = this.requireAdminActor(actorId);
        return this.setStackTagsInternal(actor.id, endpoint, stackName, rawTags);
    }

    /** Used after a stack was created by a caller whose permissions were already checked. */
    setStackTagsInternal(actorId: number | null, endpoint: unknown, stackName: unknown, rawTags: unknown): string[] {
        if (typeof endpoint !== "string") {
            throw new Error("Endpoint must be a string");
        }
        if (typeof stackName !== "string" || stackName.length === 0) {
            throw new Error("Stack name must be a string");
        }
        const names = normalizeTagNames(rawTags);
        const tagIds = names.map((name) => {
            const tag = this.tags.findByName(name);
            if (!tag) {
                throw new Error("Unknown tag: " + name);
            }
            return tag.id;
        });
        this.stackTags.replaceForStack(endpoint, stackName, tagIds, actorId, this.nowIso());
        return names;
    }

    clearStackTags(endpoint: string, stackName: string) {
        this.stackTags.deleteForStack(endpoint, stackName);
    }

    cleanupEndpoint(endpoint: string) {
        this.instances.deleteByEndpoint(endpoint);
        this.stackTags.deleteByEndpoint(endpoint);
    }

    getUserAccess(actorId: unknown, targetUserId: unknown): UserAccess {
        this.requireAdminActor(actorId);
        const target = this.requireTargetUser(targetUserId);
        return {
            userId: target.id,
            instances: this.instances.listByUser(target.id).map((row) => row.endpoint),
            grants: this.grants.listByUser(target.id).map((row) => ({
                tagId: row.tag_id,
                canView: row.can_view === 1,
                canManage: row.can_manage === 1,
                canCreate: row.can_create === 1,
            })),
        };
    }

    setUserAccess(actorId: unknown, targetUserId: unknown, raw: unknown): UserAccess {
        this.requireAdminActor(actorId);
        const target = this.requireTargetUser(targetUserId);
        if (!isRecord(raw)) {
            throw new Error("Access options must be an object");
        }
        const rawInstances = raw.instances ?? [];
        if (!Array.isArray(rawInstances) || rawInstances.some((item) => typeof item !== "string")) {
            throw new Error("Instances must be an array of strings");
        }
        const endpoints = Array.from(
            new Set(rawInstances.map((item) => (item as string).trim()).filter((item) => item === "" || item.length > 0)),
        );
        if (endpoints.some((endpoint) => endpoint.length > 255)) {
            throw new Error("Instance endpoint is too long");
        }

        const rawGrants = raw.grants ?? [];
        if (!Array.isArray(rawGrants)) {
            throw new Error("Grants must be an array");
        }
        const merged = new Map<number, AccessGrant>();
        for (const item of rawGrants) {
            if (!isRecord(item)) {
                throw new Error("Each grant must be an object");
            }
            const tagId = requireId(item.tagId, "Tag id");
            if (!this.tags.findById(tagId)) {
                throw new Error("Tag not found");
            }
            const next: AccessGrant = {
                tagId,
                canView: item.canView === true,
                canManage: item.canManage === true,
                canCreate: item.canCreate === true,
            };
            const existing = merged.get(tagId);
            if (existing) {
                existing.canView = existing.canView || next.canView;
                existing.canManage = existing.canManage || next.canManage;
                existing.canCreate = existing.canCreate || next.canCreate;
            } else {
                merged.set(tagId, next);
            }
        }
        const grants = Array.from(merged.values()).filter((grant) => grant.canView || grant.canManage || grant.canCreate);

        this.instances.replaceForUser(target.id, endpoints);
        this.grants.replaceForUser(target.id, grants);
        return this.getUserAccess(actorId, target.id);
    }

    getMyAccess(userId: number, allInstances: InstanceView[]): MyAccess {
        const user = this.users.findByIdActive(userId);
        if (!user) {
            throw new Error("You are not logged in.");
        }
        const tags = this.tags.list();
        if (user.role === "admin") {
            return {
                role: "admin",
                tags: tags.map((tag) => ({
                    id: tag.id,
                    name: tag.name,
                    canView: true,
                    canManage: true,
                    canCreate: true,
                })),
                instances: allInstances,
            };
        }
        const grantByTag = new Map(this.grants.listByUser(user.id).map((grant) => [grant.tag_id, grant]));
        const tagViews: AccessTagView[] = [];
        for (const tag of tags) {
            const grant = grantByTag.get(tag.id);
            if (!grant) {
                continue;
            }
            const view: AccessTagView = {
                id: tag.id,
                name: tag.name,
                canView: grant.can_view === 1,
                canManage: grant.can_manage === 1,
                canCreate: grant.can_create === 1,
            };
            if (view.canView || view.canManage || view.canCreate) {
                tagViews.push(view);
            }
        }
        return {
            role: user.role,
            tags: tagViews,
            instances: allInstances.filter((instance) => this.instances.hasAccess(user.id, instance.endpoint)),
        };
    }
}
