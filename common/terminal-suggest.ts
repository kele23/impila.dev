import type { BaseRes } from "./util-common";

/** Longest command line accepted for completion queries; longer lines fall back to the shell. */
export const TERMINAL_SUGGEST_MAX_LINE_LENGTH = 4096;
/** Hard cap on returned suggestions, independent of source. */
export const TERMINAL_SUGGEST_MAX_SUGGESTIONS = 50;
export const TERMINAL_SUGGEST_MAX_VALUE_LENGTH = 200;
export const TERMINAL_SUGGEST_MAX_LABEL_LENGTH = 120;
export const TERMINAL_SUGGEST_MAX_DESCRIPTION_LENGTH = 160;

export type TerminalSuggestionKind = "command" | "subcommand" | "flag" | "stack" | "service" | "path" | "value";
export type TerminalSuggestSource = "dockge" | "docker" | "none";

export interface TerminalSuggestion {
    /** Raw text inserted in place of [start, end). Always a shell-safe token. */
    value: string;
    label: string;
    kind: TerminalSuggestionKind;
    description?: string;
}

export interface TerminalSuggestResponse extends BaseRes {
    ok: boolean;
    suggestions: TerminalSuggestion[];
    /** UTF-16 offsets in the submitted line that a selected suggestion replaces. */
    start: number;
    end: number;
    /** True when the client should forward Tab to the shell instead of inserting a suggestion. */
    fallback: boolean;
    source: TerminalSuggestSource;
}

export interface TerminalSuggestKnowledge {
    /** Visible stack names under the stacks directory. */
    stacks: string[];
    /** Compose file paths relative to the stacks directory root (for -f/--file). */
    composeFiles: string[];
    /** Service names of the effective stack (explicit -f or cwd stack). */
    services: string[];
    /** Effective stack name for descriptions, when one is known. */
    stackName?: string;
    /** True for the host shell console (MainTerminal), false for container shells. */
    hostShell: boolean;
    /** True only when the host shell cwd is the stacks directory root. */
    stacksRootCwd: boolean;
}

export interface TerminalToken {
    type: "word" | "operator";
    raw: string;
    /** Unquoted/unescaped value for words; the operator text for operators. */
    value: string;
    start: number;
    end: number;
    /** Range of the word content (excludes a single wrapping quote pair). */
    contentStart: number;
    contentEnd: number;
    closed: boolean;
}

export type TerminalContextKind = "command" | "cd" | "docker" | "compose" | "none";

export interface TerminalContext {
    kind: TerminalContextKind;
    /** Current token prefix matched against suggestions (value after '=' for --opt=value). */
    prefix: string;
    /** Replacement range in the original line. */
    start: number;
    end: number;
    command?: string;
    subcommand?: string;
    positionals: string[];
    /** Set when the current token is the value of this option. */
    expectingValueOf?: string;
    /** True when expectingValueOf is -f/--file. */
    fileValue: boolean;
    /** True when flags (tokens starting with '-') should be suggested. */
    flagPosition: boolean;
    /** Values of -f/--file already present before the current token. */
    composeFiles: string[];
    /** Arguments for `docker __complete` (without the leading __complete). */
    dockerArgs: string[];
    /** True when the parser met unknown options and cannot safely classify this token. */
    ambiguous: boolean;
}

export interface TerminalLineAnalysis {
    line: string;
    cursor: number;
    tokens: TerminalToken[];
    context: TerminalContext;
}

export interface TerminalOptionSpec {
    name: string;
    description: string;
    /** True when the option consumes the following token (or a --opt=value value). */
    value?: boolean;
}

export interface ComposeCommandSpec {
    name: string;
    description: string;
    flags: TerminalOptionSpec[];
    /** "all": service names for any positional; "first": only the first positional; "none": no service names. */
    services: "all" | "first" | "none";
}

function opt(name: string, description: string, value = false): TerminalOptionSpec {
    return value ? { name, description, value: true } : { name, description };
}

export const COMPOSE_GLOBAL_OPTIONS: TerminalOptionSpec[] = [
    opt("-f", "Specify an alternate compose file", true),
    opt("--file", "Specify an alternate compose file", true),
    opt("-p", "Specify project name", true),
    opt("--project-name", "Specify project name", true),
    opt("--env-file", "Specify an alternate environment file", true),
    opt("--profile", "Specify a profile to enable", true),
    opt("--project-directory", "Specify an alternate working directory", true),
    opt("--ansi", "Control when to print ANSI control characters", true),
    opt("--progress", "Set type of progress output", true),
    opt("--parallel", "Control max parallelism", true),
    opt("--compatibility", "Run in Compose v1 compatibility mode"),
    opt("--dry-run", "Execute command in dry run mode"),
    opt("--verbose", "Enable verbose output"),
    opt("--help", "Show help"),
];

const UP_FLAGS: TerminalOptionSpec[] = [
    opt("-d", "Detached mode: run containers in the background"),
    opt("--detach", "Detached mode: run containers in the background"),
    opt("--build", "Build images before starting containers"),
    opt("--no-build", "Don't build an image, even if it's missing"),
    opt("--force-recreate", "Recreate containers even if their configuration hasn't changed"),
    opt("--no-recreate", "If containers already exist, don't recreate them"),
    opt("--no-deps", "Don't start linked services"),
    opt("--remove-orphans", "Remove containers for services not defined in the Compose file"),
    opt("--scale", "Scale SERVICE to NUM instances", true),
    opt("--pull", "Pull image before running (always, missing, never)", true),
    opt("--wait", "Don't return until services are running or healthy"),
    opt("--wait-timeout", "Maximum wait duration in seconds", true),
    opt("--abort-on-container-exit", "Stop all containers if any container was stopped"),
    opt("--exit-code-from", "Return the exit code of the selected service container", true),
    opt("--always-recreate-deps", "Recreate dependent containers"),
    opt("--attach", "Restrict attaching to the specified services", true),
    opt("--no-attach", "Do not attach to the specified services", true),
    opt("--quiet-pull", "Pull without printing progress information"),
    opt("--no-color", "Produce monochrome output"),
    opt("--no-log-prefix", "Don't print prefix in logs"),
];

