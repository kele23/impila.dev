// Startup smoke for the built Nitro server. Catches crashes that happen before
// the first request (for example database initialization order regressions).
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, ".output", "server", "index.mjs");
const timeoutMs = Number(process.env.IMPILA_STARTUP_SMOKE_TIMEOUT_MS ?? 90000);

function log(message) {
    process.stdout.write(`[startup-smoke] ${message}\n`);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port = typeof address === "object" && address ? address.port : 0;
            server.close(() => resolve(port));
        });
    });
}

async function main() {
    const tmp = await mkdtemp(path.join(tmpdir(), "impila-startup-smoke-"));
    const port = await freePort();
    const output = [];
    let child;
    try {
        child = spawn(process.execPath, [entry], {
            cwd: root,
            env: {
                ...process.env,
                NODE_ENV: "production",
                HOST: "127.0.0.1",
                PORT: String(port),
                IMPILA_DATA_DIR: path.join(tmp, "data"),
                IMPILA_STACKS_DIR: path.join(tmp, "stacks"),
                IMPILA_PEER_DISCOVERY: "false",
            },
            stdio: ["ignore", "pipe", "pipe"],
        });
        const capture = (chunk) => {
            if (output.length < 400) {
                output.push(chunk.toString());
            }
        };
        child.stdout.on("data", capture);
        child.stderr.on("data", capture);
        let exited = null;
        child.once("exit", (code, signal) => {
            exited = { code, signal };
        });

        const deadline = Date.now() + timeoutMs;
        let ready = false;
        while (Date.now() < deadline) {
            if (exited) {
                throw new Error(`server exited during startup (code=${exited.code}, signal=${exited.signal})`);
            }
            try {
                const response = await fetch(`http://127.0.0.1:${port}/api/health`);
                if (response.ok) {
                    ready = true;
                    break;
                }
            } catch {
                // not listening yet
            }
            await sleep(250);
        }
        if (!ready) {
            throw new Error(`server did not answer /api/health within ${timeoutMs}ms`);
        }
        log(`server ready on 127.0.0.1:${port}`);
    } catch (error) {
        const tail = output.join("").trim();
        throw new Error(`${error.message}${tail ? `\n--- server output ---\n${tail}` : ""}`, { cause: error });
    } finally {
        if (child && child.exitCode === null) {
            child.kill();
            await Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(5000)]);
            if (child.exitCode === null) {
                child.kill("SIGKILL");
            }
        }
        await rm(tmp, { recursive: true, force: true });
    }
    log("startup smoke passed");
}

main().catch((error) => {
    process.stderr.write(`[startup-smoke] FAILED: ${error?.stack ?? String(error)}\n`);
    process.exitCode = 1;
});
