import readline from "node:readline";
import { loadConfig } from "../server/config";
import { Database } from "../server/db/database";
import {
    AuthSessionRepository,
    RecoveryCodeRepository,
    SettingRepository,
    UserRepository,
    WebAuthnCredentialRepository,
} from "../server/db/repositories";
import { generatePasswordHash } from "../server/password-hash";
import { rotateJwtSecret } from "../server/services/session-security";
import { assertStrongPassword } from "../server/services/auth";
import { log } from "../server/log";

console.log("== impila Reset Password Tool ==");

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
});

const config = loadConfig();
const database = new Database(config.dataDir);
const userRepo = new UserRepository(database);
const settingRepo = new SettingRepository(database);
const credentialRepo = new WebAuthnCredentialRepository(database);
const recoveryCodeRepo = new RecoveryCodeRepository(database);
const authSessionRepo = new AuthSessionRepository(database);

export const main = async () => {
    console.log("Connecting the database");
    try {
        database.open();
    } catch (e) {
        if (e instanceof Error) {
            log.error("server", "Failed to connect to your database: " + e.message);
        }
        process.exit(1);
    }

    try {
        // No need to actually reset the password for testing, just make sure no connection problem. It is ok for now.
        if (!process.env.TEST_BACKEND) {
            const user = userRepo.findFirst();
            if (!user) {
                throw new Error("user not found, have you installed?");
            }

            console.log("Found user: " + user.username);

            while (true) {
                const password = await question("New Password: ");
                const confirmPassword = await question("Confirm New Password: ");

                if (password === confirmPassword) {
                    userRepo.updatePassword(user.id, generatePasswordHash(assertStrongPassword(password)));
                    userRepo.setPasswordLoginEnabled(user.id, true);
                    userRepo.bumpAuthVersion(user.id);
                    authSessionRepo.revokeAllForUser(user.id, new Date().toISOString(), "reset-password-script");
                    // A forgotten passkey must not survive a break-glass password reset.
                    credentialRepo.deleteByUser(user.id);
                    recoveryCodeRepo.deleteByUser(user.id);

                    // Reset all sessions by resetting the jwt secret
                    resetJwtSecret();

                    console.log("Password reset successfully.");

                    // Disconnect all other socket clients of the user
                    await disconnectAllSocketClients(user.username, password);

                    break;
                } else {
                    console.log("Passwords do not match, please try again.");
                }
            }
        }
    } catch (e) {
        if (e instanceof Error) {
            console.error("Error: " + e.message);
        }
    }

    database.close();
    rl.close();

    console.log("Finished.");
};

function resetJwtSecret() {
    rotateJwtSecret(settingRepo);
}

/**
 * Ask question of user
 * @param question Question to ask
 * @returns Users response
 */
function question(promptText: string): Promise<string> {
    return new Promise((resolve) => {
        rl.question(promptText, (answer) => {
            resolve(answer);
        });
    });
}

function getLocalWebSocketURL(): string {
    const protocol = config.sslKey && config.sslCert ? "wss" : "ws";
    let host = config.hostname || "localhost";
    if (host === "0.0.0.0" || host === "::") {
        host = "127.0.0.1";
    }
    return `${protocol}://${host}:${config.port}/ws`;
}

function disconnectAllSocketClients(username: string, password: string): Promise<void> {
    return new Promise((resolve) => {
        const url = getLocalWebSocketURL();

        console.log("Connecting to " + url + " to disconnect all other socket clients");

        let settled = false;
        let ws: WebSocket | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const finish = () => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
            }
            try {
                ws?.close();
            } catch {
                // ignore
            }
            resolve();
        };

        try {
            ws = new WebSocket(url);
        } catch {
            console.warn("Failed to connect to " + url);
            console.warn("Please restart the server to disconnect all sessions manually.");
            resolve();
            return;
        }

        timer = setTimeout(() => {
            console.warn("Failed to connect to " + url);
            console.warn("Please restart the server to disconnect all sessions manually.");
            finish();
        }, 5000);

        ws.addEventListener("open", () => {
            ws?.send(
                JSON.stringify({
                    t: "call",
                    id: 1,
                    event: "login",
                    args: [{ username, password }],
                }),
            );
        });

        ws.addEventListener("message", (event) => {
            let frame: { t?: string; id?: number; args?: Array<Record<string, unknown>> };
            try {
                frame = JSON.parse(String(event.data));
            } catch {
                return;
            }
            if (frame.t !== "ack" || frame.id !== 1) {
                return;
            }
            const res = frame.args?.[0];
            if (res?.ok) {
                console.log("Logged in.");
                ws?.send(
                    JSON.stringify({
                        t: "call",
                        id: 2,
                        event: "disconnectOtherSocketClients",
                        args: [],
                    }),
                );
            } else {
                console.warn("Login failed.");
                console.warn("Please restart the server to disconnect all sessions.");
            }
            finish();
        });

        ws.addEventListener("error", () => {
            console.warn("Failed to connect to " + url);
            console.warn("Please restart the server to disconnect all sessions manually.");
            finish();
        });

        ws.addEventListener("close", () => {
            finish();
        });
    });
}

if (!process.env.TEST_BACKEND) {
    main();
}