const DOWN_FLAGS: TerminalOptionSpec[] = [
    opt("--remove-orphans", "Remove containers for services not defined in the Compose file"),
    opt("-v", "Remove named volumes declared in the volumes section"),
    opt("--volumes", "Remove named volumes declared in the volumes section"),
    opt("--rmi", "Remove images used by services (all or local)", true),
    opt("--timeout", "Shutdown timeout in seconds", true),
    opt("-t", "Shutdown timeout in seconds", true),
    opt("--no-color", "Produce monochrome output"),
];

const PS_FLAGS: TerminalOptionSpec[] = [
    opt("-a", "Show all stopped containers"),
    opt("--all", "Show all stopped containers"),
    opt("--services", "Display services"),
    opt("--status", "Filter services by status", true),
    opt("--filter", "Filter services by a property", true),
    opt("-q", "Only display IDs"),
    opt("--quiet", "Only display IDs"),
    opt("--format", "Format output", true),
];

const LOGS_FLAGS: TerminalOptionSpec[] = [
    opt("-f", "Follow log output"),
    opt("--follow", "Follow log output"),
    opt("--tail", "Number of lines to show from the end of the logs", true),
    opt("-t", "Show timestamps"),
    opt("--timestamps", "Show timestamps"),
    opt("--since", "Show logs since timestamp", true),
    opt("--until", "Show logs before timestamp", true),
    opt("-n", "Number of lines to show from the end of the logs", true),
    opt("--no-color", "Produce monochrome output"),
    opt("--no-log-prefix", "Don't print prefix in logs"),
];

const EXEC_FLAGS: TerminalOptionSpec[] = [
    opt("-d", "Detached mode: run command in the background"),
    opt("--detach", "Detached mode: run command in the background"),
    opt("--privileged", "Give extended privileges to the process"),
    opt("-u", "Run the command as this user", true),
    opt("--user", "Run the command as this user", true),
    opt("-T", "Disable pseudo-TTY allocation"),
    opt("--no-TTY", "Disable pseudo-TTY allocation"),
    opt("-e", "Set environment variable", true),
    opt("--env", "Set environment variable", true),
    opt("-w", "Path to workdir directory for this command", true),
    opt("--workdir", "Path to workdir directory for this command", true),
    opt("--index", "Index of the container if service has multiple replicas", true),
];

const RUN_FLAGS: TerminalOptionSpec[] = [
    opt("-d", "Run container in background"),
    opt("--detach", "Run container in background"),
    opt("--rm", "Automatically remove the container when it exits"),
    opt("--name", "Assign a custom name to the created container", true),
    opt("-u", "Run as specified username or uid", true),
    opt("--user", "Run as specified username or uid", true),
    opt("-e", "Set environment variable", true),
    opt("--env", "Set environment variable", true),
    opt("-v", "Bind mount a volume", true),
    opt("--volume", "Bind mount a volume", true),
    opt("-p", "Publish a container's port(s) to the host", true),
    opt("--publish", "Publish a container's port(s) to the host", true),
    opt("-w", "Working directory inside the container", true),
    opt("--workdir", "Working directory inside the container", true),
    opt("-T", "Disable pseudo-TTY allocation"),
    opt("--no-TTY", "Disable pseudo-TTY allocation"),
    opt("--service-ports", "Run command with the service's ports enabled"),
    opt("--use-aliases", "Use the service's network useAliases"),
    opt("--entrypoint", "Override the entrypoint of the image", true),
    opt("-l", "Add or override a label", true),
    opt("--label", "Add or override a label", true),
    opt("--build", "Build image before starting container"),
    opt("--no-deps", "Don't start linked services"),
    opt("--pull", "Pull image before running (always, missing, never)", true),
    opt("--cap-add", "Add Linux capabilities", true),
    opt("--cap-drop", "Drop Linux capabilities", true),
    opt("--no-color", "Produce monochrome output"),
];

const START_FLAGS: TerminalOptionSpec[] = [
    opt("--wait", "Wait for services to be running or healthy"),
    opt("--wait-timeout", "Maximum wait duration in seconds", true),
];

const STOP_FLAGS: TerminalOptionSpec[] = [
    opt("--timeout", "Shutdown timeout in seconds", true),
    opt("-t", "Shutdown timeout in seconds", true),
];

const RESTART_FLAGS: TerminalOptionSpec[] = [
    opt("--timeout", "Shutdown timeout in seconds", true),
    opt("-t", "Shutdown timeout in seconds", true),
    opt("--no-deps", "Don't restart dependent services"),
    opt("--wait", "Wait for services to be running or healthy"),
    opt("--wait-timeout", "Maximum wait duration in seconds", true),
];

const BUILD_FLAGS: TerminalOptionSpec[] = [
    opt("--no-cache", "Do not use cache when building the image"),
    opt("--pull", "Always attempt to pull a newer version of the image"),
    opt("--progress", "Set type of progress output", true),
    opt("--build-arg", "Set build-time variables for services", true),
    opt("-q", "Don't print anything to STDOUT"),
    opt("--quiet", "Don't print anything to STDOUT"),
    opt("--with-dependencies", "Also build dependencies"),
    opt("--ssh", "Set SSH authentications used when building service images", true),
    opt("--no-rm", "Do not remove intermediate containers after a successful build"),
];

