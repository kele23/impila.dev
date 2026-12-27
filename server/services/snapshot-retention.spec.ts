import { describe, expect, it } from "vitest";
import { computeNextRunAt, selectSnapshotsForRetention } from "./snapshot-jobs";
import type { SnapshotSummary } from "./snapshot-types";

function snapshot(snapshotId: string, createdAt: string): SnapshotSummary {
    return {
        snapshotId,
        stackName: "demo",
        createdAt,
        sizeBytes: 1,
        nodeId: "node-a",
        impilaVersion: "1.0.0",
        consistency: "stopped",
        warnings: [],
        volumes: [],
    };
}

const NO_RETENTION = { keepLast: 0, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 };

describe("computeNextRunAt", () => {
    it("computes the next daily run strictly after now", () => {
        const schedule = { frequency: "daily" as const, atTime: "03:30", weekday: null, timezone: "UTC" };
        expect(computeNextRunAt(schedule, new Date("2026-01-01T00:00:00.000Z"))).toBe("2026-01-01T03:30:00.000Z");
        expect(computeNextRunAt(schedule, new Date("2026-01-01T04:00:00.000Z"))).toBe("2026-01-02T03:30:00.000Z");
        // Exactly at the scheduled instant still advances to the next day.
        expect(computeNextRunAt(schedule, new Date("2026-01-01T03:30:00.000Z"))).toBe("2026-01-02T03:30:00.000Z");
    });

    it("uses the schedule timezone rather than UTC", () => {
        const schedule = { frequency: "daily" as const, atTime: "03:30", weekday: null, timezone: "Europe/Rome" };
        // 2026-01-01 00:00 UTC is 01:00 CET, so 03:30 CET is 02:30 UTC the same day.
        expect(computeNextRunAt(schedule, new Date("2026-01-01T00:00:00.000Z"))).toBe("2026-01-01T02:30:00.000Z");
        // July is CEST (UTC+2): 03:30 local is 01:30 UTC.
        expect(computeNextRunAt(schedule, new Date("2026-07-01T00:00:00.000Z"))).toBe("2026-07-01T01:30:00.000Z");
    });

    it("skips nonexistent local times on the DST spring forward", () => {
        // Europe/Rome jumps from 02:00 to 03:00 on 2026-03-29, so 02:30 does not exist that day.
        const daily = { frequency: "daily" as const, atTime: "02:30", weekday: null, timezone: "Europe/Rome" };
        expect(computeNextRunAt(daily, new Date("2026-03-28T12:00:00.000Z"))).toBe("2026-03-30T00:30:00.000Z");
        // Weekly on Sunday: the nonexistent Sunday is skipped for the next week.
        const weekly = { frequency: "weekly" as const, atTime: "02:30", weekday: 0, timezone: "Europe/Rome" };
        expect(computeNextRunAt(weekly, new Date("2026-03-28T12:00:00.000Z"))).toBe("2026-04-05T00:30:00.000Z");
    });

    it("chooses the earlier instant for ambiguous local times on the DST fall back", () => {
        // Europe/Rome repeats 02:00-03:00 on 2026-10-25; 02:30 happens at 00:30 UTC (CEST) and 01:30 UTC (CET).
        const daily = { frequency: "daily" as const, atTime: "02:30", weekday: null, timezone: "Europe/Rome" };
        expect(computeNextRunAt(daily, new Date("2026-10-24T12:00:00.000Z"))).toBe("2026-10-25T00:30:00.000Z");
        const weekly = { frequency: "weekly" as const, atTime: "02:30", weekday: 0, timezone: "Europe/Rome" };
        expect(computeNextRunAt(weekly, new Date("2026-10-24T12:00:00.000Z"))).toBe("2026-10-25T00:30:00.000Z");
    });

    it("never schedules the second ambiguous instant after the first already ran", () => {
        const daily = { frequency: "daily" as const, atTime: "02:30", weekday: null, timezone: "Europe/Rome" };
        // Just before the first occurrence, the first occurrence is scheduled.
        expect(computeNextRunAt(daily, new Date("2026-10-25T00:29:59.000Z"))).toBe("2026-10-25T00:30:00.000Z");
        // At the first occurrence (00:30 UTC / 02:30 CEST) the next run is the next day at 02:30 CET (01:30 UTC).
        expect(computeNextRunAt(daily, new Date("2026-10-25T00:30:00.000Z"))).toBe("2026-10-26T01:30:00.000Z");
        // Between the two occurrences (01:00 UTC / 02:00 CET) the later duplicate must be skipped too.
        expect(computeNextRunAt(daily, new Date("2026-10-25T01:00:00.000Z"))).toBe("2026-10-26T01:30:00.000Z");
        // Weekly schedules also skip the duplicate and wait for the next matching weekday.
        const weekly = { frequency: "weekly" as const, atTime: "02:30", weekday: 0, timezone: "Europe/Rome" };
        expect(computeNextRunAt(weekly, new Date("2026-10-25T00:30:00.000Z"))).toBe("2026-11-01T01:30:00.000Z");
    });

    it("handles weekly schedules on the requested weekday", () => {
        const monday = { frequency: "weekly" as const, atTime: "09:00", weekday: 1, timezone: "UTC" };
        // 2026-01-01 is a Thursday, so the next Monday is 2026-01-05.
        expect(computeNextRunAt(monday, new Date("2026-01-01T00:00:00.000Z"))).toBe("2026-01-05T09:00:00.000Z");
        expect(computeNextRunAt(monday, new Date("2026-01-05T08:00:00.000Z"))).toBe("2026-01-05T09:00:00.000Z");
        expect(computeNextRunAt(monday, new Date("2026-01-05T10:00:00.000Z"))).toBe("2026-01-12T09:00:00.000Z");
        const sunday = { frequency: "weekly" as const, atTime: "23:15", weekday: 0, timezone: "UTC" };
        expect(computeNextRunAt(sunday, new Date("2026-01-01T00:00:00.000Z"))).toBe("2026-01-04T23:15:00.000Z");
    });

    it("rejects invalid schedules", () => {
        const now = new Date("2026-01-01T00:00:00.000Z");
        expect(() => computeNextRunAt({ frequency: "daily", atTime: "25:00", weekday: null, timezone: "UTC" }, now)).toThrow("HH:MM");
        expect(() => computeNextRunAt({ frequency: "daily", atTime: "3:30", weekday: null, timezone: "UTC" }, now)).toThrow("HH:MM");
        expect(() => computeNextRunAt({ frequency: "daily", atTime: "03:30", weekday: null, timezone: "Mars/Olympus" }, now)).toThrow(
            "Invalid timezone",
        );
        expect(() => computeNextRunAt({ frequency: "weekly", atTime: "03:30", weekday: null, timezone: "UTC" }, now)).toThrow("weekday");
        expect(() => computeNextRunAt({ frequency: "weekly", atTime: "03:30", weekday: 7, timezone: "UTC" }, now)).toThrow("weekday");
        expect(() =>
            computeNextRunAt({ frequency: "hourly" as unknown as "daily", atTime: "03:30", weekday: null, timezone: "UTC" }, now),
        ).toThrow("daily or weekly");
    });
});

