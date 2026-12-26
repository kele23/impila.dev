/**
 * Build the `docker compose` argv used by the stack operations.
 *
 * Environment files are injected immediately after the `compose` subcommand
 * (before the compose verb), global first and stack-level second, matching
 * docker compose precedence: the stack .env overrides ../global.env.
 */
export interface ComposeEnvFiles {
    /** Whether <stacksDir>/global.env exists. */
    globalEnv: boolean;
    /** Whether <stackDir>/.env exists. */
    stackEnv: boolean;
}

/**
 * @param command Compose verb, e.g. "up" or "ps".
 * @param extraOptions Options for the verb, e.g. [ "-d", "--build" ].
 * @param env Which env files must be passed explicitly.
 * @returns Full argv after the docker binary.
 */
export function getComposeCommandArgs(
    command: string,
    extraOptions: string[] = [],
    env: ComposeEnvFiles = {
        globalEnv: false,
        stackEnv: false,
    },
): string[] {
    const options = ["compose", command, ...extraOptions];

    if (env.globalEnv) {
        if (env.stackEnv) {
            options.splice(1, 0, "--env-file", "./.env");
        }
        options.splice(1, 0, "--env-file", "../global.env");
    }

    return options;
}
