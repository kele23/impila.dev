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
 * @param composeFiles Explicit compose files (main, user override, generated
 * logging override). Empty leaves compose's default file discovery untouched.
 * @returns Full argv after the docker binary.
 */
export function getComposeCommandArgs(
    command: string,
    extraOptions: string[] = [],
    env: ComposeEnvFiles = {
        globalEnv: false,
        stackEnv: false,
    },
    composeFiles: string[] = [],
): string[] {
    const options = ["compose"];

    for (const file of composeFiles) {
        options.push("-f", file);
    }

    if (env.globalEnv) {
        options.push("--env-file", "../global.env");
        if (env.stackEnv) {
            options.push("--env-file", "./.env");
        }
    }

    options.push(command, ...extraOptions);

    return options;
}
