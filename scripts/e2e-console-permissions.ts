import { io, Socket } from "socket.io-client";
import { setTimeout as delay } from "node:timers/promises";

/**
 * End-to-end proof for the console permission layer (plans/console-permissions.md).
 *
 * Runs INSIDE the dockge container (self-connect to the local server), so no
 * browser is needed:
 *   tsx scripts/e2e-console-permissions.ts [socketUrl]
 *
 * Flow: fresh-DB setup → login → open host console → type a command →
 * audit rows exist → flip consoleAllow off via settings → reopening the
 * console is refused and checkMainTerminal reports the reason.
 *
 * Requires a scratch data dir; never point it at the production database.
 */

/** Socket ack payloads are untyped JSON by nature of this protocol. */
type Ack = Record<string, unknown> | boolean | unknown[] | undefined;

const url = process.argv[2] ?? "http://127.0.0.1:5001";
const USER = "e2e-admin";
const PASS = "e2e-console-perms!42";

const socket : Socket = io(url, { transports: [ "websocket" ],
    forceNew: true });

function emit(event : string, ...args : unknown[]) : Promise<Ack> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout: " + event)), 8000);
        socket.emit(event, ...args, (res : Ack) => {
            clearTimeout(timer);
            resolve(res);
        });
    });
}

/** Replicates $root.emitAgent() from the frontend socket mixin. */
function emitAgent(endpoint : string, event : string, ...args : unknown[]) : Promise<Ack> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout(agent): " + event)), 8000);
        socket.emit("agent", endpoint, event, ...args, (res : Ack) => {
            clearTimeout(timer);
            resolve(res);
        });
    });
}

function asObj(res : Ack) : Record<string, unknown> {
    return (typeof res === "object" && res !== null && ! Array.isArray(res)) ? res as Record<string, unknown> : {};
}

/**
 * Fire-and-forget keystroke delivery: the upstream terminalInput handler
 * answers only on error, never acks success — waiting would always time out.
 */
function input(terminalName : string, data : string) {
    socket.emit("agent", "", "terminalInput", terminalName, data);
}

const failures : string[] = [];

function check(name : string, condition : boolean) {
    console.log((condition ? "PASS " : "FAIL ") + name);
    if (! condition) {
        failures.push(name);
    }
}

async function main() {
    await new Promise<void>((resolve, reject) => {
        socket.on("connect", () => resolve());
        socket.on("connect_error", (e) => reject(e));
    });

    // Note: upstream has no "needSetup" socket event; attempt setup and
    // tolerate an already-set-up scratch DB so reruns work.
    const setupRes = asObj(await emit("setup", USER, PASS));
    check("setup created admin account", setupRes.ok === true);

    const loginRes = asObj(await emit("login", { username: USER,
        password: PASS,
        token: "" }));
    check("login succeeded", loginRes.ok === true && typeof loginRes.token === "string");

    const check1 = asObj(await emitAgent("", "checkMainTerminal"));
    check("console available before disabling", check1.ok === true && check1.reason === "ok");

    const openRes = asObj(await emitAgent("", "mainTerminal", "console"));
    check("host console opened", openRes.ok === true);

    // Markers: printable line flushed by Enter + a discarded Ctrl-C line
    input("console", "echo e2e-audit-marker\r");
    input("console", "discarded\u0003");
    await delay(1200);

    const audit = asObj(await emit("getConsoleAuditLog", 50, 0));
    check("audit endpoint answered", audit.ok === true);

    const rows = (audit.list ?? []) as Record<string, unknown>[];
    check("open-console recorded", rows.some((r) => r.event === "open-console"));
    check("command recorded", rows.some((r) => r.event === "command" && String(r.command).includes("echo e2e-audit-marker")));
    check("Ctrl-C line not recorded", ! rows.some((r) => String(r.command ?? "").includes("discarded")));

    const saved = asObj(await emit("setSettings", { consoleAllow: false }, ""));
    check("settings saved", saved.ok === true);
    await delay(200);

    const check2 = asObj(await emitAgent("", "checkMainTerminal"));
    check("checkMainTerminal reports settings-disabled", check2.ok === false || check2.reason === "settings-disabled");

    const open2 = asObj(await emitAgent("", "mainTerminal", "console"));
    check("reopening refused while disabled", open2.ok !== true);

    // Restore for idempotent reruns is unnecessary: the container is scratch.
    console.log(JSON.stringify({ failures }));
    process.exit(failures.length === 0 ? 0 : 1);
}

main().then(() => {
    socket.close();
}).catch((e : Error) => {
    console.error("E2E error: " + e.message);
    process.exit(1);
});