const PULL_FLAGS: TerminalOptionSpec[] = [
    opt("--ignore-buildable", "Ignore images that can be built"),
    opt("--ignore-pull-failures", "Pull what it can and ignores images with pull failures"),
    opt("--include-deps", "Also pull services declared as dependencies"),
    opt("--policy", "Apply pull policy (missing, always, never)", true),
    opt("-q", "Pull without printing progress information"),
    opt("--quiet", "Pull without printing progress information"),
];

const PUSH_FLAGS: TerminalOptionSpec[] = [
    opt("--ignore-push-failures", "Push what it can and ignores images with push failures"),
    opt("--include-deps", "Also push services declared as dependencies"),
    opt("-q", "Push without printing progress information"),
    opt("--quiet", "Push without printing progress information"),
];

const CONFIG_FLAGS: TerminalOptionSpec[] = [
    opt("--services", "Print the service names, one per line"),
    opt("--volumes", "Print the volume names, one per line"),
    opt("--profiles", "Print the profile names, one per line"),
    opt("--images", "Print the image names, one per line"),
    opt("--hash", "Print the service config hash", true),
    opt("--format", "Format output", true),
    opt("-q", "Only validate the configuration, don't print anything"),
    opt("--quiet", "Only validate the configuration, don't print anything"),
    opt("--no-interpolate", "Don't interpolate environment variables"),
    opt("--no-normalize", "Don't normalize compose model"),
    opt("--resolve-image-digests", "Pin image tags to digests"),
    opt("--no-consistency", "Don't check model consistency"),
    opt("--variables", "Print the model's variables"),
    opt("--environment", "Print environment used for interpolation"),
    opt("--models", "Print the model names, one per line"),
    opt("--networks", "Print the network names, one per line"),
];

const CREATE_FLAGS: TerminalOptionSpec[] = [
    ...UP_FLAGS.filter((spec) => spec.name !== "-d" && spec.name !== "--detach"),
    opt("--no-build", "Don't build an image, even if it's missing"),
];

const RM_FLAGS: TerminalOptionSpec[] = [
    opt("-f", "Don't ask to confirm removal"),
    opt("--force", "Don't ask to confirm removal"),
    opt("-s", "Stop the containers, if required, before removing"),
    opt("--stop", "Stop the containers, if required, before removing"),
    opt("-v", "Remove any anonymous volumes attached to containers"),
    opt("--volumes", "Remove any anonymous volumes attached to containers"),
];

const KILL_FLAGS: TerminalOptionSpec[] = [
    opt("-s", "Signal to send to the container", true),
    opt("--signal", "Signal to send to the container", true),
];

const PORT_FLAGS: TerminalOptionSpec[] = [
    opt("--protocol", "Protocol to use (tcp or udp)", true),
    opt("--index", "Index of the container if service has multiple replicas", true),
];

const IMAGES_FLAGS: TerminalOptionSpec[] = [
    opt("-q", "Only display IDs"),
    opt("--quiet", "Only display IDs"),
    opt("--format", "Format output", true),
];

const EVENTS_FLAGS: TerminalOptionSpec[] = [
    opt("--json", "Output events as a stream of json objects"),
    opt("--since", "Show all events created since timestamp", true),
    opt("--until", "Stream events until timestamp", true),
];

const WAIT_FLAGS: TerminalOptionSpec[] = [
    opt("--down-project", "Drops project when the first container stops"),
    opt("--strict", "Return exit code of a failed service"),
];

const STATS_FLAGS: TerminalOptionSpec[] = [
    opt("-a", "Show all containers"),
    opt("--all", "Show all containers"),
    opt("--format", "Format output", true),
    opt("--no-stream", "Disable streaming stats and only pull the first result"),
    opt("--no-trunc", "Don't truncate output"),
];

const WATCH_FLAGS: TerminalOptionSpec[] = [
    opt("--no-up", "Do not build and start containers"),
    opt("--quiet", "Hide build output"),
    opt("--prune", "Prune build output"),
    opt("--interval", "Watch interval in seconds", true),
    opt("--all", "Watch all services"),
];

export const COMPOSE_COMMANDS: ComposeCommandSpec[] = [
    { name: "up", description: "Create and start containers", flags: UP_FLAGS, services: "all" },
    { name: "down", description: "Stop and remove containers and networks", flags: DOWN_FLAGS, services: "all" },
    { name: "ps", description: "List containers", flags: PS_FLAGS, services: "all" },
    { name: "logs", description: "View output from containers", flags: LOGS_FLAGS, services: "all" },
    { name: "exec", description: "Execute a command in a running container", flags: EXEC_FLAGS, services: "first" },
    { name: "run", description: "Run a one-off command on a service", flags: RUN_FLAGS, services: "first" },
    { name: "start", description: "Start services", flags: START_FLAGS, services: "all" },
    { name: "stop", description: "Stop services", flags: STOP_FLAGS, services: "all" },
    { name: "restart", description: "Restart service containers", flags: RESTART_FLAGS, services: "all" },
    { name: "build", description: "Build or rebuild services", flags: BUILD_FLAGS, services: "all" },
    { name: "pull", description: "Pull service images", flags: PULL_FLAGS, services: "all" },
    { name: "push", description: "Push service images", flags: PUSH_FLAGS, services: "all" },
    { name: "config", description: "Validate and view the Compose file", flags: CONFIG_FLAGS, services: "none" },
    { name: "create", description: "Create services", flags: CREATE_FLAGS, services: "all" },
    { name: "rm", description: "Remove stopped containers", flags: RM_FLAGS, services: "all" },
    { name: "kill", description: "Force stop service containers", flags: KILL_FLAGS, services: "all" },
    { name: "pause", description: "Pause services", flags: [], services: "all" },
    { name: "unpause", description: "Unpause services", flags: [], services: "all" },
    { name: "port", description: "Print the public port for a port binding", flags: PORT_FLAGS, services: "all" },
    { name: "top", description: "Display the running processes", flags: [], services: "all" },
    { name: "images", description: "List images used by the created containers", flags: IMAGES_FLAGS, services: "all" },
    { name: "events", description: "Receive real time events from containers", flags: EVENTS_FLAGS, services: "all" },
    { name: "wait", description: "Block until containers of all services stop", flags: WAIT_FLAGS, services: "all" },
    { name: "stats", description: "Display a live stream of container resource usage", flags: STATS_FLAGS, services: "all" },
    { name: "watch", description: "Watch build context and rebuild or refresh containers", flags: WATCH_FLAGS, services: "all" },
    {
        name: "ls",
        description: "List running compose projects",
        flags: [
            opt("-a", "Show all stopped Compose projects"),
            opt("--all", "Show all stopped Compose projects"),
            opt("-q", "Only display IDs"),
            opt("--quiet", "Only display IDs"),
        ],
        services: "none",
    },
    { name: "cp", description: "Copy files/folders between a service container and the local filesystem", flags: [], services: "none" },
    { name: "scale", description: "Scale services", flags: [], services: "none" },
    {
        name: "version",
        description: "Show the Docker Compose version information",
        flags: [opt("--short", "Shows only the version number")],
        services: "none",
    },
];

