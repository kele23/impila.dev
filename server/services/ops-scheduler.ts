import { log } from "../log";
import type { Runtime } from "../runtime";
import { OPS_AUTO_SLEEP_SAMPLE_INTERVAL_MS } from "../../common/ops-auto-sleep";
import { runOpsAlertEvaluation } from "./ops-alerts";
import { runOpsAutoSleep } from "./ops-auto-sleep";
import { runOpsAutoPlacement } from "./ops-auto-placement";
import { getOpsConfig } from "./ops-config";
import { runOpsHygiene } from "./ops-hygiene";
import { syncLogRotationOverrides } from "./ops-log-rotation-sync";
import { runOpsPolicyTick } from "./ops-policies";
import type { OpsConfig } from "./ops-types";

const TICK_INTERVAL_MS = 60_000;
const ALERTS_INTERVAL_MS = 5 * 60_000;
const LOG_ROTATION_SYNC_INTERVAL_MS = 5 * 60_000;

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Periodic ops scheduler: evaluates alerts every 5 minutes (immediately on the
 * first tick), runs update/heal policies and resource hygiene on their own
 * intervals, syncs log rotation overrides and samples idle stacks for auto-sleep
 * (a disabled auto-sleep gate only clears tracked idle state), and evaluates
 * automatic placement at its configured interval (a disabled gate only clears
 * tracked cooldown state). Each subsystem
 * has an independent in-flight guard so a long policy run never delays alert
 * evaluation, hygiene, auto-sleep or automatic placement. Manual runs are invoked directly by the
 * WS/MCP handlers and bypass these timers.
 */
export class OpsScheduler {
    private interval?: ReturnType<typeof setInterval>;
    private stopped = false;
    private alertsInFlight = false;
    private policyInFlight = false;
    private hygieneInFlight = false;
    private selfUpdateInFlight = false;
    private logRotationInFlight = false;
    private autoSleepInFlight = false;
    private autoPlacementInFlight = false;
    // Timestamp 0 means "due on the first tick".
    private lastAlertsAt = 0;
    private lastPolicyAt = 0;
    private lastHygieneAt = 0;
    private lastSelfUpdateAt = 0;
    private lastLogRotationAt = 0;
    private lastAutoSleepAt = 0;
    private lastAutoPlacementAt = 0;

    constructor(private runtime: Runtime) {}

    startInterval(): void {
        if (this.interval) {
            return;
        }
        this.stopped = false;
        this.lastAlertsAt = 0;
        this.lastPolicyAt = 0;
        this.lastHygieneAt = 0;
        this.lastSelfUpdateAt = 0;
        this.lastLogRotationAt = 0;
        this.lastAutoSleepAt = 0;
        this.lastAutoPlacementAt = 0;
        this.interval = setInterval(() => {
            void this.tick().catch((error) => {
                log.error("ops-scheduler", error);
            });
        }, TICK_INTERVAL_MS);
        this.interval.unref?.();
        // Run the first tick right away; alerts, policies, hygiene and auto-sleep
        // all run once at startup and then follow their own intervals.
        void this.tick().catch((error) => {
            log.error("ops-scheduler", error);
        });
    }

    stopInterval(): void {
        this.stopped = true;
        if (this.interval) {
            clearInterval(this.interval);
            this.interval = undefined;
        }
    }

