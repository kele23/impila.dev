import { callbackError, checkLogin, ValidationError } from "../../util";
import type { RpcHandler } from "../context";
import { Stack } from "../../services/stacks";
import { getDockerNetworkList, getDockerStats } from "../../services/docker";
import { clearStackBackupState } from "../../services/snapshot-jobs";
import { log } from "../../log";
import type { Runtime } from "../../runtime";

async function saveStackOrThrow(
    runtime: Runtime,
    name: unknown,
    composeYAML: unknown,
    composeENV: unknown,
    isAdd: unknown,
): Promise<Stack> {
    // Check types
    if (typeof name !== "string") {
        throw new ValidationError("Name must be a string");
    }
    if (typeof composeYAML !== "string") {
        throw new ValidationError("Compose YAML must be a string");
    }
    if (typeof composeENV !== "string") {
        throw new ValidationError("Compose ENV must be a string");
    }
    if (typeof isAdd !== "boolean") {
        throw new ValidationError("isAdd must be a boolean");
    }

    const stack = new Stack(runtime.stackService, name, composeYAML, composeENV, false);
    await stack.save(isAdd);
    return stack;
}

function notifyStackList(runtime: Runtime, useCache = false) {
    void runtime.sendStackList(useCache).catch((error) => {
        log.error("server", error);
    });
}

const deployStack: RpcHandler = async (ctx, args, reply) => {
    const [name, composeYAML, composeENV, isAdd, buildArg] = args;
    // Backward compatible payloads: older clients send no build flag.
    const build = typeof buildArg === "boolean" ? buildArg : false;

    try {
        checkLogin(ctx.session);
        const stack = await saveStackOrThrow(ctx.runtime, name, composeYAML, composeENV, isAdd);
        await stack.deploy(ctx.session, build);
        notifyStackList(ctx.runtime);
        reply({
            ok: true,
            msg: "Deployed",
            msgi18n: true,
        });
        void stack.joinCombinedTerminal(ctx.session).catch((error) => {
            log.error("server", error);
        });
    } catch (e) {
        // Refresh the stack even when the operation was interrupted:
        // the terminal is gone, so the UI must stop offering "Stop".
        notifyStackList(ctx.runtime);
        callbackError(e, reply);
    }
};

const saveStack: RpcHandler = async (ctx, args, reply) => {
    const [name, composeYAML, composeENV, isAdd] = args;
    try {
        checkLogin(ctx.session);
        await saveStackOrThrow(ctx.runtime, name, composeYAML, composeENV, isAdd);
        reply({
            ok: true,
            msg: "Saved",
            msgi18n: true,
        });
        notifyStackList(ctx.runtime);
    } catch (e) {
        callbackError(e, reply);
    }
};

const deleteStack: RpcHandler = async (ctx, args, reply) => {
    const [name] = args;
    try {
        checkLogin(ctx.session);
        if (typeof name !== "string") {
            throw new ValidationError("Name must be a string");
        }
        const stack = await ctx.runtime.stackService.getStack(name);

        try {
            await stack.delete(ctx.session);
        } catch (e) {
            notifyStackList(ctx.runtime);
            throw e;
        }
        try {
            clearStackBackupState(ctx.runtime, name);
        } catch (error) {
            log.warn(
                "server",
                "Failed to clear backup state for deleted stack: " + (error instanceof Error ? error.message : String(error)),
            );
        }

        notifyStackList(ctx.runtime);
        reply({
            ok: true,
            msg: "Deleted",
            msgi18n: true,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const getStack: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string") {
            throw new ValidationError("Stack name must be a string");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName);

        if (stack.isManagedByDockge) {
            void stack.joinCombinedTerminal(ctx.session).catch((error) => {
                log.error("server", error);
            });
            // A compose operation may still be running from an earlier
            // client: attach so its output keeps streaming here.
            stack.joinOperationTerminal(ctx.session);
        }

        reply({
            ok: true,
            stack: await stack.toJSON(ctx.session.endpoint),
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const getStackOperation: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string") {
            throw new ValidationError("Stack name must be a string");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName, true);

        reply({
            ok: true,
            operation: stack.getOperation(ctx.session.endpoint) ?? null,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const requestStackList: RpcHandler = async (ctx, args, reply) => {
    try {
        checkLogin(ctx.session);
        notifyStackList(ctx.runtime);
        reply({
            ok: true,
            msg: "Updated",
            msgi18n: true,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const startStack: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string") {
            throw new ValidationError("Stack name must be a string");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName);
        await stack.start(ctx.session);
        reply({
            ok: true,
            msg: "Started",
            msgi18n: true,
        });
        notifyStackList(ctx.runtime);

        void stack.joinCombinedTerminal(ctx.session).catch((error) => {
            log.error("server", error);
        });
    } catch (e) {
        notifyStackList(ctx.runtime);
        callbackError(e, reply);
    }
};

const stopStack: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string") {
            throw new ValidationError("Stack name must be a string");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName);
        await stack.stop(ctx.session);
        reply({
            ok: true,
            msg: "Stopped",
            msgi18n: true,
        });
        notifyStackList(ctx.runtime);

        void stack.leaveCombinedTerminal(ctx.session).catch((error) => {
            log.error("server", error);
        });
    } catch (e) {
        notifyStackList(ctx.runtime);
        callbackError(e, reply);
    }
};

const restartStack: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string") {
            throw new ValidationError("Stack name must be a string");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName);
        await stack.restart(ctx.session);
        reply({
            ok: true,
            msg: "Restarted",
            msgi18n: true,
        });
        notifyStackList(ctx.runtime);
    } catch (e) {
        notifyStackList(ctx.runtime);
        callbackError(e, reply);
    }
};

const updateStack: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string") {
            throw new ValidationError("Stack name must be a string");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName);
        await stack.update(ctx.session);
        reply({
            ok: true,
            msg: "Updated",
            msgi18n: true,
        });
        notifyStackList(ctx.runtime);
    } catch (e) {
        notifyStackList(ctx.runtime);
        callbackError(e, reply);
    }
};

