import { loadConfig } from "../server/config";
import { Database } from "../server/db/database";
import { AuthSessionRepository, SettingRepository, UserRepository } from "../server/db/repositories";
import { revokeAllSessions, rotateJwtSecret } from "../server/services/session-security";

/** Rotate the JWT signing secret and force every user to sign in again. */
function main(): void {
    const config = loadConfig();
    const database = new Database(config.dataDir);
    database.open();
    try {
        const settingRepo = new SettingRepository(database);
        const userRepo = new UserRepository(database);
        const authSessionRepo = new AuthSessionRepository(database);
        rotateJwtSecret(settingRepo);
        const users = revokeAllSessions(userRepo);
        const sessions = authSessionRepo.revokeAll(new Date().toISOString(), "reset-sessions-script");
        console.log("Revoked " + sessions + " browser session(s).");
        console.log("JWT signing secret rotated and sessions revoked for " + users + " user(s).");
        console.log("Restart impila for the new secret to take effect; every user must sign in again.");
    } finally {
        database.close();
    }
}

try {
    main();
} catch (error) {
    console.error("Failed to reset sessions: " + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
}
