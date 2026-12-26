// Required before @simplewebauthn/server loads its X.509 metadata dependencies.
import "reflect-metadata";
import { definePlugin } from "nitro";
import { applyNitroEnvMapping } from "../config";
import { disposeRuntime, initRuntime } from "../runtime-singleton";

// Must run before Nitro's node-server entry resolves PORT/HOST/TLS and listens.
// Module evaluation of plugins happens before the server starts.
applyNitroEnvMapping();

export default definePlugin((nitroApp) => {
    const runtime = initRuntime();

    nitroApp.hooks.hook("close", async () => {
        disposeRuntime(runtime);
    });
});