const downStack: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string") {
            throw new ValidationError("Stack name must be a string");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName);
        await stack.down(ctx.session);
        reply({
            ok: true,
            msg: "Downed",
            msgi18n: true,
        });
        notifyStackList(ctx.runtime);
    } catch (e) {
        notifyStackList(ctx.runtime);
        callbackError(e, reply);
    }
};

const stopStackOperation: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string") {
            throw new ValidationError("Stack name must be a string");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName, true);

        if (!stack.interruptOperation(ctx.session.endpoint)) {
            throw new ValidationError("No operation is running on this stack.");
        }

        reply({
            ok: true,
            msg: "Stopping...",
            msgi18n: true,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const serviceStatusList: RpcHandler = async (ctx, args, reply) => {
    const [stackName] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string") {
            throw new ValidationError("Stack name must be a string");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName, true);
        const statusList = Object.fromEntries(await stack.getServiceStatusList());
        reply({
            ok: true,
            serviceStatusList: statusList,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const dockerStats: RpcHandler = async (ctx, args, reply) => {
    try {
        checkLogin(ctx.session);
        const stats = await getDockerStats();
        reply({
            ok: true,
            dockerStats: stats,
        });
        notifyStackList(ctx.runtime);
    } catch (e) {
        callbackError(e, reply);
    }
};

const startService: RpcHandler = async (ctx, args, reply) => {
    const [stackName, serviceName] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string" || typeof serviceName !== "string") {
            throw new ValidationError("Stack name and service name must be strings");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName);
        await stack.startService(ctx.session, serviceName);
        void stack.joinCombinedTerminal(ctx.session).catch((error) => {
            log.error("server", error);
        });
        reply({
            ok: true,
            msg: "Service " + serviceName + " started",
        });
        notifyStackList(ctx.runtime);
    } catch (e) {
        callbackError(e, reply);
    }
};

const stopService: RpcHandler = async (ctx, args, reply) => {
    const [stackName, serviceName] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string" || typeof serviceName !== "string") {
            throw new ValidationError("Stack name and service name must be strings");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName);
        await stack.stopService(ctx.session, serviceName);
        reply({
            ok: true,
            msg: "Service " + serviceName + " stopped",
        });
        notifyStackList(ctx.runtime);
    } catch (e) {
        callbackError(e, reply);
    }
};

const restartService: RpcHandler = async (ctx, args, reply) => {
    const [stackName, serviceName] = args;
    try {
        checkLogin(ctx.session);

        if (typeof stackName !== "string" || typeof serviceName !== "string") {
            throw new Error("Invalid stackName or serviceName");
        }

        const stack = await ctx.runtime.stackService.getStack(stackName, true);
        await stack.restartService(ctx.session, serviceName);
        reply({
            ok: true,
            msg: "Service " + serviceName + " restarted",
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

const getDockerNetworkListHandler: RpcHandler = async (ctx, args, reply) => {
    try {
        checkLogin(ctx.session);
        const dockerNetworkList = await getDockerNetworkList();
        reply({
            ok: true,
            dockerNetworkList,
        });
    } catch (e) {
        callbackError(e, reply);
    }
};

export const stackHandlers: Record<string, RpcHandler> = {
    deployStack,
    saveStack,
    deleteStack,
    getStack,
    getStackOperation,
    requestStackList,
    startStack,
    stopStack,
    restartStack,
    updateStack,
    downStack,
    stopStackOperation,
    serviceStatusList,
    dockerStats,
    startService,
    stopService,
    restartService,
    getDockerNetworkList: getDockerNetworkListHandler,
};
