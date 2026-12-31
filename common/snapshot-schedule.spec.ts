import { describe, expect, it } from "vitest";
import {
    SNAPSHOT_AT_TIME_RE,
    SNAPSHOT_SCHEDULE_RETENTION_DEFAULTS,
    SNAPSHOT_SCHEDULE_RETENTION_MAX,
    isValidSnapshotAtTime,
    isValidSnapshotRetention,
    isValidSnapshotScheduleFrequency,
    isValidSnapshotTimezone,
    isValidSnapshotWeekday,
} from "./snapshot-schedule";

describe("snapshot schedule validation", () => {
    it("accepts daily and weekly frequencies only", () => {
        expect(isValidSnapshotScheduleFrequency("daily")).toBe(true);
        expect(isValidSnapshotScheduleFrequency("weekly")).toBe(true);
        for (const value of ["hourly", "Daily", "", undefined, null, 1]) {
            expect(isValidSnapshotScheduleFrequency(value)).toBe(false);
        }
    });

    it("accepts exact 24-hour HH:MM times only", () => {
        expect(SNAPSHOT_AT_TIME_RE.test("02:00")).toBe(true);
        expect(SNAPSHOT_AT_TIME_RE.test("02:00\n")).toBe(false);
        for (const value of ["00:00", "02:05", "23:59"]) {
            expect(isValidSnapshotAtTime(value)).toBe(true);
        }
        for (const value of ["24:00", "2:00", "23:60", " 02:00", "02:00 ", "02:00\n", "", undefined, 200]) {
            expect(isValidSnapshotAtTime(value)).toBe(false);
        }
    });

    it("accepts integer weekdays from 0 to 6", () => {
        for (let day = 0; day <= 6; day += 1) {
            expect(isValidSnapshotWeekday(day)).toBe(true);
        }
        for (const value of [-1, 7, 1.5, "1", null, undefined, Number.NaN]) {
            expect(isValidSnapshotWeekday(value)).toBe(false);
        }
    });

    it("enforces each retention bound and its shared defaults", () => {
        expect(SNAPSHOT_SCHEDULE_RETENTION_DEFAULTS).toEqual({ keepLast: 7, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 });
        for (const key of Object.keys(SNAPSHOT_SCHEDULE_RETENTION_MAX) as Array<keyof typeof SNAPSHOT_SCHEDULE_RETENTION_MAX>) {
            const max = SNAPSHOT_SCHEDULE_RETENTION_MAX[key];
            expect(isValidSnapshotRetention(key, 0)).toBe(true);
            expect(isValidSnapshotRetention(key, max)).toBe(true);
            for (const value of [-1, max + 1, 1.5, "1", null, undefined]) {
                expect(isValidSnapshotRetention(key, value)).toBe(false);
            }
        }
    });

    it("accepts IANA timezones and rejects offsets, whitespace and overlong values", () => {
        for (const value of ["UTC", "Europe/Rome", "Etc/GMT+5", "utc"]) {
            expect(isValidSnapshotTimezone(value)).toBe(true);
        }
        for (const value of ["+01:00", "-05:00", " UTC", "UTC ", "", "Not/AZone", "A".repeat(101), null, undefined, 1]) {
            expect(isValidSnapshotTimezone(value)).toBe(false);
        }
    });
});