export const DOCKER_GLOBAL_OPTIONS: TerminalOptionSpec[] = [
    opt("-H", "Daemon socket to connect to", true),
    opt("--host", "Daemon socket to connect to", true),
    opt("-c", "Name of the context to use", true),
    opt("--context", "Name of the context to use", true),
    opt("--config", "Location of client config files", true),
    opt("-D", "Enable debug mode"),
    opt("--debug", "Enable debug mode"),
    opt("-l", "Set the logging level", true),
    opt("--log-level", "Set the logging level", true),
    opt("--tls", "Use TLS; implied by --tlsverify"),
    opt("--tlscacert", "Trust certs signed only by this CA", true),
    opt("--tlscert", "Path to TLS certificate file", true),
    opt("--tlskey", "Path to TLS key file", true),
    opt("--tlsverify", "Use TLS and verify the remote"),
    opt("-v", "Print version information and quit"),
    opt("--version", "Print version information and quit"),
    opt("--help", "Show help"),
];

export const DOCKER_COMMANDS: TerminalOptionSpec[] = [
    opt("attach", "Attach local standard input, output, and error streams to a running container"),
    opt("build", "Build an image from a Dockerfile"),
    opt("commit", "Create a new image from a container's changes"),
    opt("compose", "Define and run multi-container applications with Docker"),
    opt("container", "Manage containers"),
    opt("context", "Manage contexts"),
    opt("cp", "Copy files/folders between a container and the local filesystem"),
    opt("create", "Create a new container"),
    opt("diff", "Inspect changes to files or directories on a container's filesystem"),
    opt("events", "Get real time events from the server"),
    opt("exec", "Execute a command in a running container"),
    opt("export", "Export a container's filesystem as a tar archive"),
    opt("image", "Manage images"),
    opt("images", "List images"),
    opt("import", "Import the contents from a tarball to create a filesystem image"),
    opt("info", "Display system-wide information"),
    opt("inspect", "Return low-level information on Docker objects"),
    opt("kill", "Kill one or more running containers"),
    opt("load", "Load an image from a tar archive or STDIN"),
    opt("login", "Authenticate to a registry"),
    opt("logout", "Log out from a registry"),
    opt("logs", "Fetch the logs of a container"),
    opt("network", "Manage networks"),
    opt("pause", "Pause all processes within one or more containers"),
    opt("plugin", "Manage plugins"),
    opt("port", "List port mappings or a specific mapping for the container"),
    opt("ps", "List containers"),
    opt("pull", "Download an image from a registry"),
    opt("push", "Upload an image to a registry"),
    opt("rename", "Rename a container"),
    opt("restart", "Restart one or more containers"),
    opt("rm", "Remove one or more containers"),
    opt("rmi", "Remove one or more images"),
    opt("run", "Create and run a new container from an image"),
    opt("save", "Save one or more images to a tar archive"),
    opt("search", "Search Docker Hub for images"),
    opt("start", "Start one or more stopped containers"),
    opt("stats", "Display a live stream of container resource usage statistics"),
    opt("stop", "Stop one or more running containers"),
    opt("system", "Manage Docker"),
    opt("tag", "Create a tag TARGET_IMAGE that refers to SOURCE_IMAGE"),
    opt("top", "Display the running processes of a container"),
    opt("unpause", "Unpause all processes within one or more containers"),
    opt("update", "Update configuration of one or more containers"),
    opt("version", "Show the Docker version information"),
    opt("volume", "Manage volumes"),
    opt("wait", "Block until one or more containers stop, then print their exit codes"),
];

const TOP_LEVEL_COMMANDS: TerminalOptionSpec[] = [
    opt("docker", "Docker CLI"),
    opt("docker-compose", "Docker Compose CLI"),
    opt("dc", "Alias for docker compose"),
    opt("cd", "Change directory"),
];

const COMPOSE_FILE_OPTIONS = new Set(["-f", "--file"]);

function addSpecs(target: Set<string>, valueTarget: Set<string>, specs: TerminalOptionSpec[]) {
    for (const spec of specs) {
        target.add(spec.name);
        if (spec.value) {
            valueTarget.add(spec.name);
        }
    }
}

const COMPOSE_KNOWN_OPTIONS = new Set<string>();
const COMPOSE_VALUE_OPTIONS = new Set<string>();
addSpecs(COMPOSE_KNOWN_OPTIONS, COMPOSE_VALUE_OPTIONS, COMPOSE_GLOBAL_OPTIONS);
for (const command of COMPOSE_COMMANDS) {
    addSpecs(COMPOSE_KNOWN_OPTIONS, COMPOSE_VALUE_OPTIONS, command.flags);
}

