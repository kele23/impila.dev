import { log } from "../log";
import type { Runtime } from "../runtime";
import type { SnapshotScheduleRow } from "../db/repositories";
import { applySnapshotRetention, computeNextRunAt, deleteSnapshotSchedule, getSnapshotSchedule, runStackSnapshot } from "./snapshot-jobs";
import type { SnapshotScheduleFrequency } from "./snapshot-types";
import type { TerminalSink } from "./terminals";

const TICK_INTERVAL_MS = 30_000;

/** Scheduled snapshots run without a connected client; writes are discarded. */
const noopSink: TerminalSink = {
    id: "snapshot-scheduler",
    endpoint: "",
    isConnected: () => true,
    onTerminalWrite() {},
    onTerminalExit() {},
};

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export class SnapshotScheduler {
    private interval?: ReturnType<typeof setInterval>;
    private inFlight = false;
    private stopped = false;
    private recovered = false;

    constructor(private runtime: Runtime) {}

    startInterval(): void {
        if (this.interval) {
            return;
        }
        this.stopped = false;
        if (!this.recovered) {
            this.recovered = true;
            try {
                const interrupted = this.runtime.snapshotRuns.failRunning("Interrupted", new Date().toISOString());
                if (interrupted > 0) {
                    log.warn("snapshot-scheduler", "Marked " + interrupted + " interrupted snapshot run(s) as failed");
                }
            } catch (error) {
                log.error("snapshot-scheduler", error);
            }
        }
        this.interval = setInterval(() => {
            void this.tick().catch((error) => {
                log.error("snapshot-scheduler", error);
            });
        }, TICK_INTERVAL_MS);
        this.interval.unref?.();
        // Catch up on overdue schedules right away, once.
        void this.tick().catch((error) => {
            log.error("snapshot-scheduler", error);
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
        if (this.inFlight) {
            return;
        }
        this.inFlight = true;
        try {
            if (this.stopped) {
                return;
            }
            const due = this.runtime.snapshotSchedules.listDue(now.toISOString());
            for (const row of due) {
                if (this.stopped) {
                    return;
                }
                await this.runSchedule(row, now);
            }
        } catch (error) {
            log.error("snapshot-scheduler", error);
        } finally {
            this.inFlight = false;
        }
    }

    private async runSchedule(row: SnapshotScheduleRow, now: Date): Promise<void> {
        try {
            const nextRunAt = computeNextRunAt(
                {
                    frequency: row.frequency as SnapshotScheduleFrequency,
                    atTime: row.at_time,
                    weekday: row.weekday,
                    timezone: row.timezone,
                },
                now,
            );
            // Claim by advancing next_run_at before running so a restart cannot double-run.
            const claimed = this.runtime.snapshotSchedules.claim(row.id, row.next_run_at, nextRunAt, now.toISOString());
            if (!claimed) {
                return;
            }
            const schedule = await getSnapshotSchedule(this.runtime, { stackName: claimed.stack_name });
            if (!schedule) {
                return;
            }
            try {
                await this.runtime.stackService.getStack(schedule.stackName);
            } catch (error) {
                if (messageOf(error) === "Stack not found") {
                    await deleteSnapshotSchedule(this.runtime, { stackName: schedule.stackName });
                    log.warn("snapshot-scheduler", "Removed schedule for missing stack " + schedule.stackName);
                    return;
                }
                // Other failures fall through and are recorded as a failed run below.
            }
            try {
                const { run } = await runStackSnapshot(
                    this.runtime,
                    noopSink,
                    { userId: 0, endpoint: "" },
                    { stackName: schedule.stackName, target: schedule.target, trigger: "schedule" },
                );
                const retention = await applySnapshotRetention(this.runtime, schedule, run.id);
                if (retention.error) {
                    log.warn("snapshot-scheduler", "Retention failed for stack " + schedule.stackName + ": " + retention.error);
                }
            } catch (error) {
                log.error("snapshot-scheduler", "Scheduled snapshot failed for stack " + schedule.stackName + ": " + messageOf(error));
            }
        } catch (error) {
            log.error("snapshot-scheduler", error);
        }
    }
}
