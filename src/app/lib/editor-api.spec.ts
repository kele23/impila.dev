import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginStepUpActivity, endStepUpActivity, resetStepUpActivityForTests } from "./step-up-activity";

const { agentAck } = vi.hoisted(() => ({ agentAck: vi.fn() }));

vi.mock("./socket", () => ({ agentAck }));

import {
    createStackFile,
    deleteStackFile,
    listStackDir,
    readStackFile,
    renameStackFile,
    writeStackFile,
} from "../components/editor/editor-api";

beforeEach(() => {
    agentAck.mockReset();
    resetStepUpActivityForTests();
});

afterEach(() => {
    vi.useRealTimers();
    resetStepUpActivityForTests();
});

describe("editor-api endpoint routing", () => {
    it("passes the selected endpoint and positional args for every file event", async () => {
        agentAck.mockResolvedValue({ ok: true });

        await listStackDir("web", "src", "node-b");
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "listStackDir", "web", "src");

        await readStackFile("web", "compose.yaml", "");
        expect(agentAck).toHaveBeenLastCalledWith("", "readStackFile", "web", "compose.yaml");

        await writeStackFile("web", ".env", "A=1", 123, "node-b");
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "writeStackFile", "web", ".env", "A=1", 123);

        await writeStackFile("web", ".env", "A=1", null, "");
        expect(agentAck).toHaveBeenLastCalledWith("", "writeStackFile", "web", ".env", "A=1", null);

        await createStackFile("web", "extra.yaml", "node-b");
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "createStackFile", "web", "extra.yaml");

        await renameStackFile("web", "a.yaml", "b.yaml", "node-b");
        expect(agentAck).toHaveBeenLastCalledWith("node-b", "renameStackFile", "web", "a.yaml", "b.yaml");

        await deleteStackFile("web", "extra.yaml", "");
        expect(agentAck).toHaveBeenLastCalledWith("", "deleteStackFile", "web", "extra.yaml");
    });

    it("keeps local file handler error codes and messages intact", async () => {
        agentAck.mockResolvedValue({ ok: false, code: "conflict", message: "File changed on disk" });
        await expect(readStackFile("web", "compose.yaml", "")).resolves.toEqual({
            ok: false,
            code: "conflict",
            message: "File changed on disk",
        });

        agentAck.mockResolvedValue({ ok: false, code: "validation", message: "line 2: bad" });
        await expect(writeStackFile("web", "compose.yaml", "x", 1, "node-b")).resolves.toEqual({
            ok: false,
            code: "validation",
            message: "line 2: bad",
        });
    });

    it("normalizes agent and peer failures from msg onto code and message", async () => {
        agentAck.mockResolvedValue({ ok: false, msg: "Node is offline" });
        await expect(listStackDir("web", "", "node-b")).resolves.toMatchObject({
            ok: false,
            code: "unavailable",
            message: "Node is offline",
        });

        agentAck.mockResolvedValue({ ok: false, msg: "Node disconnected" });
        await expect(readStackFile("web", "compose.yaml", "node-b")).resolves.toMatchObject({
            ok: false,
            code: "unavailable",
        });

        agentAck.mockResolvedValue({ ok: false, msg: "You do not have access to this instance." });
        await expect(listStackDir("web", "", "node-b")).resolves.toMatchObject({
            ok: false,
            code: "forbidden",
            message: "You do not have access to this instance.",
        });

        agentAck.mockResolvedValue({ ok: false, msg: "Peer lacks required scope: write" });
        await expect(writeStackFile("web", "compose.yaml", "x", 1, "node-b")).resolves.toMatchObject({
            ok: false,
            code: "forbidden",
        });

        agentAck.mockResolvedValue({ ok: false, msg: "Unexpected server failure" });
        await expect(deleteStackFile("web", "extra.yaml", "node-b")).resolves.toMatchObject({
            ok: false,
            code: "error",
            message: "Unexpected server failure",
        });
    });

    it("times out a pending request with the existing timeout code", async () => {
        vi.useFakeTimers();
        agentAck.mockReturnValue(new Promise(() => {}));
        const pending = listStackDir("web", "", "node-b");
        await vi.advanceTimersByTimeAsync(15000);
        await expect(pending).resolves.toMatchObject({ ok: false, code: "timeout" });
    });

    it("pauses the file timeout while the step-up modal is active", async () => {
        vi.useFakeTimers();
        agentAck.mockReturnValue(new Promise(() => {}));
        beginStepUpActivity();
        const pending = writeStackFile("web", "compose.yaml", "services: {}", 1, "");
        await vi.advanceTimersByTimeAsync(60000);
        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
        endStepUpActivity();
        await vi.advanceTimersByTimeAsync(14999);
        await Promise.resolve();
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toMatchObject({ ok: false, code: "timeout" });
    });

    it("turns a rejected agent call into a file error reply", async () => {
        agentAck.mockRejectedValue(new Error("socket closed"));
        await expect(readStackFile("web", "compose.yaml", "node-b")).resolves.toMatchObject({
            ok: false,
            code: "error",
        });
    });
});
