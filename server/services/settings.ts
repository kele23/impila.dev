import type { SettingRepository } from "../db/repositories";
import { log } from "../log";
import type { LooseObject } from "../../common/util-common";

/**
 * Settings cache and typed "general" settings groups, backed by the setting
 * table. Behaves like the legacy redbean Settings class (60s cache cleaner,
 * JSON values with raw-string fallback, type restrictions on setSettings).
 */
export class SettingsService {
    private cacheList: LooseObject = {};
    private cacheCleaner?: ReturnType<typeof setInterval>;

    constructor(private repo: SettingRepository) {}

    private ensureCacheCleaner() {
        if (this.cacheCleaner) {
            return;
        }
        this.cacheCleaner = setInterval(() => {
            log.debug("settings", "Cache Cleaner is just started.");
            for (const key in this.cacheList) {
                if (Date.now() - this.cacheList[key].timestamp > 60 * 1000) {
                    log.debug("settings", "Cache Cleaner deleted: " + key);
                    delete this.cacheList[key];
                }
            }
        }, 60 * 1000);
        // Never keep the process alive because of the settings cleaner.
        this.cacheCleaner.unref?.();
    }

    async get(key: string) {
        this.ensureCacheCleaner();

        if (key in this.cacheList) {
            const v = this.cacheList[key].value;
            log.debug("settings", `Get Setting (cache): ${key}: ${v}`);
            return v;
        }

        const value = this.repo.getValue(key);

        try {
            const v = JSON.parse(value as string);
            log.debug("settings", `Get Setting: ${key}: ${v}`);
            this.cacheList[key] = {
                value: v,
                timestamp: Date.now(),
            };
            return v;
        } catch {
            return value;
        }
    }

    async set(key: string, value: object | string | number | boolean, type: string | null = null) {
        const bean = this.repo.findByKey(key);
        if (!bean) {
            this.repo.insert(key, JSON.stringify(value), type);
        } else {
            this.repo.updateById(bean.id, JSON.stringify(value), type);
        }
        this.deleteCache([ key ]);
    }

    async getSettings(type: string): Promise<LooseObject> {
        const list = this.repo.listByType(type);
        const result: LooseObject = {};
        for (const row of list) {
            try {
                result[row.key] = JSON.parse(row.value as string);
            } catch {
                result[row.key] = row.value;
            }
        }
        return result;
    }

    async setSettings(type: string, data: LooseObject) {
        for (const key of Object.keys(data)) {
            const bean = this.repo.findByKey(key);
            if (bean == null) {
                this.repo.insert(key, JSON.stringify(data[key]), type);
            } else if (bean.type === type) {
                this.repo.updateById(bean.id, JSON.stringify(data[key]), type);
            }
        }
        this.deleteCache(Object.keys(data));
    }

    deleteCache(keyList: string[]) {
        for (const key of keyList) {
            delete this.cacheList[key];
        }
    }

    stopCacheCleaner() {
        if (this.cacheCleaner) {
            clearInterval(this.cacheCleaner);
            this.cacheCleaner = undefined;
        }
    }
}