const DOCKER_KNOWN_OPTIONS = new Set<string>();
const DOCKER_VALUE_OPTIONS = new Set<string>();
addSpecs(DOCKER_KNOWN_OPTIONS, DOCKER_VALUE_OPTIONS, DOCKER_GLOBAL_OPTIONS);

/** Empty fallback response for a cursor offset (no suggestions, forward Tab to the shell). */
export function emptyTerminalSuggestResponse(start: number, end = start): TerminalSuggestResponse {
    return {
        ok: true,
        suggestions: [],
        start,
        end,
        fallback: true,
        source: "none",
    };
}

function isWhitespace(ch: string): boolean {
    return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isWordDelimiter(ch: string): boolean {
    return isWhitespace(ch) || ch === "|" || ch === "&" || ch === ";" || ch === "(" || ch === ")" || ch === "<" || ch === ">";
}

function matchOperator(line: string, index: number): string | undefined {
    const rest = line.slice(index);
    const match = /^(?:[0-9]*)(&>>|&>|>>|<<|>|<|\|\||&&|\||&|;|\(|\))/.exec(rest);
    if (!match) {
        return undefined;
    }
    return match[0];
}

function readWord(line: string, start: number): { token: TerminalToken; next: number } {
    let i = start;
    let value = "";
    let quote: "'" | '"' | null = null;
    const firstCharIsQuote = line[i] === "'" || line[i] === '"';
    let quoteWrapsWholeToken = firstCharIsQuote;
    let singleQuoted = false;

    while (i < line.length) {
        const ch = line[i];
        if (quote === null) {
            if (isWordDelimiter(ch)) {
                break;
            }
            if (ch === "\\") {
                if (i + 1 < line.length) {
                    value += line[i + 1];
                    i += 2;
                } else {
                    i += 1;
                }
                continue;
            }
            if (ch === "'" || ch === '"') {
                quote = ch;
                i += 1;
                continue;
            }
            value += ch;
            i += 1;
            continue;
        }
        if (quote === "'") {
            if (ch === "'") {
                quote = null;
                i += 1;
                if (i >= line.length || isWordDelimiter(line[i])) {
                    if (quoteWrapsWholeToken) {
                        singleQuoted = true;
                    }
                } else {
                    quoteWrapsWholeToken = false;
                }
                continue;
            }
            value += ch;
            i += 1;
            continue;
        }
        if (ch === '"') {
            quote = null;
            i += 1;
            if (i >= line.length || isWordDelimiter(line[i])) {
                if (quoteWrapsWholeToken) {
                    singleQuoted = true;
                }
            } else {
                quoteWrapsWholeToken = false;
            }
            continue;
        }
        if (ch === "\\" && i + 1 < line.length) {
            const next = line[i + 1];
            if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
                value += next;
            } else {
                value += "\\" + next;
            }
            i += 2;
            continue;
        }
        value += ch;
        i += 1;
    }

    const closed = quote === null;
    let contentStart = start;
    let contentEnd = i;
    if (firstCharIsQuote) {
        if (singleQuoted) {
            contentStart = start + 1;
            contentEnd = i - 1;
        } else if (!closed) {
            contentStart = start + 1;
            contentEnd = i;
        }
    }

    return {
        token: {
            type: "word",
            raw: line.slice(start, i),
            value,
            start,
            end: i,
            contentStart,
            contentEnd,
            closed,
        },
        next: i,
    };
}

/** Tokenize a partial shell line, keeping operators as separate tokens. */
export function tokenizeTerminalLine(line: string): TerminalToken[] {
    const tokens: TerminalToken[] = [];
    let i = 0;
    while (i < line.length) {
        const ch = line[i];
        if (isWhitespace(ch)) {
            i += 1;
            continue;
        }
        const operator = matchOperator(line, i);
        if (operator) {
            tokens.push({
                type: "operator",
                raw: operator,
                value: operator,
                start: i,
                end: i + operator.length,
                contentStart: i,
                contentEnd: i + operator.length,
                closed: true,
            });
            i += operator.length;
            continue;
        }
        const { token, next } = readWord(line, i);
        if (token.end === token.start) {
            i += 1;
            continue;
        }
        tokens.push(token);
        i = next;
    }
    return tokens;
}

/** Decode a raw shell word prefix up to the cursor (quotes removed, backslashes resolved). */
export function decodeShellTokenPrefix(raw: string): string {
    let value = "";
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        if (quote === null) {
            if (ch === "'" || ch === '"') {
                quote = ch;
                continue;
            }
            if (ch === "\\") {
                if (i + 1 < raw.length) {
                    value += raw[i + 1];
                    i += 1;
                }
                continue;
            }
            value += ch;
            continue;
        }
        if (quote === "'") {
            if (ch === "'") {
                quote = null;
                continue;
            }
            value += ch;
            continue;
        }
        if (ch === '"') {
            quote = null;
            continue;
        }
        if (ch === "\\" && i + 1 < raw.length) {
            const next = raw[i + 1];
            if (next === '"' || next === "\\" || next === "$" || next === "`" || next === "\n") {
                value += next;
            } else {
                value += "\\" + next;
            }
            i += 1;
            continue;
        }
        value += ch;
    }
    return value;
}

interface OptionToken {
    name: string;
    inlineValue?: string;
}

function parseOptionToken(token: string): OptionToken | undefined {
    if (!token.startsWith("-") || token === "-") {
        return undefined;
    }
    const equals = token.indexOf("=");
    if (equals > 0) {
        return { name: token.slice(0, equals), inlineValue: token.slice(equals + 1) };
    }
    return { name: token };
}

