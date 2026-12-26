# Migrating from rootful to rootless Docker

This guide moves an existing impila installation from a rootful Docker daemon to a
rootless daemon. It uses the peer mesh to run a second impila node on the rootless
daemon while the old rootful node stays available as a fallback. Stacks are migrated
one at a time and nothing is moved automatically in v1.

## What moves and what does not

- **Stacks**: Compose files and `.env` files are copied between stacks directories;
  named volumes are copied with the Docker CLI. Bind mounts stay at their host paths.
- **Node state**: the impila data directory (users, sessions, tags, API tokens,
  settings, node identity) is not copied. The rootless node has its own accounts,
  tags and tokens; pairing does not share them.
- **Runtime**: the old node keeps using the rootful socket, the new node uses the
  rootless socket. A node is not converted in place by this guide.
- **No automatic volume migration**: every volume copy below is an explicit command
  that you can inspect and repeat per stack.

Rootless Docker maps container UID 0 to the unprivileged host user. The rootless
compose profile therefore keeps `user: "0:0"` and leaves `PUID`/`PGID` unset; see
"Rootless Docker (recommended)" in the [README](../README.md#rootless-docker-recommended).

## Before you start

- Read the rootless requirements in the README and prepare the rootless daemon with
  `scripts/setup-rootless.sh`. The script never calls `sudo`; install
  `docker-ce-rootless-extras`, `docker-ce-cli` and `uidmap` (or the distribution
  equivalents) first.
- Back up the old data directory, the old stacks directory and the old named volumes.
  Keep the old rootful stack files and volumes until every migrated stack has been
  verified and the old node is retired.
- Run compatible impila versions on both nodes. Peer tunnels use one protocol and all
  nodes must be upgraded together.
- Use a host name or IP address that both impila containers can reach when opening the
  UIs for pairing. Do not use `localhost`: a container's `localhost` is the container
  itself, not the host. For a same-host migration use for example
  `http://192.0.2.10:5001` and `http://192.0.2.10:5002`.
- Plan a short downtime per stack. Stop the old copy before copying its volumes and
  never run both copies at the same time on the same host (host ports would collide).

The examples below use:

```bash
export OLD_STACKS=/opt/stacks
export NEW_ROOT="$HOME/impila-rootless"
export NEW_STACKS="$NEW_ROOT/stacks"
export ROOTLESS_DOCKER_HOST="unix:///run/user/$(id -u)/docker.sock"
export OLD_DOCKER_HOST="unix:///var/run/docker.sock"
STACK=example
```

Adjust `STACK`, the directories and the daemon addresses to your host.

## 1. Start the rootless impila node

From a clone of the repository, create separate data/stacks directories and an env file
for the new node. The script validates rootless Docker and writes
`$NEW_ROOT/rootless.env`:

```bash
./scripts/setup-rootless.sh \
  --data-dir "$NEW_ROOT/data" \
  --stacks-dir "$NEW_STACKS" \
  --env-file "$NEW_ROOT/rootless.env"
```

If you use `--skip-smoke` offline, still verify `docker info --format '{{json .SecurityOptions}}'` contains `rootless` and check a container is running under your unprivileged host UID before migrating data.

Copy the rootless compose profile and give the new node a different published port,
because the old node still uses 5001:

```bash
mkdir -p "$NEW_ROOT" "$NEW_STACKS"
cp compose.rootless.yaml "$NEW_ROOT/compose.yaml"
sed -i 's/"5001:5001"/"5002:5001"/' "$NEW_ROOT/compose.yaml"
export DOCKER_HOST="$ROOTLESS_DOCKER_HOST"
docker compose --env-file "$NEW_ROOT/rootless.env" -f "$NEW_ROOT/compose.yaml" up -d
```

Open `http://<host-address>:5002` and create the admin account for the rootless node. The
old node remains on its original address (for example `http://<host-address>:5001`).

## 2. Pair the old node with the rootless node

1. Open the rootless node (`http://<host-address>:5002`) and go to **Nodes**.
2. Under **Create an invite**, choose the permissions that the old node will have on
   the rootless node, then click **Create invite**. `Read` allows listings and logs;
   `Write` adds stack operations; `Admin` adds terminals and destructive actions.
   Grant only what you need for the migration, and copy the pairing link or code
   (it expires after 10 minutes and is single use).
3. Open the old node (`http://<host-address>:5001`), go to **Nodes → Pair a node**,
   paste the link (or enter the rootless URL and pairing code) and click **Pair**.
4. Compare the short confirmation code (SAS) shown on both nodes. If they differ,
   revoke the pairing immediately. If they match, dismiss the dialog.
5. Review the **Permissions** shown for each peer on both nodes. Each side stores what
   it grants the other; reduce scopes that you do not need. Pairing does not share
   accounts, sessions, tags or API tokens.

The Nodes page uses the browser origin as the node URL. If a reverse proxy or an
unreachable origin is involved, set the URL from an address the other node can reach;
see [PEERING.md](./PEERING.md) for pairing and URL troubleshooting.

Only administrators manage nodes; regular users only see and use instances granted
to them on the **Users** page. Tags are stored per node: tag the moved stacks on the
rootless node for local users, and on the old node for users who access them through
the peer. Re-check tag grants before retiring the old node.

## 3. Migrate one stack

Repeat these steps per stack. Do not copy the whole stacks directory at once if you
want a rollback path for each stack.

### 3.1 Inventory the stack

```bash
docker compose -f "$OLD_STACKS/$STACK/compose.yaml" ps
docker volume ls --filter label=com.docker.compose.project="$STACK"
```

Note every named volume used by the Compose file and whether it is declared under the
top-level `volumes:` key or set `external: true`. Bind mounts (host paths such as
`/srv/app/data:/data`) are not Docker volumes; their data stays at the host path and
must be readable by the rootless daemon's user. Keep the Compose project name
identical on both daemons: by default it is the stack directory name; if the old
stack uses a top-level `name:` or was created with `-p`, apply the same name on the
new node. This keeps default named volumes (`<project>_<volume>`) aligned.

### 3.2 Stop the old copy

```bash
docker compose -f "$OLD_STACKS/$STACK/compose.yaml" stop
```

`stop` keeps the containers, networks and volumes for rollback. Do not use
`down -v`: it deletes the old named volumes. Confirm the stack is stopped before
copying data.

### 3.3 Copy the Compose project files

```bash
mkdir -p "$NEW_STACKS/$STACK"
cp -a "$OLD_STACKS/$STACK/." "$NEW_STACKS/$STACK/"
```

Ensure the copied files are owned or readable by the user running rootless Docker.
If the old files were root-owned, fix ownership as the administrator (for example
`sudo chown -R "$(id -un):$(id -gn)" "$NEW_STACKS/$STACK"`). The host and container
stacks paths must match; `compose.rootless.yaml` mounts `$NEW_STACKS` at the same path
and sets `IMPILA_STACKS_DIR` accordingly.

Create the new stack's resources without starting its containers:

```bash
DOCKER_HOST="$ROOTLESS_DOCKER_HOST" docker compose -f "$NEW_STACKS/$STACK/compose.yaml" create
```

This creates containers, networks and default named volumes with the same Compose
project name, without publishing ports. If the Compose file declares
`external: true` volumes, create those explicitly on the rootless daemon instead:
`DOCKER_HOST="$ROOTLESS_DOCKER_HOST" docker volume create <volume>`.

### 3.4 Copy each named volume

Use a host backup directory readable by both daemons (for example
`$HOME/impila-migration/volumes`). Run the export with the rootful daemon and the
import with the rootless daemon:

```bash
VOL=example_data
BACKUP="$HOME/impila-migration/volumes/$VOL"
mkdir -p "$BACKUP"

# Export from the rootful daemon (read-only mount of the old volume)
DOCKER_HOST="$OLD_DOCKER_HOST" docker run --rm \
  -v "$VOL":/from:ro \
  -v "$BACKUP":/backup \
  alpine:3.20 tar czf /backup/volume.tgz -C /from .

# Import into the new rootless volume
DOCKER_HOST="$ROOTLESS_DOCKER_HOST" docker run --rm \
  -v "$VOL":/to \
  -v "$BACKUP":/backup:ro \
  alpine:3.20 tar xzf /backup/volume.tgz -C /to
```

Notes:

- The new volume must be empty before import. The fresh volume created by
  `docker compose create` is empty; if you re-run an import, inspect it first and do
  not blindly overwrite newer data.
- Named volumes created by Compose are named `<project>_<volume>`. Confirm the exact
  names with `docker volume ls --filter label=com.docker.compose.project=<project>` on
  each daemon before copying. Keep the project name identical, or create the expected
  external volume explicitly.
- `tar` preserves file ownership inside the volume. Services that run as non-root
  container users keep working under rootless Docker, but verify their logs after
  starting.
- Bind mounts are not copied here. Their host data stays in place; grant the rootless
  daemon's user read/write access if the old rootful containers created root-owned
  files there.
- Keep `$BACKUP` until the stack has run successfully on the rootless node and you have
  confirmed the data in the new volume.

### 3.5 Start and verify on rootless

```bash
DOCKER_HOST="$ROOTLESS_DOCKER_HOST" docker compose -f "$NEW_STACKS/$STACK/compose.yaml" up -d
DOCKER_HOST="$ROOTLESS_DOCKER_HOST" docker compose -f "$NEW_STACKS/$STACK/compose.yaml" ps
DOCKER_HOST="$ROOTLESS_DOCKER_HOST" docker compose -f "$NEW_STACKS/$STACK/compose.yaml" logs --tail=100
```

Check health status, web ports, login and the application data. Do not start the old
copy at the same time on the same host. You can also switch the old node's endpoint
selector to the rootless node to verify that the stack appears and is manageable
through the peer, then apply tags and user access as described in section 2.

### 3.6 Retire the old copy after verification

Only after you have verified the migrated stack:

```bash
docker compose -f "$OLD_STACKS/$STACK/compose.yaml" down
```

This removes the old containers and networks but keeps the old named volumes for
rollback. Keep the old stack directory and volumes until the whole migration is
complete. Removing them is a separate, deliberate cleanup step after you have a fresh
backup and no longer need rollback.

## 4. Rollback a stack

1. Stop the rootless copy:
   `DOCKER_HOST="$ROOTLESS_DOCKER_HOST" docker compose -f "$NEW_STACKS/$STACK/compose.yaml" down`.
2. Restart the old rootful copy:
   `docker compose -f "$OLD_STACKS/$STACK/compose.yaml" up -d`.
3. If the rootless copy wrote data, decide explicitly how to reconcile it. Do not
   blindly copy the new volume back over the old one; take a fresh backup first.

The peer pairing can stay in place during a per-stack rollback. Never run both copies
simultaneously on the same host: published ports collide and the volumes diverge.

## 5. Finish and rootful fallback

- Migrate remaining stacks one at a time. After each cutover, update tags, users and
  instance grants on the node where they are managed.
- When all stacks are migrated, move bookmarks and API/MCP clients to the chosen
  primary node. Recreate local accounts, passkeys and API tokens on the rootless node
  if it becomes the primary UI; they are not copied automatically.
- Stop and disable the old rootful impila node. Revoke the peer on both nodes and
  remove obsolete user grants. Close the rootful daemon only after you have verified
  backups and no longer need it as a rollback target.
- Keep the rootful compose files as the documented fallback. The dashboard reports
  `rootful` and warns about it, but existing rootful installations remain supported.
  For a new installation use the rootless quickstart.

## Migration checklist

- [ ] Rootless daemon validates as `rootless` and a container runs as a non-root host UID.
- [ ] Rootless impila node starts on a separate port and has its own admin account.
- [ ] Both nodes are paired, SAS codes matched, scopes reviewed and minimized.
- [ ] Old stack stopped; no `down -v` used.
- [ ] Compose files copied with matching project name and reachable host paths.
- [ ] Each named volume exported from rootful and imported into the rootless volume.
- [ ] Rootless stack is healthy and its data verified; old copy remains stopped and
      kept for rollback.
- [ ] Tags, users, instance grants and tokens reviewed after cutover.
- [ ] Old rootful node retired only after all stacks are verified; peer revoked; backups kept.

Related: [Rootless Docker (recommended)](../README.md#rootless-docker-recommended),
[Peer mesh](./PEERING.md), [MCP](./MCP.md).

Written by an AI agent on behalf of @kele23
