import { io, Socket } from "socket.io-client";
import { promises as fsAsync } from "fs";
import path from "path";

/**
 * End-to-end proof for the stack file API (plans/p6-vscode-file-editing.md).
 *
 * Runs INSIDE a scratch dockge container:
 *   tsx scripts/e2e-file-api.ts [socketUrl]
 *
 * Seeds /opt/stacks/filetest with a tree containing a binary file, an
 * oversized file and a symlink escaping the root, then exercises
 * list/read/write plus every rejection path. Never point it at the
 * production database.
 */

/** Socket ack payloads are untyped JSON by nature of this protocol. */
type Ack = Record<string, unknown> | boolean | unknown[] | undefined;

const url = process.argv[2] ?? "http://127.0.0.1:5001";
const USER = "e2e-file-admin";
const PASS = "e2e-file-api!42";
const STACK = "filetest";
const ROOT = path.join(process.env.DOCKGE_STACKS_DIR ?? "/opt/stacks", STACK);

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

function asObj(res : Ack) : Record<string, unknown> {
    return (typeof res === "object" && res !== null && ! Array.isArray(res)) ? res as Record<string, unknown> : {};
}

let passed = 0;
let failed = 0;
function check(name : string, cond : boolean) {
    if (cond) {
        passed++;
        console.log("  ok   " + name);
    } else {
        failed++;
        console.log("  FAIL " + name);
    }
}

async function seedFixtures() {
    await fsAsync.mkdir(path.join(ROOT, "sub"), { recursive: true });
    await fsAsync.writeFile(path.join(ROOT, "compose.yaml"), "services:\n  app:\n    image: busybox\n");
    await fsAsync.writeFile(path.join(ROOT, "sub", "conf.yml"), "a: 1\n");
    await fsAsync.writeFile(path.join(ROOT, "binary.bin"), Buffer.from([ 1, 2, 0, 255 ]));
    await fsAsync.writeFile(path.join(ROOT, "big.yaml"), "# pad\n".repeat(60000));
    await fsAsync.mkdir("/tmp/outside-root", { recursive: true });
    await fsAsync.writeFile("/tmp/outside-root/passwd-like", "secret\n");
    await fsAsync.rm(path.join(ROOT, "escape"), { force: true,
        recursive: true });
    await fsAsync.symlink("/tmp/outside-root", path.join(ROOT, "escape"));
}

async function expectCode(label : string, res : Ack, code : string) {
    const o = asObj(res);
    check(label, o.ok === false && o.code === code);
}

