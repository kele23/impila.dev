#!/usr/bin/env bash
# Set up rootless Docker for the current unprivileged user and prepare an
# Impila deployment that uses the rootless daemon.
#
# Rootless Docker maps container UID 0 to the host user running the daemon, so
# bind-mounted stack files and the Docker socket appear root-owned inside the
# container. The rootless compose profile therefore keeps user: "0:0": the
# processes are root only inside the user namespace and run as the normal host
# account, never as host root.
#
# Usage: scripts/setup-rootless.sh [--dry-run] [--skip-smoke] [--upstream]
#                                  [--env-file PATH] [--data-dir PATH]
#                                  [--stacks-dir PATH]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

DRY_RUN=0
SKIP_SMOKE=0
USE_UPSTREAM=0
ENV_FILE="$REPO_ROOT/.env.rootless"
DATA_DIR="${IMPILA_DATA_DIR:-$REPO_ROOT/data}"
STACKS_DIR="${IMPILA_STACKS_DIR:-$REPO_ROOT/stacks}"
CHECK_CONTAINER=""

usage() {
    cat <<'EOF'
Set up rootless Docker for the current user and prepare Impila to use it.

Options:
  --dry-run           Show what would be done and the generated env file, but
                      do not change anything.
  --skip-smoke        Skip the hello-world and host-UID container checks (useful
                      offline; the daemon mode check still runs).
  --upstream          If rootless Docker is not installed, install the upstream
                      static binaries with https://get.docker.com/rootless.
  --env-file PATH     Compose env file to generate (default: .env.rootless in
                      the repository root).
  --data-dir PATH     Host data directory mounted at /app/data.
  --stacks-dir PATH   Host and container stacks directory (paths must match).
  -h, --help          Show this help.

The script never calls sudo. If root-owned packages are missing it prints the
exact commands to run and exits. Rootless Docker requires cgroup v2, enabled
unprivileged user namespaces, an /etc/subuid and /etc/subgid range for the
user, newuidmap/newgidmap (uidmap), the Docker CLI, and a systemd user session.
EOF
}

log() { printf '[rootless] %s\n' "$*" >&2; }
warn() { printf '[rootless] WARNING: %s\n' "$*" >&2; }
fail() {
    printf '[rootless] ERROR: %s\n' "$*" >&2
    exit 1
}

