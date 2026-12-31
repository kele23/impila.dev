#!/usr/bin/env bash
# Gateway two-node e2e harness. See e2e/gateway/README.md.
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
harness_dir="$(cd "$here/.." && pwd)"
repo_root="$(cd "$harness_dir/../.." && pwd)"

E2E_NODE_IMAGE="${E2E_NODE_IMAGE:-impila-e2e-node:local}"
E2E_GATEWAY_IMAGE="${E2E_GATEWAY_IMAGE:-ghcr.io/kele23/impila-gateway:e2e}"
E2E_BUILD="${E2E_BUILD:-1}"
E2E_KEEP="${E2E_KEEP:-0}"
export E2E_NODE_IMAGE E2E_GATEWAY_IMAGE

compose=(docker compose -p impila-gateway-e2e -f "$harness_dir/compose.yaml")

log() {
    printf '[gateway-e2e] %s\n' "$*"
}

die() {
    printf '[gateway-e2e] ERROR: %s\n' "$*" >&2
    exit 1
}

# Disposable run files (TLS material, image tar) live in a unique subdirectory
# that is always removed on exit. An externally supplied E2E_TMP is never
# deleted; a default mktemp base is. Broad paths are rejected up front.
owned_base=""
if [ -n "${E2E_TMP:-}" ]; then
    case "$E2E_TMP" in
        /*) ;;
        *) die "E2E_TMP must be an absolute path: $E2E_TMP" ;;
    esac
    case "$E2E_TMP" in
        /|"${HOME:-/nonexistent}"|"${HOME:-/nonexistent}/"|/tmp|/tmp/|/var|/var/tmp|/etc|/usr|/home|"$repo_root"|"$repo_root/"|"$harness_dir"|"$harness_dir/")
            die "E2E_TMP must be a dedicated work directory, not '$E2E_TMP'"
            ;;
    esac
    if [ -e "$E2E_TMP" ] && [ ! -d "$E2E_TMP" ]; then
        die "E2E_TMP is not a directory: $E2E_TMP"
    fi
    mkdir -p "$E2E_TMP"
else
    E2E_TMP="$(mktemp -d "${TMPDIR:-/tmp}/impila-gateway-e2e.XXXXXX")"
    owned_base="1"
fi
E2E_WORK_DIR="$(mktemp -d "$E2E_TMP/run.XXXXXX")"
export E2E_TMP E2E_WORK_DIR

compose_container_id() {
    "${compose[@]}" ps -q "$1" 2>/dev/null | head -n 1
}

collect_logs() {
    local logs_dir="$E2E_TMP/logs"
    mkdir -p "$logs_dir"
    "${compose[@]}" ps -a >"$logs_dir/compose-ps.txt" 2>&1 || true
    docker network inspect impila-gateway-e2e_e2e >"$logs_dir/network.json" 2>&1 || true
    local svc
    for svc in dind-a dind-b node-a node-b pebble; do
        "${compose[@]}" logs --no-color "$svc" >"$logs_dir/$svc.log" 2>&1 || true
        local svc_id
        svc_id="$(compose_container_id "$svc")"
        if [ -n "$svc_id" ]; then
            docker inspect "$svc_id" >"$logs_dir/inspect-$svc.json" 2>&1 || true
        fi
    done
    for svc in dind-a dind-b; do
        local id
        id="$(compose_container_id "$svc")"
        [ -n "$id" ] || continue
        docker exec "$id" docker ps -a >"$logs_dir/inner-$svc-ps.txt" 2>&1 || true
        docker exec "$id" sh -c 'for c in $(docker ps -aq --filter label=com.docker.compose.project=impila-gateway); do docker logs "$c"; done' >"$logs_dir/inner-$svc-gateway.log" 2>&1 || true
        docker exec "$id" sh -c 'cat /stacks/impila-gateway/caddy/caddy.json 2>/dev/null || true' >"$logs_dir/inner-$svc-caddy.json" 2>&1 || true
    done
    log "logs collected in $logs_dir"
}

cleanup() {
    local status=$?
    trap - EXIT
    if [ "$status" -ne 0 ]; then
        collect_logs || true
    fi
    if [ "$E2E_KEEP" = "1" ]; then
        log "E2E_KEEP=1: leaving containers and $E2E_WORK_DIR in place"
    else
        "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
        rm -rf "$E2E_WORK_DIR"
        if [ "$status" -eq 0 ] && [ "$owned_base" = "1" ]; then
            rm -rf "$E2E_TMP"
        elif [ "$status" -ne 0 ]; then
            log "failure logs kept under $E2E_TMP/logs"
        fi
    fi
    exit "$status"
}
trap cleanup EXIT

generate_pebble_certs() {
    local dir="$E2E_WORK_DIR/pebble-certs"
    mkdir -p "$dir"
    openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 2 \
        -keyout "$dir/pebble-ca.key" -out "$dir/pebble-ca.crt" \
        -subj "/CN=Impila E2E Pebble CA" >/dev/null 2>&1
    openssl req -newkey rsa:2048 -nodes -sha256 -keyout "$dir/pebble-server.key" \
        -out "$dir/pebble-server.csr" -subj "/CN=pebble" >/dev/null 2>&1
    cat >"$dir/pebble-server.ext" <<'EOF'
subjectAltName=DNS:pebble,DNS:localhost,IP:10.213.0.20,IP:127.0.0.1
extendedKeyUsage=serverAuth
EOF
    openssl x509 -req -in "$dir/pebble-server.csr" -CA "$dir/pebble-ca.crt" -CAkey "$dir/pebble-ca.key" \
        -CAcreateserial -out "$dir/pebble-server.crt" -days 2 -sha256 \
        -extfile "$dir/pebble-server.ext" >/dev/null 2>&1
    rm -f "$dir/pebble-ca.key" "$dir/pebble-server.csr" "$dir/pebble-server.ext" "$dir/pebble-ca.srl"
}

build_images() {
    if [ "$E2E_BUILD" = "0" ]; then
        docker image inspect "$E2E_NODE_IMAGE" >/dev/null 2>&1 || die "image $E2E_NODE_IMAGE not found (E2E_BUILD=0)"
        docker image inspect "$E2E_GATEWAY_IMAGE" >/dev/null 2>&1 || die "image $E2E_GATEWAY_IMAGE not found (E2E_BUILD=0)"
        return 0
    fi
    log "building Impila image $E2E_NODE_IMAGE"
    docker build -f "$repo_root/docker/Dockerfile" -t "$E2E_NODE_IMAGE" "$repo_root"
    log "building gateway image $E2E_GATEWAY_IMAGE"
    docker build -f "$repo_root/gateway/Dockerfile" -t "$E2E_GATEWAY_IMAGE" "$repo_root"
}

wait_healthy() {
    local svc="$1" i id status
    for i in $(seq 1 120); do
        id="$(compose_container_id "$svc")"
        if [ -n "$id" ]; then
            status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || true)"
            if [ "$status" = "healthy" ]; then
                return 0
            fi
        fi
        sleep 2
    done
    die "$svc did not become healthy"
}

command -v docker >/dev/null 2>&1 || die "docker is required"
docker info >/dev/null 2>&1 || die "a reachable Docker daemon is required"
command -v openssl >/dev/null 2>&1 || die "openssl is required to generate runtime Pebble test certificates"

log "work directory: $E2E_TMP (run files: $E2E_WORK_DIR)"
generate_pebble_certs
build_images

"${compose[@]}" up -d dind-a dind-b pebble
wait_healthy dind-a
wait_healthy dind-b

images_tar="$E2E_WORK_DIR/images.tar"
log "loading images into both Docker-in-Docker daemons"
docker save "$E2E_NODE_IMAGE" "$E2E_GATEWAY_IMAGE" -o "$images_tar"
for svc in dind-a dind-b; do
    id="$(compose_container_id "$svc")"
    [ -n "$id" ] || die "missing $svc container"
    docker exec -i "$id" docker load <"$images_tar" >/dev/null
done
rm -f "$images_tar"

"${compose[@]}" up -d node-a node-b
wait_healthy node-a
wait_healthy node-b

log "running orchestrator and client checks"
"${compose[@]}" exec -T node-a node /e2e/orchestrator.mjs
log "gateway e2e passed"
