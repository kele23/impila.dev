import * as fs from "node:fs";
import { promises as fsAsync } from "node:fs";
import * as path from "node:path";
import { callbackError, checkLogin, ValidationError } from "../../util";
import type { RpcHandler } from "../context";
import type { ClientSession } from "../session";
import { loginRateLimiter } from "../../rate-limiter";
import { composerizeDockerRun } from "../../services/composerize";
import { log } from "../../log";
import type { LooseObject } from "../../../common/util-common";

const GLOBAL_ENV_PLACEHOLDER = "# VARIABLE=value #comment";

const setup: RpcHandler = async (ctx, args, reply) => {
    const [username, password] = args;
    try {
        await ctx.runtime.auth.setupAdmin(username, password);
        ctx.runtime.needSetup = false;
        reply({
            ok: true,
            msg: "successAdded",
            msgi18n: true,
        });
    } catch (e) {
        if (e instanceof Error) {
            reply({
                ok: false,
                msg: e.message,
            });
        }
    }
};

const login: RpcHandler = async (ctx, args, reply) => {
    const [rawData] = args;
    const runtime = ctx.runtime;
    const session = ctx.session as ClientSession;
    const clientIP = await runtime.getClientIP(session);

    log.info("auth", `Login by username + password. IP=${clientIP}`);

    if (!rawData) {
        return;
    }

    // Login Rate Limit
    if (!(await loginRateLimiter.pass(reply as (err: object) => void))) {
        log.info("auth", `Too many failed requests. IP=${clientIP}`);
        return;
    }

    const data = rawData as LooseObject;
    const user = runtime.auth.login(data.username, data.password);

    if (user) {
        if (user.twofa_status === 0) {
            void runtime.afterLogin(session, user).catch((error) => {
                log.error("server", error);
            });

            log.info("auth", `Successfully logged in user ${data.username}. IP=${clientIP}`);

            reply({
                ok: true,
                token: runtime.auth.createJWT(user, runtime.jwtSecret),
                user: runtime.users.getSessionUser(user.id),
            });
            return;
        }

        if (user.twofa_status === 1 && !data.token) {
            log.info("auth", `2FA token required for user ${data.username}. IP=${clientIP}`);

            reply({
                tokenRequired: true,
            });
            return;
        }

        // Two-factor authentication is not implemented: the legacy code
        // referenced an undeclared `notp` module. Reject tokens cleanly
        // instead of crashing the handler.
        log.warn("auth", `Invalid token provided for user ${data.username}. IP=${clientIP}`);
        reply({
            ok: false,
            msg: "authInvalidToken",
            msgi18n: true,
        });
    } else {
        log.warn("auth", `Incorrect username or password for user ${data.username}. IP=${clientIP}`);

        reply({
            ok: false,
            msg: "authIncorrectCreds",
            msgi18n: true,
        });
    }
};

const loginByToken: RpcHandler = async (ctx, args, reply) => {
    const [token] = args;
    const runtime = ctx.runtime;
    const session = ctx.session as ClientSession;
    const clientIP = await runtime.getClientIP(session);

    log.info("auth", `Login by token. IP=${clientIP}`);

    try {
        const result = runtime.auth.verifyToken(token, runtime.jwtSecret);

        if (result.username) {
            log.info("auth", "Username from JWT: " + result.username);
        }

        if (result.user) {
            log.debug("auth", "afterLogin");
            await runtime.afterLogin(session, result.user);
            log.debug("auth", "afterLogin ok");

            log.info("auth", `Successfully logged in user ${result.user.username}. IP=${clientIP}`);

            reply({
                ok: true,
                user: ctx.runtime.users.getSessionUser(result.user.id),
            });
        } else if (result.reason === "inactive") {
            log.info("auth", `Inactive or deleted user ${result.username ?? ""}. IP=${clientIP}`);

            reply({
                ok: false,
                msg: "authUserInactiveOrDeleted",
                msgi18n: true,
            });
        } else {
            throw new Error(result.message ?? "Invalid token");
        }
    } catch (error) {
        if (!(error instanceof Error)) {
            console.error("Unknown error:", error);
            return;
        }
        log.error("auth", `Invalid token. IP=${clientIP}`);
        if (error.message) {
            log.error("auth", error.message + ` IP=${clientIP}`);
        }
        reply({
            ok: false,
            msg: "authInvalidToken",
            msgi18n: true,
        });
    }
};

