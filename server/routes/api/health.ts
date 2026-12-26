import { defineHandler } from "nitro/h3";

/** Liveness endpoint for the Docker healthcheck and the server UI. */
export default defineHandler(() => ({
    ok: true,
    name: "impila",
    uptime: process.uptime(),
}));
