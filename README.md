# obsidian-headless-sync-docker

A minimal Docker image for continuously syncing an [Obsidian](https://obsidian.md) vault via [obsidian-headless](https://github.com/obsidianmd/obsidian-headless) — the official headless client for Obsidian Sync released February 2026.

The container authenticates with a single environment variable token and runs `ob sync --continuous` to keep your vault in sync indefinitely.

**Requirements:** An active [Obsidian Sync](https://obsidian.md/sync) subscription.

---

## Quick Start

### Step 1 — Get your auth token (one-time)

Pull the image and run the interactive login helper. It will prompt for your Obsidian email, password, and MFA code (if enabled), then print your token to the terminal.

```bash
# Docker
docker run --rm -it ghcr.io/crosbyh/obsidian-headless-sync-docker:latest get-token

# Podman
podman run --rm -it ghcr.io/crosbyh/obsidian-headless-sync-docker:latest get-token
```

Copy the printed `OBSIDIAN_AUTH_TOKEN` value — you'll need it in step 3.

> **Note:** The token persists until you explicitly log out or revoke it from your Obsidian account. You only need to run this once per machine, or to [replace the token](#rotating-the-token).

---

### Step 2 — Find your remote vault name (one-time)

List the vaults available on your Obsidian Sync account:

```bash
# Docker
docker run --rm \
  -e OBSIDIAN_AUTH_TOKEN=your-token-here \
  ghcr.io/crosbyh/obsidian-headless-sync-docker:latest \
  ob sync-list-remote

# Podman
podman run --rm \
  -e OBSIDIAN_AUTH_TOKEN=your-token-here \
  ghcr.io/crosbyh/obsidian-headless-sync-docker:latest \
  ob sync-list-remote
```

Note the exact vault name — you'll use it in `VAULT_NAME`.

---

### Step 3 — Configure your environment

```bash
cp .env.example .env
```

Edit `.env` and fill in at minimum:

```env
OBSIDIAN_AUTH_TOKEN=<token from step 1>
VAULT_NAME=My Vault
VAULT_HOST_PATH=./vault
```

See [Environment Variables](#environment-variables) for all options, or [Multi-Vault Mode](#multi-vault-mode) to sync several vaults. You don't need to edit `compose.yml` for either.

---

### Step 4 — Start continuous sync

```bash
docker compose up -d
```

On first run the container performs a one-time `ob sync-setup` to link the local directory to your remote vault, then enters continuous sync mode. Subsequent restarts skip the setup (detected via `ob sync-status`) and go straight to syncing; the [sync settings](#sync-settings) are still applied on every start. Setup runs again only if the local sync config or its encryption key is missing, or `VAULT_NAME` points at a different vault. If the container cannot tell whether a vault is already set up, it stops with an error instead of setting it up again.

Watch logs:

```bash
docker compose logs -f
```

---

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `OBSIDIAN_AUTH_TOKEN` | Yes | — | Auth token from `get-token` |
| `OBSIDIAN_AUTH_TOKEN_FILE` | No | — | Read the token from a file instead (Docker/Podman secrets) |
| `VAULT_NAME` | Yes (first run) | — | Exact name of the remote Obsidian Sync vault |
| `VAULT_HOST_PATH` | Yes | `./vault` | Host path where vault files will be written |
| `VAULT_PASSWORD` | If E2E enabled | — | Vault end-to-end encryption password (see below) |
| `VAULT_PASSWORD_FILE` | No | — | Read the vault password from a file instead |
| `VAULT_NAME_1`, `VAULT_NAME_2`, … | No | — | Multi-vault mode: sync several vaults, each to a subdirectory (see below) |
| `VAULT_PASSWORD_1`, … | No | — | Per-vault E2E password in multi-vault mode (`_FILE` variants also work) |
| `SYNC_ONESHOT` | No | — | `true` = sync once and exit instead of running continuously |
| `PUID` | No | `1000` | UID that will own synced files on the host (see below) |
| `PGID` | No | `1000` | GID that will own synced files on the host (see below) |
| `VAULT_PATH` | No | `/vault` | In-container mount path (advanced) |
| `DEVICE_NAME` | No | `obsidian-docker` | Label shown in Obsidian Sync history |
| `CONFLICT_STRATEGY` | No | `merge` | `merge` or `conflict` |
| `EXCLUDED_FOLDERS` | No | none | Comma-separated vault folders to skip |
| `FILE_TYPES` | No | `image,audio,video,pdf` | Attachment types to sync: `image,audio,video,pdf,unsupported`. A list replaces the default |
| `SYNC_MODE` | No | `bidirectional` | `bidirectional`, `pull-only` (download only, ignore local changes), or `mirror-remote` (download only, revert local changes) |
| `SYNC_CONFIGS` | No | none (config syncing off) | Config categories to sync: `app,appearance,appearance-data,hotkey,core-plugin,core-plugin-data,community-plugin,community-plugin-data` |
| `CONFIG_DIR` | No | `.obsidian` | Vault config directory name |
| `GHCR_REPO` | No | — | Override image repository when self-building |

### How Compose uses `.env`

`compose.yml` passes every variable in `.env` to the container. Without a `.env` file, `docker compose` stops with an error.

`.env` is the only source of container settings. **Shell variables do not override it:** `VAULT_NAME=x docker compose up` used to change the vault and no longer does. Edit `.env` instead, or for a single run pass `-e` to `docker compose run`, as in [One-Shot Mode](#one-shot-mode). `VAULT_HOST_PATH` and `GHCR_REPO` are used by `compose.yml` itself, so the shell can still override those.

Put values containing `$` in single quotes, for example `VAULT_PASSWORD='pa$sword'` ([why](#end-to-end-encryption-vault_password)).

### Sync settings

The environment controls `DEVICE_NAME`, `CONFLICT_STRATEGY`, `EXCLUDED_FOLDERS`, `FILE_TYPES`, `SYNC_MODE`, `SYNC_CONFIGS` and `CONFIG_DIR`. They are applied to every vault on each start, and one that is unset or empty goes back to the default above.

> **⚠️ Before you upgrade or remove a setting:**
>
> - **Changes made by hand with `ob sync-config` are reset on the next start.** Set them in the environment instead.
> - **Clearing or loosening a filter can overwrite local edits.** When `EXCLUDED_FOLDERS`, `FILE_TYPES` or `SYNC_CONFIGS` starts allowing more files, `ob` queues those files for download from the server, which could replace edits you made to the local copies. The same applies to synced config files when `CONFIG_DIR` changes. Back up local copies you have edited first. Restarting with unchanged settings queues nothing.
> - **Removing `SYNC_MODE` turns on two-way sync.** After `pull-only`, local changes and deletions that were being ignored can then be sent to the server.

---

## Multi-Vault Mode

To sync more than one vault from a single container, use numbered variables in `.env` instead of `VAULT_NAME`:

```env
VAULT_NAME_1=Personal
VAULT_NAME_2=Work
VAULT_PASSWORD_2='work-pa$sword'
```

Number the vaults from 1 without gaps: vaults after a missing number are not synced. Only end-to-end encrypted vaults need a password, either as `VAULT_PASSWORD_<n>` or from a file with [`VAULT_PASSWORD_<n>_FILE`](#secrets-_file-variables). Put a password containing `$` in single quotes.

Each vault syncs to a subdirectory of the vault volume named after the vault (e.g. `./vault/Personal`, `./vault/Work`). Shared settings (`DEVICE_NAME`, `CONFLICT_STRATEGY`, `SYNC_MODE`, etc.) apply to every vault. If any vault's sync process exits, the container stops the others straight away and exits non-zero, so the restart policy can bring everything back up.

`VAULT_NAME` is ignored when numbered variables are present.

---

## One-Shot Mode

Set `SYNC_ONESHOT=true` to run a single sync per configured vault and exit (exit code `1` if any vault failed). Useful for cron jobs, systemd timers, or Kubernetes CronJobs:

```bash
docker compose run --rm -e SYNC_ONESHOT=true obsidian-sync
```

Pair with `restart: "no"` if you set it permanently in compose.

Stopping the container during a one-shot run stops the current sync and skips the remaining vaults. The exit code is then `143` (`SIGTERM`, as sent by `docker stop`) or `130` (`SIGINT`, Ctrl-C), because not every vault was synced.

---

## Secrets (`*_FILE` variables)

Instead of putting credentials in environment variables (visible in `docker inspect`), point `OBSIDIAN_AUTH_TOKEN_FILE` / `VAULT_PASSWORD_FILE` (or `VAULT_PASSWORD_<n>_FILE` in multi-vault mode) at a file — e.g. a Docker/Podman secret mounted at `/run/secrets/...`. Setting both the plain and `_FILE` variant of the same variable is an error.

### Docker Compose example

Create the secret files (mode 600, and keep the directory out of version control):

```bash
mkdir -p secrets
install -m 600 /dev/null secrets/obsidian_token.txt
install -m 600 /dev/null secrets/vault_password.txt
# then paste the token / vault encryption password into each file
```

Declare them in `compose.yml` (uncomment the ready-made blocks):

```yaml
services:
  obsidian-sync:
    # ...
    secrets:
      - obsidian_token
      - vault_password

secrets:
  obsidian_token:
    file: ./secrets/obsidian_token.txt
  vault_password:
    file: ./secrets/vault_password.txt
```

Then in `.env`, point the `_FILE` variables at the mounted secrets and leave the plain variables empty:

```env
OBSIDIAN_AUTH_TOKEN=
OBSIDIAN_AUTH_TOKEN_FILE=/run/secrets/obsidian_token
VAULT_PASSWORD=
VAULT_PASSWORD_FILE=/run/secrets/vault_password
```

> **Note:** the secret file should contain only the credential itself. A single trailing newline is fine (editors usually add one), but avoid extra whitespace or comments.

**Multi-vault:** add one secret per encrypted vault and reference them with numbered variables, e.g. `VAULT_PASSWORD_1_FILE=/run/secrets/vault_password_1`.

**Docker Swarm:** the same `_FILE` variables work with Swarm-managed secrets — create them with `docker secret create obsidian_token -` and reference them by `external: true` in the stack file; they mount at `/run/secrets/<name>` just like file-based secrets.

**Podman:** `podman secret create` + `podman run --secret obsidian_token,mode=0400` mounts the secret at `/run/secrets/obsidian_token`, so the same `_FILE` values apply.

---

## Rotating the token

`get-token` always asks you to log in and prints a new token, even when the container already has one, so your existing settings can stay in place:

```bash
docker compose run --rm obsidian-sync get-token
```

If Compose cannot start the container, for example because the secret file is missing, use the `docker run` or `podman run` command from [Step 1](#step-1--get-your-auth-token-one-time) instead. It needs no settings.

Then put the new token where the old one was, and recreate the container so it is read:

- **`.env`:** update `OBSIDIAN_AUTH_TOKEN`, then run `docker compose up -d`.
- **Secret file:** replace the file's contents with the new token, then run `docker compose up -d --force-recreate`. Compose does not notice a changed secret file by itself.
- **Podman quadlet:** update `obsidian-sync.env`, or replace the Podman secret, then run `systemctl --user restart obsidian-sync`.

If the login fails, no token is printed and the one you have is left alone. `get-token` does not sign out the old token.

---

## Healthcheck

The image ships a `HEALTHCHECK` (checked every 60s, with a 120s start period). **Healthy** means that:

- continuous sync (`ob sync --continuous`) is running, so setup and the sync settings have finished; and
- `ob sync-status` succeeds for every configured vault, so each has a usable local sync configuration.

It does not prove that files are reaching Obsidian Sync. `ob sync-status` only reads local state, so an expired token or a lost connection still looks healthy while the sync process is running. Check the logs for those. Inspect the status with:

```bash
docker inspect --format '{{.State.Health.Status}}' obsidian-sync
```

The Podman quadlet wires the same check via `HealthCmd=`; add `Notify=healthy` to the unit if you want systemd to consider the service started only after the first passing check, once continuous sync is running. In one-shot mode the check always passes.

---

## Security

- The container starts as root only to fix vault ownership, then drops to `PUID:PGID` (via `su-exec`) before running any `ob` command.
- CLI state (auth token cache, sync device identity, sync database) lives under `XDG_CONFIG_HOME=/data/config` on a dedicated `/data` volume; everything else writable is on a `/run` tmpfs. Nothing is written to the image filesystem, so `compose.yml` runs the container with a **read-only root filesystem**, `no-new-privileges`, and all capabilities dropped except the handful needed (`SETUID`, `SETGID`, `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `KILL`). The quadlet sets `ReadOnly=true` and `NoNewPrivileges=true` likewise.
- Because `/data` persists, the container re-uses the same registered sync device across restarts and recreates instead of registering a new device in your Obsidian Sync account each time. Remove the `sync-state` volume if you ever want a factory-fresh state (the container will register as a new device on next start).
- Prefer `*_FILE` secrets over plain env vars so the token doesn't appear in `docker inspect` output.

---

## File Ownership (PUID / PGID)

By default the container process drops to UID/GID `1000:1000` before writing any files, so vault files on the host are owned by that user. Set `PUID` and `PGID` in `.env` to match whichever host user should own the files.

**Regular Docker** (daemon runs as root):

```bash
# Find your UID and GID
id
# uid=1000(you) gid=1000(you) ...
```

```env
PUID=1000
PGID=1000
```

**Rootless Docker** (daemon runs as your user):

In rootless mode, container UID 0 already maps to the host user running the daemon — so files written by "root" inside the container land as your user on the host. Set both to `0`:

```env
PUID=0
PGID=0
```

Setting any other UID in rootless mode will map to a sub-UID from `/etc/subuid` (typically a high number like `100999`), which is almost certainly not what you want.

---

## End-to-End Encryption (VAULT_PASSWORD)

Obsidian Sync supports optional end-to-end encryption with a separate vault password. If your vault has this enabled, `ob sync-setup` will fail to authenticate until the password is provided.

**To check:** In the Obsidian desktop app, go to **Settings → Sync** and look for an "Encryption password" field — if it's present and set, E2E is active.

Add the password to your `.env`:

```env
VAULT_PASSWORD=your-vault-encryption-password
```

Or, better, provide it as a Docker secret via `VAULT_PASSWORD_FILE` so it never appears in `docker inspect` — see [Secrets](#secrets-_file-variables).

> **Note:** `VAULT_PASSWORD` is the *vault encryption password* you chose in Obsidian, not your Obsidian account password. They are separate credentials.

> **⚠️ Passwords containing `$`:** Docker Compose interpolates `.env` files, so a bare `$` in the value (e.g. `pa$sword`) is treated as the start of a variable reference and silently stripped, truncating your password. If your password contains a `$`, wrap it in single quotes so Compose treats it literally:
>
> ```env
> VAULT_PASSWORD='pa$sword'
> ```
>
> The same applies to `VAULT_PASSWORD_1`, `VAULT_PASSWORD_2`, … in multi-vault mode. Passwords provided via `*_FILE` secrets are read verbatim and don't need escaping.

---

## Using a Pre-Built Image vs. Building Locally

### Pre-built (recommended)

Images are published to the GitHub Container Registry on every push to `main`, and automatically whenever a new `obsidian-headless` version is released on npm (a daily workflow checks and rebuilds).

```yaml
# compose.yml already points to:
image: ghcr.io/crosbyh/obsidian-headless-sync-docker:latest
```

A version tag means "this `obsidian-headless` version with the newest scripts", so it can move:

| Tag | Contains | Moves |
|---|---|---|
| `:latest` | The newest `obsidian-headless` version | On every push to `main` and every new version |
| `:0.0.14` | That exact `obsidian-headless` version | On every push to `main` while it is the newest version |
| `:0.0` | The newest `0.0.x` version | On every push to `main` and every new `0.0.x` version, while `0.0` is the newest series |
| `:sha-9e608b4` | The build of that commit on `main` | Only if that commit's build is run again |

Once a newer version is released, pushes to `main` no longer update the older version's tag. A maintainer can still rebuild it by hand.

To pin an image that never changes, use its digest instead of a tag. Find the digest of an image you have pulled:

```bash
docker image inspect --format '{{index .RepoDigests 0}}' ghcr.io/crosbyh/obsidian-headless-sync-docker:latest
```

Then put the whole output in `compose.yml`:

```yaml
image: ghcr.io/crosbyh/obsidian-headless-sync-docker@sha256:<digest>
```

A pinned image gets no fixes until you change the digest.

### Build locally

```bash
docker build -t obsidian-headless-sync-docker .
```

Then update `compose.yml` to use `image: obsidian-headless-sync-docker`.

---

## Podman Quadlet (systemd)

A ready-made quadlet unit file (`obsidian-sync.container`) is included for running the container as a systemd service under rootless Podman.

### Install

```bash
# Copy the quadlet into the user systemd search path
mkdir -p ~/.config/containers/systemd
cp obsidian-sync.container ~/.config/containers/systemd/

# Create a secrets file (mode 600 keeps your token private)
mkdir -p ~/.config/obsidian-sync
install -m 600 /dev/null ~/.config/obsidian-sync/obsidian-sync.env
```

Populate `~/.config/obsidian-sync/obsidian-sync.env` with at minimum:

```env
OBSIDIAN_AUTH_TOKEN=<token from get-token>
VAULT_NAME=My Vault
```

Optional keys. The unit file sets `PUID`, `PGID`, `VAULT_PATH`, `DEVICE_NAME` and `CONFLICT_STRATEGY` in `Environment=` lines, which override this file. To change one of those, edit its line in the unit file, or delete the line and set it here:

```env
VAULT_PASSWORD=
PUID=0
PGID=0
DEVICE_NAME=obsidian-podman
CONFLICT_STRATEGY=merge
EXCLUDED_FOLDERS=
FILE_TYPES=
SYNC_MODE=
SYNC_CONFIGS=
CONFIG_DIR=
SYNC_ONESHOT=
OBSIDIAN_AUTH_TOKEN_FILE=
VAULT_PASSWORD_FILE=
```

### Start

```bash
systemctl --user daemon-reload
systemctl --user start obsidian-sync
systemctl --user status obsidian-sync
```

Watch logs:

```bash
journalctl --user -u obsidian-sync -f
```

### Automatic image updates

Enable the built-in Podman auto-update timer to pull new images from ghcr on a schedule:

```bash
systemctl --user enable --now podman-auto-update.timer
```

The unit also sets `Pull=newer`, so it will fetch a newer image from ghcr.io each time the service restarts.

### File ownership

The unit defaults to `PUID=0` / `PGID=0`, which is correct for rootless Podman — container root maps to your host user. For system-wide (root) Podman, change those lines in the unit file to the UID/GID of the vault owner.

### Vault location

By default the vault is stored at `~/obsidian-vault`. To use a different path, edit the `Volume=` line in the unit file before copying it:

```ini
Volume=/path/to/your/vault:/vault:z
```

---

## Updating the Image

```bash
docker compose pull
docker compose up -d
```

---

## Stopping

```bash
docker compose down
```

The container passes the stop signal to every sync process at once and waits for them to finish. Docker kills whatever is still running after 10 seconds; if a sync needs longer, set [`stop_grace_period`](https://docs.docker.com/reference/compose-file/services/#stop_grace_period) in `compose.yml`.

Your vault files remain on disk at `VAULT_HOST_PATH`.

---

## Troubleshooting

**Container exits immediately**
- Check that `OBSIDIAN_AUTH_TOKEN` and `VAULT_NAME` are set: `docker compose config`

**"Vault not found" error on setup**
- Confirm the vault name matches exactly (case-sensitive): run `ob sync-list-remote` as shown in Step 2.

**"could not apply the settings for vault ..."**
- `ob` could not save the optional settings, usually because it rejected one, so the container stopped without syncing. The message from `ob` just above this error gives the reason, for example `Invalid sync mode: "pull_only"` (it should be `pull-only`).
- Correct it in `.env` using the values under [Environment Variables](#environment-variables), then run `docker compose up -d`. With a restart policy, the container keeps restarting and repeating the error until you do.

**"no vault has been configured at ..., and VAULT_NAME is not set"**
- `VAULT_NAME` can only be left out once a vault has been set up. Set it in `.env` and run `docker compose up -d`. If you had already set one up, check that the `/data` volume is still mounted.

**"the encryption key for the vault at ... is missing"**
- The vault has to be set up again, which needs its name. Set `VAULT_NAME` in `.env`, and `VAULT_PASSWORD` if the vault uses end-to-end encryption, then run `docker compose up -d`.

**"could not tell whether vault ... is already set up"**
- `ob sync-status` failed unexpectedly or gave an answer that makes no sense, so the container stopped before changing anything. Running setup again could overwrite local edits. What `ob` reported is printed below the error.
- If the error names a `config.json`, that saved vault config is empty, damaged or unreadable. `ob` treats such a file as if it did not exist, so the container cannot tell which vault it belongs to. Restore it from a backup of the `/data` volume. Without a backup, first copy any local edits you want to keep, because the vault is then set up again and server files may replace them. Then remove the file, using the path from the error:
  ```bash
  docker compose run --rm obsidian-sync rm -f /data/config/obsidian-headless/sync/<vault id>/config.json
  ```
- Otherwise check that the `/data` volume is mounted, readable and not full, then start the container again.

**"Failed to validate password" on setup**
- Your vault has end-to-end encryption enabled. Set `VAULT_PASSWORD` in `.env` to the encryption password from **Obsidian → Settings → Sync**. This is distinct from your Obsidian account password.
- If the password contains a `$` character, make sure it's wrapped in single quotes in `.env` (e.g. `VAULT_PASSWORD='pa$sword'`), otherwise Compose's variable interpolation will silently truncate it. Run `docker compose config` and check the resolved `VAULT_PASSWORD` value matches what you expect. The output shows each literal `$` as `$$`.

**Vault files owned by wrong user / permission denied**
- Set `PUID` and `PGID` in `.env` to the UID/GID of the host user who should own the files (`id` will show your current values).
- For rootless Docker, set both to `0`.

**Sync stops after a while**
- The `restart: unless-stopped` policy in `compose.yml` will restart the container automatically.

**Token expired / login required**
- Get a new token and recreate the container: see [Rotating the token](#rotating-the-token).

---

## Running the Tests

```bash
node --test tests/*.test.js tests/contract/*.test.js tests/compose/*.test.js
```

This runs the real startup, healthcheck and `get-token` scripts against a stub `ob`. The contract tests need a real `ob` and are skipped without one. The Compose tests need `docker compose`, but no running Docker daemon; leave them out if you don't have it. The rest needs Linux and Node 22+, but not root, Docker or an Obsidian account. Install `busybox` to test with the same shell as the image, and `pgrep` (`procps` on Debian and Ubuntu) if your BusyBox does not include it. See [tests/README.md](tests/README.md) for how to provide it and how to add a test.

---

## License

MIT