have() { command -v "$1" >/dev/null 2>&1; }

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dry-run)
            DRY_RUN=1
            shift
            ;;
        --skip-smoke)
            SKIP_SMOKE=1
            shift
            ;;
        --upstream)
            USE_UPSTREAM=1
            shift
            ;;
        --env-file)
            [[ $# -ge 2 ]] || fail "--env-file requires a path."
            ENV_FILE="$2"
            shift 2
            ;;
        --data-dir)
            [[ $# -ge 2 ]] || fail "--data-dir requires a path."
            DATA_DIR="$2"
            shift 2
            ;;
        --stacks-dir)
            [[ $# -ge 2 ]] || fail "--stacks-dir requires a path."
            STACKS_DIR="$2"
            shift 2
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            usage >&2
            fail "Unknown option: $1"
            ;;
    esac
done

resolve_path() {
    local input="$1"
    if have realpath; then
        realpath -m -- "$input"
    elif [[ "$input" = /* ]]; then
        printf '%s\n' "$input"
    else
        printf '%s/%s\n' "$PWD" "$input"
    fi
}

ENV_FILE="$(resolve_path "$ENV_FILE")"
DATA_DIR="$(resolve_path "$DATA_DIR")"
STACKS_DIR="$(resolve_path "$STACKS_DIR")"

[[ "$DATA_DIR" != "/" ]] || fail "Refusing to use / as the data directory."
[[ "$STACKS_DIR" != "/" ]] || fail "Refusing to use / as the stacks directory."
[[ "$DATA_DIR" != "$STACKS_DIR" ]] || fail "The data and stacks directories must differ."
[[ "$ENV_FILE" != "/" ]] || fail "Invalid env file path."

USER_NAME="$(id -un)"
USER_UID="$(id -u)"
USER_GID="$(id -g)"
# shellcheck disable=SC2034 # USER_GID is useful in diagnostics below.
SOCKET_PATH="${XDG_RUNTIME_DIR:-/run/user/$USER_UID}/docker.sock"
DOCKER_URL="unix://${SOCKET_PATH}"

cleanup() {
    if [[ -n "${CHECK_CONTAINER:-}" ]]; then
        DOCKER_HOST="$DOCKER_URL" docker rm -f "$CHECK_CONTAINER" >/dev/null 2>&1 || true
    fi
}
trap cleanup EXIT

format_env_value() {
    local value="$1"
    if [[ "$value" == *" "* || "$value" == *$'\t'* || "$value" == *'"'* || "$value" == *"'"* || "$value" == *'#'* ]]; then
        value="${value//\\/\\\\}"
        value="${value//\"/\\\"}"
        printf '"%s"' "$value"
    else
        printf '%s' "$value"
    fi
}

run_bounded() {
    if have timeout; then
        timeout 180 "$@"
    else
        "$@"
    fi
}

docker_daemon_mode() {
    local options
    options="$(DOCKER_HOST="$DOCKER_URL" docker info --format '{{json .SecurityOptions}}' 2>/dev/null)" || return 1
    if [[ "$options" == *rootless* ]]; then
        printf 'rootless\n'
    else
        printf 'rootful\n'
    fi
}

require_subid() {
    local file="$1" kind="$2"
    [[ -r "$file" ]] || fail "$file is not readable. Rootless Docker needs a $kind range for $USER_NAME."
    if ! awk -F: -v user="$USER_NAME" -v uid="$USER_UID" '$1 == user || $1 == uid { found = 1 } END { if (found) exit 0; exit 1 }' "$file"; then
        fail "No $kind range for $USER_NAME in $file. As root run: usermod --add-subuids 100000-165535 --add-subgids 100000-165535 $USER_NAME (or add '$USER_NAME:100000:65536' to $file), then log in again."
    fi
}

preflight() {
    [[ "$USER_UID" -ne 0 ]] || fail "Do not run this script as root. Log in as the unprivileged user who will own Impila and rootless Docker."

    log "Checking rootless prerequisites for $USER_NAME (uid $USER_UID)..."

    if [[ ! -f /sys/fs/cgroup/cgroup.controllers ]]; then
        fail "cgroup v2 (unified hierarchy) is not active. Rootless Docker requires cgroup v2; enable it in the kernel/bootloader first."
    fi

    if [[ -r /proc/sys/kernel/unprivileged_userns_clone ]] && [[ "$(cat /proc/sys/kernel/unprivileged_userns_clone)" == "0" ]]; then
        fail "Unprivileged user namespaces are disabled (kernel.unprivileged_userns_clone=0). Enable them as root: sysctl -w kernel.unprivileged_userns_clone=1"
    fi
    if [[ -r /proc/sys/user/max_user_namespaces ]] && [[ "$(cat /proc/sys/user/max_user_namespaces)" == "0" ]]; then
        fail "Unprivileged user namespaces are disabled (user.max_user_namespaces=0). Enable them as root."
    fi
    if have unshare; then
        if ! unshare -Ur true 2>/dev/null; then
            fail "Cannot create an unprivileged user namespace (unshare -Ur failed). Check the AppArmor restriction on Ubuntu 24.04+ or enable kernel.unprivileged_userns_clone=1."
        fi
    else
        warn "The unshare command is missing; skipping the live user-namespace test (install util-linux)."
    fi

    require_subid /etc/subuid "subuid"
    require_subid /etc/subgid "subgid"

    if ! have newuidmap || ! have newgidmap; then
        fail "newuidmap/newgidmap are missing. Install the uidmap package (Debian/Ubuntu: sudo apt-get install -y uidmap; Fedora/RHEL: sudo dnf install -y shadow-utils), then re-run this script."
    fi

    if ! have systemctl || ! systemctl --user show-environment >/dev/null 2>&1; then
        fail "A systemd user session is required. Log in normally (not via a bare su, cron or container shell); rootless Docker is managed by the docker.service user unit."
    fi

    if ! have docker; then
        fail "The Docker CLI is not installed. Install docker-ce-cli (or your distribution's docker package), then re-run this script."
    fi

    if [[ "$USE_UPSTREAM" -eq 1 ]] && ! have curl; then
        fail "--upstream requires curl."
    fi
}

install_rootless() {
    local setup_tool
    setup_tool="$(command -v dockerd-rootless-setuptool.sh || true)"

    if [[ -n "$setup_tool" ]]; then
        log "Configuring rootless Docker with $setup_tool install..."
        if ! "$setup_tool" install; then
            fail "dockerd-rootless-setuptool.sh install failed. Verify newuidmap/newgidmap and /etc/subuid, then inspect 'systemctl --user status docker' and 'journalctl --user -u docker -n 50'."
        fi
    elif [[ "$USE_UPSTREAM" -eq 1 ]]; then
        log "Installing upstream rootless Docker binaries for $USER_NAME..."
        if ! curl -fsSL https://get.docker.com/rootless | sh; then
            fail "The upstream rootless installer failed. See https://docs.docker.com/engine/security/rootless/ and check network access."
        fi
    else
        cat >&2 <<EOF
Rootless Docker is not installed. Install the rootless extras as root first:
  Debian/Ubuntu (Docker apt repository):
    sudo apt-get update
    sudo apt-get install -y docker-ce-rootless-extras docker-ce-cli uidmap
  Fedora/RHEL (Docker dnf repository):
    sudo dnf install -y docker-ce-rootless-extras docker-ce-cli shadow-utils
Then log in again and re-run: $0
Alternatively install the upstream rootless binaries for your user (needs curl and uidmap):
  $0 --upstream
See https://docs.docker.com/engine/security/rootless/
EOF
        exit 1
    fi

    log "Enabling the rootless Docker user service..."
    if ! systemctl --user enable --now docker; then
        fail "Could not enable/start docker.service in the user session. Check 'systemctl --user status docker' and 'journalctl --user -u docker -n 50'."
    fi
}

enable_linger() {
    if ! have loginctl; then
        warn "loginctl is missing; enable linger manually so rootless Docker starts at boot."
        return
    fi
    local linger
    linger="$(loginctl show-user "$USER_NAME" -p Linger --value 2>/dev/null || true)"
    if [[ "$linger" == "yes" ]]; then
        return
    fi
    if loginctl enable-linger "$USER_NAME" >/dev/null 2>&1; then
        log "Enabled linger for $USER_NAME so rootless Docker starts at boot."
    else
        warn "Linger is not enabled. Run 'sudo loginctl enable-linger $USER_NAME' so rootless Docker starts at boot without an active login."
    fi
}

wait_for_daemon() {
    local i mode
    for i in $(seq 1 30); do
        if mode="$(docker_daemon_mode 2>/dev/null)"; then
            if [[ "$mode" == "rootless" ]]; then
                return 0
            fi
            fail "The Docker daemon at $SOCKET_PATH is running as root (rootful). Refusing to use it for the rootless profile; stop that daemon or use the default compose.yaml."
        fi
        sleep 1
    done
    fail "The rootless Docker daemon did not become ready at $SOCKET_PATH. Check 'systemctl --user status docker' and 'journalctl --user -u docker -n 50'."
}

smoke_test() {
    if [[ "$SKIP_SMOKE" -eq 1 ]]; then
        log "Skipping container smoke tests (--skip-smoke)."
        return
    fi

    log "Running the hello-world container smoke test..."
    if ! run_bounded env DOCKER_HOST="$DOCKER_URL" docker run --rm hello-world >/dev/null; then
        fail "hello-world failed. Check rootless networking (slirp4netns/pasta) and retry; use --skip-smoke to skip container tests."
    fi

    log "Checking that a container process runs under an unprivileged host UID..."
    local cid pid host_uid
    if ! cid="$(run_bounded env DOCKER_HOST="$DOCKER_URL" docker run -d --rm alpine:3.20 sleep 30)"; then
        fail "Could not start the host-UID check container (image pull or network?). Use --skip-smoke to skip container tests."
    fi
    CHECK_CONTAINER="$cid"
    pid="$(DOCKER_HOST="$DOCKER_URL" docker inspect --format '{{.State.Pid}}' "$cid" 2>/dev/null || true)"
    if [[ -z "$pid" || "$pid" == "0" ]]; then
        fail "Could not inspect the host-UID check container PID."
    fi
    host_uid="$(ps -o uid= -p "$pid" 2>/dev/null | tr -d '[:space:]')"
    DOCKER_HOST="$DOCKER_URL" docker rm -f "$cid" >/dev/null 2>&1 || true
    CHECK_CONTAINER=""

    if [[ -z "$host_uid" ]]; then
        fail "Could not read the host UID of the container process."
    fi
    if [[ "$host_uid" == "0" ]]; then
        fail "The container process runs as host root (uid 0); rootless isolation is not active."
    fi
    if [[ "$host_uid" == "$USER_UID" ]]; then
        log "Container processes run as host UID $host_uid ($USER_NAME), not root."
    else
        warn "Container process host UID is $host_uid (expected $USER_UID); it is still unprivileged, so rootless isolation is active."
    fi
}

write_env_file() {
    log "Preparing data and stacks directories..."
    mkdir -p "$DATA_DIR" "$STACKS_DIR" || fail "Could not create $DATA_DIR or $STACKS_DIR."
    mkdir -p "$(dirname "$ENV_FILE")" || fail "Could not create the env file directory."
    local tmp
    tmp="$(mktemp "${ENV_FILE}.tmp.XXXXXX")" || fail "Could not create a temporary env file."
    {
        printf '# Generated by scripts/setup-rootless.sh for compose.rootless.yaml.\n'
        printf 'DOCKER_SOCKET=%s\n' "$(format_env_value "$SOCKET_PATH")"
        printf 'IMPILA_DATA_DIR=%s\n' "$(format_env_value "$DATA_DIR")"
        printf 'IMPILA_STACKS_DIR=%s\n' "$(format_env_value "$STACKS_DIR")"
    } >"$tmp"
    mv "$tmp" "$ENV_FILE"
    log "Wrote $ENV_FILE"
}

print_next_steps() {
    log "Rootless Docker is ready for $USER_NAME (uid $USER_UID)."
    cat >&2 <<EOF

  Socket:      $DOCKER_URL
  Data dir:    $DATA_DIR
  Stacks dir:  $STACKS_DIR
  Env file:    $ENV_FILE

Start Impila against the rootless daemon:
  export DOCKER_HOST=$DOCKER_URL
  docker compose --env-file $(printf '%q' "$ENV_FILE") -f $(printf '%q' "$REPO_ROOT/compose.rootless.yaml") up -d

Then open http://localhost:5001 (or the host address you expose).

Notes:
  - Rootless Docker maps container UID 0 to $USER_NAME on the host. compose.rootless.yaml
    keeps user: "0:0" so Impila can use your socket and stack files; on the host
    those processes run as your unprivileged account, never as host root.
  - Add 'export DOCKER_HOST=$DOCKER_URL' to your shell profile so docker and
    docker compose default to the rootless daemon.
  - Never mount /var/run/docker.sock (the rootful socket) in this profile.
  - If container networking or port publishing fails, install slirp4netns or
    pasta for your distribution; see https://docs.docker.com/engine/security/rootless/.
  - The dashboard reports the daemon mode; log in to confirm the rootless badge.
EOF
}

if [[ "$DRY_RUN" -eq 1 ]]; then
    log "Dry run: no changes will be made."
    cat >&2 <<EOF
Would use socket: $DOCKER_URL
Would create data directory: $DATA_DIR
Would create stacks directory: $STACKS_DIR
Would write env file: $ENV_FILE
  DOCKER_SOCKET=$SOCKET_PATH
  IMPILA_DATA_DIR=$DATA_DIR
  IMPILA_STACKS_DIR=$STACKS_DIR
Would install/enable rootless Docker if needed, verify rootless mode, and
run the hello-world and host-UID checks unless --skip-smoke is set.

Start command after setup:
  export DOCKER_HOST=$DOCKER_URL
  docker compose --env-file $(printf '%q' "$ENV_FILE") -f $(printf '%q' "$REPO_ROOT/compose.rootless.yaml") up -d
EOF
    exit 0
fi

preflight

MODE=""
if MODE="$(docker_daemon_mode 2>/dev/null)"; then
    if [[ "$MODE" == "rootful" ]]; then
        fail "The Docker daemon at $SOCKET_PATH is running as root (rootful). Refusing to use it for the rootless profile; stop that daemon or use the default compose.yaml."
    fi
    if [[ "$MODE" == "rootless" ]]; then
        log "Rootless Docker is already running for $USER_NAME."
        if ! systemctl --user enable docker >/dev/null 2>&1; then
            warn "Could not enable docker.service at boot; check 'systemctl --user status docker'."
        fi
    else
        install_rootless
    fi
else
    install_rootless
fi

enable_linger
wait_for_daemon
smoke_test
write_env_file
print_next_steps