interface ParsedComposeArguments {
    subcommand?: string;
    positionals: string[];
    composeFiles: string[];
    expectingValueOf?: string;
    fileValue: boolean;
    ambiguous: boolean;
}

function parseComposeArguments(args: string[]): ParsedComposeArguments {
    const result: ParsedComposeArguments = {
        positionals: [],
        composeFiles: [],
        fileValue: false,
        ambiguous: false,
    };
    let i = 0;
    let afterSubcommand = false;

    const recordFileValue = (value: string) => {
        if (value.length > 0 && result.composeFiles.length < 32) {
            result.composeFiles.push(value);
        }
    };

    while (i < args.length) {
        const token = args[i];
        if (!afterSubcommand) {
            if (token === "--") {
                if (i + 1 < args.length) {
                    result.subcommand = args[i + 1];
                    i += 2;
                    afterSubcommand = true;
                    continue;
                }
                i += 1;
                continue;
            }
            const option = parseOptionToken(token);
            if (option) {
                const known = COMPOSE_KNOWN_OPTIONS.has(option.name);
                const takesValue = COMPOSE_VALUE_OPTIONS.has(option.name);
                if (!known) {
                    result.ambiguous = true;
                }
                if (option.inlineValue !== undefined) {
                    if (COMPOSE_FILE_OPTIONS.has(option.name)) {
                        recordFileValue(option.inlineValue);
                    }
                    i += 1;
                    continue;
                }
                if (takesValue || (!known && i + 1 < args.length)) {
                    if (i + 1 < args.length) {
                        if (COMPOSE_FILE_OPTIONS.has(option.name)) {
                            recordFileValue(args[i + 1]);
                        }
                        i += 2;
                        continue;
                    }
                    result.expectingValueOf = option.name;
                    result.fileValue = COMPOSE_FILE_OPTIONS.has(option.name);
                    return result;
                }
                i += 1;
                continue;
            }
            result.subcommand = token;
            i += 1;
            afterSubcommand = true;
            continue;
        }

        if (token === "--") {
            i += 1;
            continue;
        }
        const option = parseOptionToken(token);
        if (option) {
            const known = COMPOSE_KNOWN_OPTIONS.has(option.name);
            const takesValue = COMPOSE_VALUE_OPTIONS.has(option.name);
            if (!known) {
                result.ambiguous = true;
            }
            if (option.inlineValue !== undefined) {
                if (COMPOSE_FILE_OPTIONS.has(option.name)) {
                    recordFileValue(option.inlineValue);
                }
                i += 1;
                continue;
            }
            if (takesValue || (!known && i + 1 < args.length)) {
                if (i + 1 < args.length) {
                    if (COMPOSE_FILE_OPTIONS.has(option.name)) {
                        recordFileValue(args[i + 1]);
                    }
                    i += 2;
                    continue;
                }
                result.expectingValueOf = option.name;
                result.fileValue = COMPOSE_FILE_OPTIONS.has(option.name);
                return result;
            }
            i += 1;
            continue;
        }
        result.positionals.push(token);
        i += 1;
    }
    return result;
}

interface ParsedDockerArguments {
    subcommand?: string;
    subcommandArgs: string[];
    expectingValueOf?: string;
    ambiguous: boolean;
}

function parseDockerArguments(args: string[]): ParsedDockerArguments {
    const result: ParsedDockerArguments = { subcommandArgs: [], ambiguous: false };
    let i = 0;
    while (i < args.length) {
        const token = args[i];
        if (token === "--") {
            if (i + 1 < args.length) {
                result.subcommand = args[i + 1];
                result.subcommandArgs = args.slice(i + 2);
            }
            return result;
        }
        const option = parseOptionToken(token);
        if (!option) {
            result.subcommand = token;
            result.subcommandArgs = args.slice(i + 1);
            return result;
        }
        const known = DOCKER_KNOWN_OPTIONS.has(option.name);
        const takesValue = DOCKER_VALUE_OPTIONS.has(option.name);
        if (!known) {
            result.ambiguous = true;
        }
        if (option.inlineValue !== undefined) {
            i += 1;
            continue;
        }
        if (takesValue || (!known && i + 1 < args.length)) {
            if (i + 1 < args.length) {
                i += 2;
                continue;
            }
            result.expectingValueOf = option.name;
            return result;
        }
        i += 1;
    }
    return result;
}

interface CurrentTokenMatch {
    /** Prefix used for matching suggestions (value after '=' for --opt=value). */
    prefix: string;
    /** Original current word prefix up to the cursor (passed to docker __complete). */
    rawPrefix: string;
    start: number;
    end: number;
    eqOption?: string;
    token?: TerminalToken;
}

function defaultContext(prefix: string, start: number, end: number): TerminalContext {
    return {
        kind: "none",
        prefix,
        start,
        end,
        positionals: [],
        fileValue: false,
        flagPosition: false,
        composeFiles: [],
        dockerArgs: [],
        ambiguous: false,
    };
}