    async tick(now: Date = new Date()): Promise<void> {
        if (this.stopped) {
            return;
        }
        const nowMs = now.getTime();
        const pending: Promise<void>[] = [];

        if (!this.alertsInFlight && (this.lastAlertsAt === 0 || nowMs - this.lastAlertsAt >= ALERTS_INTERVAL_MS)) {
            this.lastAlertsAt = nowMs;
            this.alertsInFlight = true;
            pending.push(this.runAlerts(now));
        }

        let config: OpsConfig | undefined;
        try {
            config = await getOpsConfig(this.runtime);
        } catch (error) {
            log.error("ops-scheduler", "Failed to load ops configuration: " + messageOf(error));
        }
        if (!this.stopped && config) {
            if (
                !this.policyInFlight &&
                (this.lastPolicyAt === 0 || nowMs - this.lastPolicyAt >= config.updates.checkIntervalMinutes * 60_000)
            ) {
                this.lastPolicyAt = nowMs;
                this.policyInFlight = true;
                pending.push(this.runPolicy(now));
            }
            if (
                !this.hygieneInFlight &&
                (this.lastHygieneAt === 0 || nowMs - this.lastHygieneAt >= config.hygiene.intervalHours * 3_600_000)
            ) {
                this.lastHygieneAt = nowMs;
                this.hygieneInFlight = true;
                pending.push(this.runHygiene(now));
            }
            if (
                config.selfUpdate.enabled &&
                !this.selfUpdateInFlight &&
                (this.lastSelfUpdateAt === 0 || nowMs - this.lastSelfUpdateAt >= config.selfUpdate.checkIntervalMinutes * 60_000)
            ) {
                this.lastSelfUpdateAt = nowMs;
                this.selfUpdateInFlight = true;
                pending.push(this.runSelfUpdate(config));
            }
            if (
                !this.logRotationInFlight &&
                (this.lastLogRotationAt === 0 || nowMs - this.lastLogRotationAt >= LOG_ROTATION_SYNC_INTERVAL_MS)
            ) {
                this.lastLogRotationAt = nowMs;
                this.logRotationInFlight = true;
                pending.push(this.runLogRotationSync(config));
            }
            if (
                !this.autoSleepInFlight &&
                (this.lastAutoSleepAt === 0 || nowMs - this.lastAutoSleepAt >= OPS_AUTO_SLEEP_SAMPLE_INTERVAL_MS)
            ) {
                this.lastAutoSleepAt = nowMs;
                this.autoSleepInFlight = true;
                pending.push(this.runAutoSleep(now));
            }
            const autoPlacementEnabled = config.placement?.enabled === true && config.placement?.auto?.enabled === true;
            if (
                !this.autoPlacementInFlight &&
                (autoPlacementEnabled
                    ? this.lastAutoPlacementAt === 0 || nowMs - this.lastAutoPlacementAt >= config.placement.auto.intervalMinutes * 60_000
                    : true)
            ) {
                this.lastAutoPlacementAt = autoPlacementEnabled ? nowMs : 0;
                this.autoPlacementInFlight = true;
                pending.push(this.runAutoPlacement(now));
            }
        }
        await Promise.all(pending);
    }

    private async runAlerts(now: Date): Promise<void> {
        try {
            await runOpsAlertEvaluation(this.runtime, now);
        } catch (error) {
            log.error("ops-scheduler", "Alert evaluation failed: " + messageOf(error));
        } finally {
            this.alertsInFlight = false;
        }
    }

    private async runPolicy(now: Date): Promise<void> {
        try {
            await runOpsPolicyTick(this.runtime, now, { manual: false });
        } catch (error) {
            log.error("ops-scheduler", "Policy tick failed: " + messageOf(error));
        } finally {
            this.policyInFlight = false;
        }
    }

    private async runHygiene(now: Date): Promise<void> {
        try {
            await runOpsHygiene(this.runtime, now, { manual: false });
        } catch (error) {
            log.error("ops-scheduler", "Hygiene run failed: " + messageOf(error));
        } finally {
            this.hygieneInFlight = false;
        }
    }

    private async runSelfUpdate(config: OpsConfig): Promise<void> {
        try {
            await this.runtime.selfUpdate.check({ autoApply: config.selfUpdate.autoApply });
        } catch (error) {
            log.error("ops-scheduler", "Self-update check failed: " + messageOf(error));
        } finally {
            this.selfUpdateInFlight = false;
        }
    }

    private async runLogRotationSync(config: OpsConfig): Promise<void> {
        try {
            await syncLogRotationOverrides(this.runtime, config.logRotation);
        } catch (error) {
            log.error("ops-scheduler", "Log rotation override sync failed: " + messageOf(error));
        } finally {
            this.logRotationInFlight = false;
        }
    }

    private async runAutoSleep(now: Date): Promise<void> {
        try {
            await runOpsAutoSleep(this.runtime, now);
        } catch (error) {
            log.error("ops-scheduler", "Auto-sleep tick failed: " + messageOf(error));
        } finally {
            this.autoSleepInFlight = false;
        }
    }

    private async runAutoPlacement(now: Date): Promise<void> {
        try {
            await runOpsAutoPlacement(this.runtime, now);
        } catch (error) {
            log.error("ops-scheduler", "Auto-placement tick failed: " + messageOf(error));
        } finally {
            this.autoPlacementInFlight = false;
        }
    }
}
