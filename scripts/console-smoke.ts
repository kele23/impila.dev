import pty from "@homebridge/node-pty-prebuilt-multiarch";

/**
 * Console smoke test: proves the Sprint-1 terminal fixes from *inside* the
 * built image, without a browser:
 *  1. spawned PTYs advertise a valid terminfo (TERM=xterm-256color)
 *  2. the Dockge console bashrc is sourced (colored prompt from
 *     docker/console.bashrc)
 *  3. bash-completion is active: "docker com<Tab>" reaches readline's
 *     completion machinery ("compose" appears in output)
 *
 * Run via: pnpm exec tsx scripts/console-smoke.ts
 */
const terminal = pty.spawn("bash", [], {
    name: "xterm-256color",
    cols: 80,
    rows: 24,
    cwd: process.env["DOCKGE_STACKS_DIR"] || os_tmpdir(),
    env: { ...process.env },
});

function os_tmpdir() : string {
    return process.env["TMPDIR"] || "/tmp";
}

let out = "";
terminal.onData((d) => {
    out += d;
});

const results = new Promise<boolean>((resolve) => {
    setTimeout(() => terminal.write("echo TERM=$TERM\r"), 300);
    setTimeout(() => terminal.write("docker com\t"), 1400);
    setTimeout(() => {
        // Strip ANSI/CSI sequences: readline colouring (colored-completion-
        // prefix, prompts) embeds escapes inside matched words.
        const clean = out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
        const termOk = clean.includes("TERM=xterm-256color");
        const promptOk = clean.includes("@dockge");
        const completionOk = clean.includes("compose");

        console.log(JSON.stringify({
            termOk,
            promptOk,
            completionOk
        }));
        if (! (termOk && promptOk && completionOk)) {
            console.log("--- raw pty output ---");
            console.log(out.slice(0, 2500));
        }
        resolve(termOk && promptOk && completionOk);
    }, 3000);
});

const passed = await results;
terminal.kill();
process.exit(passed ? 0 : 1);