const changePassword: RpcHandler = async (ctx, args, reply) => {
    const [rawPassword] = args;
    try {
        checkLogin(ctx.session);
        const password = (rawPassword ?? {}) as LooseObject;

        const user = ctx.runtime.auth.changePassword(ctx.session.userID as number, password.currentPassword, password.newPassword);

        ctx.runtime.disconnectAllSocketClients(user.id, ctx.session.id);

        reply({
            ok: true,
            msg: "Password has been updated successfully.",
        });
    } catch (e) {
        if (e instanceof Error) {
            reply({
                ok: false,
                msg: e.message,
            });
        }
    }
};

const getSettings: RpcHandler = async (ctx, args, reply) => {
    try {
        checkLogin(ctx.session);
        const data = await ctx.runtime.settings.getSettings("general");

        if (fs.existsSync(path.join(ctx.runtime.stacksDir, "global.env"))) {
            data.globalENV = fs.readFileSync(path.join(ctx.runtime.stacksDir, "global.env"), "utf-8");
        } else {
            data.globalENV = GLOBAL_ENV_PLACEHOLDER;
        }

        reply({
            ok: true,
            data,
        });
    } catch (e) {
        if (e instanceof Error) {
            reply({
                ok: false,
                msg: e.message,
            });
        }
    }
};

const getConsoleAuditLog: RpcHandler = async (ctx, args, reply) => {
    const [limit, offset] = args;
    try {
        checkLogin(ctx.session);

        const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
        const safeOffset = Math.max(Number(offset) || 0, 0);
        const page = await ctx.runtime.consoleAudit.list(safeLimit, safeOffset);

        reply({
            ok: true,
            list: page.list,
            total: page.total,
        });
    } catch (e) {
        if (e instanceof Error) {
            reply({
                ok: false,
                msg: e.message,
            });
        }
    }
};

const setSettings: RpcHandler = async (ctx, args, reply) => {
    const [rawData, currentPassword] = args;
    try {
        checkLogin(ctx.session);
        const data = rawData as LooseObject;
        const runtime = ctx.runtime;
        const session = ctx.session as ClientSession;

        // If currently is disabled auth, don't need to check
        // Disabled Auth + Want to Disable Auth => No Check
        // Disabled Auth + Want to Enable Auth => No Check
        // Enabled Auth + Want to Disable Auth => Check!!
        // Enabled Auth + Want to Enable Auth => No Check
        const currentDisabledAuth = await runtime.settings.get("disableAuth");
        if (!currentDisabledAuth && data.disableAuth) {
            runtime.auth.verifyCurrentPassword(session.userID as number, currentPassword);
        }

        // Handle global.env
        const envPath = path.join(runtime.stacksDir, "global.env");
        if (data.globalENV && data.globalENV !== GLOBAL_ENV_PLACEHOLDER) {
            await fsAsync.writeFile(envPath, data.globalENV);
        } else {
            await fsAsync.rm(envPath, {
                recursive: true,
                force: true,
            });
        }
        delete data.globalENV;

        await runtime.settings.setSettings("general", data);

        reply({
            ok: true,
            msg: "Saved",
        });

        void runtime.sendInfo(session).catch((error) => {
            log.error("server", error);
        });
    } catch (e) {
        if (e instanceof Error) {
            reply({
                ok: false,
                msg: e.message,
            });
        }
    }
};

const disconnectOtherSocketClients: RpcHandler = async (ctx) => {
    try {
        checkLogin(ctx.session);
        ctx.runtime.disconnectAllSocketClients(ctx.session.userID, ctx.session.id);
    } catch (e) {
        if (e instanceof Error) {
            log.warn("disconnectOtherSocketClients", e.message);
        }
    }
};

const composerize: RpcHandler = async (ctx, args, reply) => {
    const [dockerRunCommand] = args;
    try {
        checkLogin(ctx.session);

        if (typeof dockerRunCommand !== "string") {
            throw new ValidationError("dockerRunCommand must be a string");
        }

        const composeTemplate = composerizeDockerRun(dockerRunCommand);

        reply({
            ok: true,
            composeTemplate,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

export const mainHandlers: Record<string, RpcHandler> = {
    setup,
    login,
    loginByToken,
    changePassword,
    getSettings,
    setSettings,
    getConsoleAuditLog,
    disconnectOtherSocketClients,
    composerize,
};
