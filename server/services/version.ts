import { compare } from "compare-versions";
import packageJSON from "../../package.json";
import { log } from "../log";
import type { SettingsService } from "./settings";

const UPDATE_CHECKER_INTERVAL_MS = 1000 * 60 * 60 * 48;
const CHECK_URL = "https://dockge.kuma.pet/version";

export class CheckVersion {
    readonly version = packageJSON.version;
    latestVersion?: string;
    private interval?: ReturnType<typeof setInterval>;
    private stopped = false;

    constructor(private settings: SettingsService) {}

    async startInterval() {
        this.stopped = false;
        await this.check();
        if (this.stopped) {
            return;
        }
        if (this.interval) {
            clearInterval(this.interval);
        }
        this.interval = setInterval(() => {
            void this.check();
        }, UPDATE_CHECKER_INTERVAL_MS);
        this.interval.unref?.();
    }

    async check() {
        if ((await this.settings.get("checkUpdate")) === false) {
            return;
        }

        log.debug("update-checker", "Retrieving latest versions");

        try {
            const res = await fetch(CHECK_URL);
            const data = (await res.json()) as { slow?: string; beta?: string };

            // For debug
            if (process.env.TEST_CHECK_VERSION === "1") {
                data.slow = "1000.0.0";
            }

            const checkBeta = await this.settings.get("checkBeta");

            if (checkBeta && data.beta && data.slow && compare(data.beta, data.slow, ">")) {
                this.latestVersion = data.beta;
                return;
            }

            if (data.slow) {
                this.latestVersion = data.slow;
            }
        } catch {
            log.info("update-checker", "Failed to check for new versions");
        }
    }

    stopInterval() {
        this.stopped = true;
        if (this.interval) {
            clearInterval(this.interval);
            this.interval = undefined;
        }
    }
}