/** Analyze the line up to the cursor into a completion context. */
export function analyzeTerminalLine(line: string, cursorOffset: number): TerminalLineAnalysis {
    const cursor = Number.isFinite(cursorOffset) ? Math.max(0, Math.min(line.length, Math.trunc(cursorOffset))) : 0;
    const tokens = tokenizeTerminalLine(line);

    let currentToken: TerminalToken | undefined;
    for (const token of tokens) {
        // At the start of a mid-line token the cursor still belongs to that
        // token (prefix is empty) so the replacement range covers the whole
        // word instead of inserting before it.
        if (token.type === "word" && token.start <= cursor && cursor <= token.end) {
            currentToken = token;
            break;
        }
    }

    let match: CurrentTokenMatch;
    let tokensBefore: TerminalToken[];
    if (currentToken) {
        const rawPrefix = decodeShellTokenPrefix(line.slice(currentToken.start, cursor));
        match = {
            prefix: rawPrefix,
            rawPrefix,
            start: currentToken.contentStart,
            end: currentToken.contentEnd,
            token: currentToken,
        };
        tokensBefore = tokens.filter((token) => token.end <= currentToken.start);
    } else {
        match = { prefix: "", rawPrefix: "", start: cursor, end: cursor };
        tokensBefore = tokens.filter((token) => token.end <= cursor);
    }

    if (match.rawPrefix.startsWith("-") && match.rawPrefix.includes("=") && match.token) {
        const equals = match.rawPrefix.indexOf("=");
        const option = match.rawPrefix.slice(0, equals);
        const valuePrefix = match.rawPrefix.slice(equals + 1);
        const valueStart = Math.min(match.end, match.start + equals + 1);
        match = {
            ...match,
            prefix: valuePrefix,
            start: valueStart,
            eqOption: option,
        };
    }

    const segment: TerminalToken[] = [];
    for (const token of tokensBefore) {
        if (token.type === "operator") {
            segment.length = 0;
        } else {
            segment.push(token);
        }
    }
    const words = segment.map((token) => token.value);
    let assignmentCount = 0;
    while (assignmentCount < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[assignmentCount])) {
        assignmentCount += 1;
    }
    const commandWords = words.slice(assignmentCount);
    const context = defaultContext(match.prefix, match.start, match.end);

    if (commandWords.length === 0) {
        context.kind = "command";
        return { line, cursor, tokens, context };
    }

    const command = commandWords[0];
    const commandArgs = commandWords.slice(1);

    if (command === "sudo" || command === "doas" || command === "env") {
        context.kind = "none";
        return { line, cursor, tokens, context };
    }

    if (command === "cd") {
        if (commandArgs.length === 0) {
            context.kind = "cd";
            context.command = "cd";
        }
        return { line, cursor, tokens, context };
    }

    const composeCommand = command === "dc" || command === "docker-compose";
    if (!composeCommand && command !== "docker") {
        return { line, cursor, tokens, context };
    }

    context.dockerArgs = [...commandArgs, match.rawPrefix];

    if (composeCommand) {
        context.kind = "compose";
        context.command = command;
        context.dockerArgs = ["compose", ...commandArgs, match.rawPrefix];
        const parsed = parseComposeArguments(commandArgs);
        applyComposeContext(context, parsed, match);
        return { line, cursor, tokens, context };
    }

    // docker ...
    const dockerParsed = parseDockerArguments(commandArgs);
    if (dockerParsed.subcommand === "compose" && !dockerParsed.expectingValueOf) {
        context.kind = "compose";
        context.command = "docker compose";
        const composeParsed = parseComposeArguments(dockerParsed.subcommandArgs);
        applyComposeContext(context, composeParsed, match);
        return { line, cursor, tokens, context };
    }

    context.kind = "docker";
    context.command = "docker";
    context.subcommand = dockerParsed.subcommand;
    context.positionals = dockerParsed.subcommandArgs;
    context.expectingValueOf = dockerParsed.expectingValueOf;
    context.ambiguous = dockerParsed.ambiguous;
    context.flagPosition = match.prefix.startsWith("-") && !context.expectingValueOf && !match.eqOption;
    if (match.eqOption) {
        context.expectingValueOf = match.eqOption;
        context.fileValue = COMPOSE_FILE_OPTIONS.has(match.eqOption);
    }
    return { line, cursor, tokens, context };
}

function applyComposeContext(context: TerminalContext, parsed: ParsedComposeArguments, match: CurrentTokenMatch) {
    context.subcommand = parsed.subcommand;
    context.positionals = parsed.positionals;
    context.composeFiles = parsed.composeFiles;
    context.ambiguous = parsed.ambiguous;

    if (parsed.expectingValueOf) {
        context.expectingValueOf = parsed.expectingValueOf;
        context.fileValue = parsed.fileValue;
        return;
    }

    if (match.eqOption) {
        context.expectingValueOf = match.eqOption;
        context.fileValue = COMPOSE_FILE_OPTIONS.has(match.eqOption);
        return;
    }

    if (parsed.ambiguous) {
        context.ambiguous = true;
        return;
    }

    if (match.prefix.startsWith("-")) {
        context.flagPosition = true;
    }
}

export function composeCommandSpec(name: string | undefined): ComposeCommandSpec | undefined {
    if (!name) {
        return undefined;
    }
    return COMPOSE_COMMANDS.find((command) => command.name === name);
}

const SAFE_VALUE_PATTERN = /^[A-Za-z0-9_./:@%+=,~-]+$/;

/** True when a value can be inserted into an unquoted shell command line without escaping. */
export function isSafeTerminalSuggestionValue(value: string): boolean {
    return value.length > 0 && value.length <= TERMINAL_SUGGEST_MAX_VALUE_LENGTH && SAFE_VALUE_PATTERN.test(value);
}