async function main() {
    await new Promise<void>((resolve, reject) => {
        socket.on("connect", () => resolve());
        socket.on("connect_error", (e) => reject(e));
    });

    const setupRes = asObj(await emit("setup", USER, PASS));
    check("setup created admin account", setupRes.ok === true);
    const loginRes = asObj(await emit("login", { username: USER,
        password: PASS,
        token: "" }));
    check("login succeeded", loginRes.ok === true && typeof loginRes.token === "string");

    await seedFixtures();

    // happy paths
    const list = asObj(await emit("listStackDir", STACK, ""));
    check("listStackDir ok", list.ok === true);
    const names = ((list.entries ?? []) as Record<string, unknown>[]).map(e => String(e.name));
    check("list contains dirs and files", names.includes("sub") && names.includes("compose.yaml") && names.includes("escape"));
    check("dirs sort first", names.indexOf("sub") < names.indexOf("compose.yaml"));
    const listSub = asObj(await emit("listStackDir", STACK, "sub"));
    check("sub listed", listSub.ok === true && JSON.stringify(listSub.entries).includes("conf.yml"));

    const read = asObj(await emit("readStackFile", STACK, "compose.yaml"));
    check("readStackFile content", read.ok === true && String(read.content).includes("busybox"));
    check("readStackFile exposes mtime", typeof read.mtimeMs === "number");

    // containment refusals
    await expectCode("read ../ rejected", await emit("readStackFile", STACK, "../couchdb/compose.yaml"), "traversal");
    await expectCode("absolute path rejected", await emit("readStackFile", STACK, "/etc/passwd"), "absolutePath");
    await expectCode("symlink escape rejected (read)", await emit("readStackFile", STACK, "escape/passwd-like"), "traversal");
    await expectCode("symlink escape rejected (list)", await emit("listStackDir", STACK, "escape"), "traversal");
    await expectCode("write via symlink rejected", await emit("writeStackFile", STACK, "escape/pwned", "x", null), "traversal");
    await expectCode("bad stack name rejected", await emit("listStackDir", "../escape", ""), "invalidStackName");
    const outside = await fsAsync.stat("/tmp/outside-root/pwned").catch(() => null);
    check("nothing written outside root", outside === null);

    // content refusals
    await expectCode("binary rejected", await emit("readStackFile", STACK, "binary.bin"), "binary");
    await expectCode("oversized read rejected", await emit("readStackFile", STACK, "big.yaml"), "tooLarge");
    await expectCode("oversized write rejected", await emit("writeStackFile", STACK, "x.txt", "y".repeat(800 * 1024), null), "tooLarge");

    // write path + conflict detection
    const write1 = asObj(await emit("writeStackFile", STACK, "sub/hello.txt", "hi\n", null));
    check("new file written", write1.ok === true);
    const read2 = asObj(await emit("readStackFile", STACK, "sub/hello.txt"));
    check("written file reads back", String(read2.content) === "hi\n");
    const staleMtime = typeof read2.mtimeMs === "number" ? read2.mtimeMs - 5000 : 0;
    await expectCode("stale mtime rejected", await emit("writeStackFile", STACK, "sub/hello.txt", "clobber\n", staleMtime), "conflict");
    const unsafeguarded = asObj(await emit("writeStackFile", STACK, "sub/hello.txt", "clobber\n", null));
    check("null expected mtime writes anyway (guard opt-in)", unsafeguarded.ok === true);
    const read3 = asObj(await emit("readStackFile", STACK, "sub/hello.txt"));
    check("overwrite took effect", String(read3.content) === "clobber\n");
    await fsAsync.rm(path.join(ROOT, "sub", "hello.txt"), { force: true });

    // Canonical writes behave like saveStack: validation first, refresh after
    const badCompose = asObj(await emit("writeStackFile", STACK, "compose.yaml", "services:\n  ]broken[\n", null));
    check("invalid compose rejected", badCompose.ok === false);
    await expectCode("invalid .env rejected", await emit("writeStackFile", STACK, ".env", "just-a-bare-line", null), "validation");
    const composeRead = asObj(await emit("readStackFile", STACK, "compose.yaml"));
    await expectCode("conflict guard survives validation", await emit("writeStackFile", STACK, "compose.yaml", "services:\n  app:\n    image: busybox\n", 12345), "conflict");
    const goodCompose = asObj(await emit("writeStackFile", STACK, "compose.yaml", "services:\n  app:\n    image: alpine\n", composeRead.mtimeMs ?? null));
    check("valid compose save accepted", goodCompose.ok === true);
    const reread = asObj(await emit("readStackFile", STACK, "compose.yaml"));
    check("compose save persisted", String(reread.content).includes("alpine"));
    const envOk = asObj(await emit("writeStackFile", STACK, ".env", "FOO=bar\n", null));
    check("valid .env accepted", envOk.ok === true);

    // .env is user-managed content: the explorer may delete, create and
    // rename it, unlike the compose identity files.
    const envDelete = asObj(await emit("deleteStackFile", STACK, ".env"));
    check("delete .env allowed", envDelete.ok === true);
    check(".env removed from disk", ! await fsAsync.stat(path.join(ROOT, ".env")).then(() => true, () => false));
    const envCreate = asObj(await emit("createStackFile", STACK, ".env"));
    check("create .env allowed", envCreate.ok === true);
    check(".env created on disk", await fsAsync.stat(path.join(ROOT, ".env")).then(() => true, () => false));
    const envRewrite = asObj(await emit("writeStackFile", STACK, ".env", "FOO=bar\n", null));
    check("write recreated .env accepted", envRewrite.ok === true);

    // CRUD: create / rename / delete with guards
    await expectCode("create refuses reserved compose.yaml", await emit("createStackFile", STACK, "compose.yaml"), "reservedName");
    await expectCode("create refuses reserved docker-compose.yml", await emit("createStackFile", STACK, "docker-compose.yml"), "reservedName");
    await expectCode("create refuses reserved compose.yml", await emit("createStackFile", STACK, "compose.yml"), "reservedName");
    await expectCode("create refuses empty name", await emit("createStackFile", STACK, ""), "invalidName");
    await expectCode("create refuses traversal", await emit("createStackFile", STACK, "../evil"), "traversal");
    const created = asObj(await emit("createStackFile", STACK, "notes/todo.md"));
    check("create nested file ok", created.ok === true);
    check("created file exists on disk", await fsAsync.stat(path.join(ROOT, "notes", "todo.md")).then(() => true, () => false));
    await expectCode("create refuses existing", await emit("createStackFile", STACK, "notes/todo.md"), "exists");

    await expectCode("rename refuses reserved source", await emit("renameStackFile", STACK, "compose.yaml", "backup.yaml"), "reservedName");
    await expectCode("rename refuses reserved target", await emit("renameStackFile", STACK, "notes/todo.md", "compose.yaml"), "reservedName");
    const envGone = asObj(await emit("deleteStackFile", STACK, ".env"));
    check("delete .env before rename", envGone.ok === true);
    const renameToEnv = asObj(await emit("renameStackFile", STACK, "notes/todo.md", ".env"));
    check("rename to .env allowed", renameToEnv.ok === true);
    check(".env renamed on disk", await fsAsync.stat(path.join(ROOT, ".env")).then(() => true, () => false));
    const renameEnvBack = asObj(await emit("renameStackFile", STACK, ".env", "notes/todo.md"));
    check("rename from .env allowed", renameEnvBack.ok === true);
    await expectCode("rename refuses missing source", await emit("renameStackFile", STACK, "nope.md", "ok.md"), "notFound");
    await expectCode("rename refuses existing target", await emit("renameStackFile", STACK, "notes/todo.md", "sub/conf.yml"), "exists");
    const renamed = asObj(await emit("renameStackFile", STACK, "notes/todo.md", "notes/done.md"));
    check("rename ok", renamed.ok === true);
    check("renamed file on disk", await fsAsync.stat(path.join(ROOT, "notes", "done.md")).then(() => true, () => false));
    await expectCode("rename refuses symlink-escaping target", await emit("renameStackFile", STACK, "notes/done.md", "escape/leaked.md"), "traversal");
    check("nothing leaked outside root", ! await fsAsync.stat("/tmp/outside-root/leaked.md").then(() => true, () => false));

    await expectCode("delete refuses reserved compose.yaml", await emit("deleteStackFile", STACK, "compose.yaml"), "reservedName");
    await expectCode("delete refuses missing", await emit("deleteStackFile", STACK, "gone.md"), "notFound");
    await expectCode("delete refuses non-empty folder", await emit("deleteStackFile", STACK, "sub"), "notEmpty");
    await expectCode("delete refuses escaping symlink child", await emit("deleteStackFile", STACK, "escape/passwd-like"), "traversal");
    check("outside file survived delete attempt", await fsAsync.stat("/tmp/outside-root/passwd-like").then(() => true, () => false));
    const deleted = asObj(await emit("deleteStackFile", STACK, "notes/done.md"));
    check("delete file ok", deleted.ok === true);
    const dirDeleted = asObj(await emit("deleteStackFile", STACK, "notes"));
    check("delete empty folder ok", dirDeleted.ok === true);

    console.log(`\nfile-api e2e: ${passed} passed, ${failed} failed`);
    socket.close();
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error("E2E crashed:", e);
    process.exit(1);
});
