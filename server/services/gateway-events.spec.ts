import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { DockerEventsWatcher, parseDockerEventLine, type GatewayEventSpawn, type GatewayEventStream } from "./gateway-events";

class FakeStream extends EventEmitter implements GatewayEventStream {
    stdout = new EventEmitter();
    killed = false;
    kill() {
        this.killed = true;
        return true;
    }
}

describe("parseDockerEventLine", () => {
    it("extracts action and compose labels", () => {
        const line = JSON.stringify({
            Action: "start",
            Actor: { ID: "abc", Attributes: { "com.docker.compose.project": "app", "com.docker.compose.service": "web" } },
        });
        expect(parseDockerEventLine(line)).toEqual({ action: "start", project: "app", service: "web", containerId: "abc" });
        expect(parseDockerEventLine("not json")).toBeNull();
        expect(parseDockerEventLine(JSON.stringify({ Action: "start" }))).toEqual({
            action: "start",
            project: "",
            service: "",
            containerId: "",
        });
    });
});

describe("DockerEventsWatcher", () => {
    it("streams compose container events and stops cleanly", () => {
        const streams: FakeStream[] = [];
        const spawn: GatewayEventSpawn = (_command, args) => {
            const stream = new FakeStream();
            streams.push(stream);
            (stream as unknown as { args: string[] }).args = args;
            return stream;
        };
        const events: unknown[] = [];
        const watcher = new DockerEventsWatcher((event) => events.push(event), { spawn });
        watcher.start();
        expect(streams).toHaveLength(1);
        expect(watcher.running).toBe(true);
        const args = (streams[0] as unknown as { args: string[] }).args;
        expect(args).toContain("events");
        expect(args).toContain("label=com.docker.compose.project");
        expect(args).toContain("event=start");
        streams[0].stdout.emit(
            "data",
            Buffer.from(
                JSON.stringify({
                    Action: "start",
                    Actor: { ID: "c1", Attributes: { "com.docker.compose.project": "app", "com.docker.compose.service": "web" } },
                }) +
                    "\n" +
                    JSON.stringify({ Action: "die", Actor: { ID: "c2", Attributes: {} } }) +
                    "\n",
            ),
        );
        expect(events).toEqual([{ action: "start", project: "app", service: "web", containerId: "c1" }]);
        watcher.stop();
        expect(watcher.running).toBe(false);
        expect(streams[0].killed).toBe(true);
        streams[0].stdout.emit("data", Buffer.from("{}\n"));
        expect(events).toHaveLength(1);
    });

    it("reconnects after the event stream exits and reports the reconnection", () => {
        vi.useFakeTimers();
        try {
            const streams: FakeStream[] = [];
            const spawn: GatewayEventSpawn = () => {
                const stream = new FakeStream();
                streams.push(stream);
                return stream;
            };
            const onReconnected = vi.fn();
            const watcher = new DockerEventsWatcher(() => undefined, { spawn, reconnectDelaysMs: [50], onReconnected });
            watcher.start();
            streams[0].emit("exit", 1);
            vi.advanceTimersByTime(49);
            expect(streams).toHaveLength(1);
            vi.advanceTimersByTime(2);
            expect(streams).toHaveLength(2);
            expect(onReconnected).toHaveBeenCalledTimes(1);
            watcher.stop();
            expect(streams[1].killed).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });
});