function cleanText(value: string, maxLength: number): string {
    const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function suggestionMatchesPrefix(value: string, prefix: string): boolean {
    if (prefix.length === 0) {
        return true;
    }
    return value.startsWith(prefix) || value.toLowerCase().startsWith(prefix.toLowerCase());
}

function suggestionRank(value: string, prefix: string): number {
    if (value === prefix) {
        return 0;
    }
    if (value.startsWith(prefix)) {
        return 1;
    }
    if (value.toLowerCase().startsWith(prefix.toLowerCase())) {
        return 2;
    }
    return 3;
}

function normalizeSuggestion(suggestion: TerminalSuggestion): TerminalSuggestion {
    const value = suggestion.value;
    const label = cleanText(suggestion.label.length > 0 ? suggestion.label : value, TERMINAL_SUGGEST_MAX_LABEL_LENGTH);
    const description = suggestion.description ? cleanText(suggestion.description, TERMINAL_SUGGEST_MAX_DESCRIPTION_LENGTH) : "";
    return { value, label, kind: suggestion.kind, description };
}

/** Filter, dedupe, rank and bound suggestions deterministically. */
export function rankTerminalSuggestions(
    suggestions: TerminalSuggestion[],
    prefix: string,
    max = TERMINAL_SUGGEST_MAX_SUGGESTIONS,
): TerminalSuggestion[] {
    const seen = new Set<string>();
    const filtered: TerminalSuggestion[] = [];
    for (const suggestion of suggestions) {
        if (!isSafeTerminalSuggestionValue(suggestion.value)) {
            continue;
        }
        if (!suggestionMatchesPrefix(suggestion.value, prefix)) {
            continue;
        }
        if (seen.has(suggestion.value)) {
            continue;
        }
        seen.add(suggestion.value);
        filtered.push(suggestion);
    }
    filtered.sort((a, b) => {
        const rank = suggestionRank(a.value, prefix) - suggestionRank(b.value, prefix);
        if (rank !== 0) {
            return rank;
        }
        const lowerA = a.value.toLowerCase();
        const lowerB = b.value.toLowerCase();
        if (lowerA !== lowerB) {
            return lowerA < lowerB ? -1 : 1;
        }
        return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
    });
    return filtered.slice(0, Math.max(0, max)).map(normalizeSuggestion);
}

export function mergeTerminalSuggestions(
    prefix: string,
    builtIn: TerminalSuggestion[],
    docker: TerminalSuggestion[] = [],
): TerminalSuggestion[] {
    return rankTerminalSuggestions([...builtIn, ...docker], prefix);
}

function optionsToSuggestions(options: TerminalOptionSpec[]): TerminalSuggestion[] {
    return options.map((option) => ({
        value: option.name,
        label: option.name,
        kind: "flag" as const,
        description: option.description,
    }));
}

function commandSpecsToSuggestions(
    commands: TerminalOptionSpec[],
    kind: TerminalSuggestionKind,
    descriptionPrefix = "",
): TerminalSuggestion[] {
    return commands.map((command) => ({
        value: command.name,
        label: command.name,
        kind,
        description: descriptionPrefix.length > 0 ? descriptionPrefix + command.description : command.description,
    }));
}

/**
 * Pure Dockge-knowledge suggestion builder. Returns ranked built-in suggestions
 * for the analyzed context; Docker __complete results are merged by the server.
 */
export function suggestTerminalContext(context: TerminalContext, knowledge: TerminalSuggestKnowledge): TerminalSuggestion[] {
    if (context.kind === "none" || context.ambiguous) {
        return [];
    }

    if (context.kind === "command") {
        if (context.prefix.length === 0) {
            return [];
        }
        return rankTerminalSuggestions(commandSpecsToSuggestions(TOP_LEVEL_COMMANDS, "command"), context.prefix);
    }

    if (context.kind === "cd") {
        if (!knowledge.hostShell || !knowledge.stacksRootCwd) {
            return [];
        }
        if (/[\\/]/.test(context.prefix) || context.prefix.startsWith("-") || context.prefix.startsWith(".")) {
            return [];
        }
        const cdSuggestions: TerminalSuggestion[] = knowledge.stacks.map((stack) => ({
            value: stack + "/",
            label: stack,
            kind: "stack" as const,
            description: "Stack directory",
        }));
        return rankTerminalSuggestions(cdSuggestions, context.prefix);
    }

    if (context.kind === "docker") {
        if (context.expectingValueOf) {
            return [];
        }
        if (context.subcommand === undefined) {
            if (context.flagPosition) {
                return rankTerminalSuggestions(optionsToSuggestions(DOCKER_GLOBAL_OPTIONS), context.prefix);
            }
            return rankTerminalSuggestions(commandSpecsToSuggestions(DOCKER_COMMANDS, "subcommand"), context.prefix);
        }
        if (context.flagPosition) {
            return rankTerminalSuggestions(optionsToSuggestions([opt("--help", "Show help")]), context.prefix);
        }
        return [];
    }

    // compose
    if (context.expectingValueOf) {
        if (context.fileValue) {
            return rankTerminalSuggestions(filePathSuggestions(context, knowledge), context.prefix);
        }
        return [];
    }
    if (context.subcommand === undefined) {
        if (context.flagPosition) {
            return rankTerminalSuggestions(optionsToSuggestions(COMPOSE_GLOBAL_OPTIONS), context.prefix);
        }
        return rankTerminalSuggestions(commandSpecsToSuggestions(COMPOSE_COMMANDS, "subcommand"), context.prefix);
    }

    const spec = composeCommandSpec(context.subcommand);
    if (!spec) {
        return [];
    }
    if (context.flagPosition) {
        const flags = [...spec.flags, opt("--help", "Show help")];
        return rankTerminalSuggestions(optionsToSuggestions(flags), context.prefix);
    }
    if (spec.services === "none") {
        return [];
    }
    if (spec.services === "first" && context.positionals.length > 0) {
        return [];
    }
    const services: TerminalSuggestion[] = knowledge.services.map((service) => ({
        value: service,
        label: service,
        kind: "service" as const,
        description: knowledge.stackName ? "Service in stack " + knowledge.stackName : "Compose service",
    }));
    return rankTerminalSuggestions(services, context.prefix);
}

function filePathSuggestions(context: TerminalContext, knowledge: TerminalSuggestKnowledge): TerminalSuggestion[] {
    if (!knowledge.hostShell || !knowledge.stacksRootCwd) {
        return [];
    }
    return knowledge.composeFiles.map((file) => ({
        value: file,
        label: file,
        kind: "path",
        description: "Compose file in the stacks directory",
    }));
}