describe("selectSnapshotsForRetention", () => {
    it("returns an empty list for an empty snapshot list", () => {
        expect(selectSnapshotsForRetention([], NO_RETENTION, "UTC", new Date("2026-01-01T00:00:00.000Z"))).toEqual([]);
    });

    it("keeps the last N snapshots and always protects the newest", () => {
        const snapshots = Array.from({ length: 5 }, (_, index) =>
            snapshot("s" + (index + 1), "2026-01-0" + (index + 1) + "T00:00:00.000Z"),
        );
        const now = new Date("2026-01-10T00:00:00.000Z");
        expect(selectSnapshotsForRetention(snapshots, { keepLast: 2, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 }, "UTC", now)).toEqual([
            "s1",
            "s2",
            "s3",
        ]);
        // With no policy at all the newest snapshot is still never deleted.
        expect(selectSnapshotsForRetention(snapshots, NO_RETENTION, "UTC", now)).toEqual(["s1", "s2", "s3", "s4"]);
    });

    it("never deletes protected snapshot ids", () => {
        const snapshots = [snapshot("new", "2026-01-05T00:00:00.000Z"), snapshot("old", "2025-01-01T00:00:00.000Z")];
        const now = new Date("2026-01-10T00:00:00.000Z");
        expect(selectSnapshotsForRetention(snapshots, NO_RETENTION, "UTC", now, ["old"])).toEqual([]);
    });

    it("unions keepLast with daily, weekly and monthly buckets", () => {
        const snapshots = [
            snapshot("newest", "2026-01-15T10:00:00.000Z"),
            snapshot("today-old", "2026-01-15T01:00:00.000Z"),
            snapshot("yesterday", "2026-01-14T10:00:00.000Z"),
            snapshot("two-days", "2026-01-13T10:00:00.000Z"),
            snapshot("lastweek", "2026-01-08T10:00:00.000Z"),
            snapshot("lastmonth", "2025-12-20T10:00:00.000Z"),
            snapshot("old", "2025-11-01T10:00:00.000Z"),
        ];
        const now = new Date("2026-01-15T12:00:00.000Z");
        const policy = { keepLast: 1, keepDaily: 2, keepWeekly: 2, keepMonthly: 2 };
        const deleted = selectSnapshotsForRetention(snapshots, policy, "UTC", now);
        // Kept: newest (newest + keepLast + today), yesterday (daily), lastweek (weekly), lastmonth (monthly).
        expect(new Set(deleted)).toEqual(new Set(["today-old", "two-days", "old"]));
        expect(deleted).toEqual(["old", "two-days", "today-old"]);
    });

    it("keeps the newest snapshot of each day within the keepLast window only", () => {
        const snapshots = [
            snapshot("day2", "2026-01-10T10:00:00.000Z"),
            snapshot("day2-older", "2026-01-10T01:00:00.000Z"),
            snapshot("day1", "2026-01-09T10:00:00.000Z"),
            snapshot("day0", "2026-01-08T10:00:00.000Z"),
        ];
        const now = new Date("2026-01-10T12:00:00.000Z");
        const policy = { keepLast: 1, keepDaily: 2, keepWeekly: 0, keepMonthly: 0 };
        expect(new Set(selectSnapshotsForRetention(snapshots, policy, "UTC", now))).toEqual(new Set(["day2-older", "day0"]));
    });

    it("computes bucket days relative to now in the given timezone", () => {
        const snapshots = [
            snapshot("newest", "2026-01-09T05:00:00.000Z"),
            snapshot("a", "2026-01-08T20:00:00.000Z"),
            snapshot("c", "2026-01-07T20:00:00.000Z"),
        ];
        const now = new Date("2026-01-09T07:30:00.000Z");
        const policy = { keepLast: 0, keepDaily: 2, keepWeekly: 0, keepMonthly: 0 };
        // UTC: today Jan 9 and yesterday Jan 8 are in the window; c (Jan 7) is deleted, a is the Jan 8 keeper.
        expect(selectSnapshotsForRetention(snapshots, policy, "UTC", now)).toEqual(["c"]);
        // America/Los_Angeles: local now is Jan 8 23:30, so the window is Jan 8 and Jan 7.
        // c (Jan 7 local) is kept; a (Jan 8 local) loses the day bucket to newest, so it is deleted.
        expect(selectSnapshotsForRetention(snapshots, policy, "America/Los_Angeles", now)).toEqual(["a"]);
    });

    it("computes weekly and monthly bucket windows relative to now", () => {
        const snapshots = [
            snapshot("this-week", "2026-01-15T10:00:00.000Z"),
            snapshot("last-week-a", "2026-01-08T10:00:00.000Z"),
            snapshot("last-week-b", "2026-01-06T10:00:00.000Z"),
            snapshot("two-weeks", "2025-12-30T10:00:00.000Z"),
            snapshot("december", "2025-12-05T10:00:00.000Z"),
            snapshot("november", "2025-11-05T10:00:00.000Z"),
        ];
        const now = new Date("2026-01-15T12:00:00.000Z");
        const weekly = { keepLast: 0, keepDaily: 0, keepWeekly: 2, keepMonthly: 0 };
        // Week starts Monday: this week (Jan 12) and last week (Jan 5) are kept; two-weeks is in the Dec 29 week.
        expect(new Set(selectSnapshotsForRetention(snapshots, weekly, "UTC", now))).toEqual(
            new Set(["last-week-b", "two-weeks", "december", "november"]),
        );
        const monthly = { keepLast: 0, keepDaily: 0, keepWeekly: 0, keepMonthly: 2 };
        // January 2026 and December 2025 are kept; November 2025 and older are deleted.
        expect(new Set(selectSnapshotsForRetention(snapshots, monthly, "UTC", now))).toEqual(
            new Set(["last-week-a", "last-week-b", "december", "november"]),
        );
    });

    it("caps deletions at 50 per run, deleting the oldest snapshots first", () => {
        const base = Date.parse("2025-11-01T00:00:00.000Z");
        const snapshots: SnapshotSummary[] = [];
        for (let index = 0; index < 60; index += 1) {
            snapshots.push(snapshot("s" + String(index).padStart(2, "0"), new Date(base + index * 86_400_000).toISOString()));
        }
        const now = new Date("2026-03-01T00:00:00.000Z");
        const deleted = selectSnapshotsForRetention(snapshots, { keepLast: 1, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 }, "UTC", now);
        expect(deleted).toHaveLength(50);
        expect(deleted[0]).toBe("s00");
        expect(deleted[49]).toBe("s49");
        expect(deleted).not.toContain("s59");
    });

    it("rejects an invalid timezone", () => {
        expect(() =>
            selectSnapshotsForRetention([snapshot("a", "2026-01-01T00:00:00.000Z")], NO_RETENTION, "Not/AZone", new Date()),
        ).toThrow("Invalid timezone");
    });
});
