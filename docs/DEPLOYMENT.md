# GitHub -> VPS deployment

This procedure is intended for the production VPS with Docker Compose and Nginx Proxy Manager already installed. Sentinel does not publish the database, Redis, API, or dashboard directly on host ports.

## Deployment model

GitHub Actions builds two images:

- `runtime`: API, bot, and web;
- `migrate`: one-shot image for `prisma migrate deploy`.

Images are published to `ghcr.io/haxurus/sentinel`, and the VPS receives **immutable digest references** (`@sha256:...`).

SSH deployment uses the dedicated `sentinel-deploy` user. Its `authorized_keys` entry uses a forced-command and `restrict`, so it cannot open a shell, perform port forwarding, or run arbitrary commands.

## 1. Generate the GitHub Actions key

From a trusted machine:

```bash
ssh-keygen -t ed25519 -a 100 -f sentinel_deploy -C "sentinel-github-actions"
```

This creates:

- `sentinel_deploy` - **private**, to be stored only in GitHub Secrets;
- `sentinel_deploy.pub` - public, to be copied temporarily to the VPS for installation.

Do not reuse your personal administrative SSH key.

## 2. Install the Sentinel infrastructure on the VPS

### SSH preflight when using `AllowUsers`

If `sshd -T` shows an `AllowUsers` directive, explicitly add `sentinel-deploy` to the same directive before running the installer. Do not remove the restriction.

VPS01 example:

```text
AllowUsers user007 sentinel-deploy
```

Then validate and reload SSH without closing the current administrative session:

```bash
sudo sshd -t
sudo systemctl reload ssh
sudo sshd -T | grep '^allowusers'
```

The installer refuses to continue if it detects an `AllowUsers` policy that does not include `sentinel-deploy`.

Temporarily clone the repository and run the installer as root:

```bash
git clone https://github.com/haxurus/Sentinel.git /tmp/Sentinel
cd /tmp/Sentinel
sudo ./ops/install-vps.sh /path/to/sentinel_deploy.pub
```

The installer:

- creates `/srv/docker/sentinel` as root-only;
- creates the `sentinel-deploy` user;
- installs the SSH forced-command;
- installs the root-owned `/usr/local/sbin/sentinel-deploy`;
- creates random internal secrets;
- creates empty files for the Discord/OAuth tokens;
- installs the production Compose configuration;
- installs the persistent egress firewall;
- verifies that the Docker network `proxy_net` exists.

To update **only the static infrastructure** later, after reviewing it:

```bash
cd /tmp/Sentinel
git pull --ff-only
sudo ./ops/install-vps.sh
```

Without an argument, the existing deploy key is preserved.

## 3. Configure the VPS

Edit non-secret settings:

```bash
sudoedit /srv/docker/sentinel/.env
```

Example:

```dotenv
DISCORD_CLIENT_ID=123456789012345678
PUBLIC_BASE_URL=https://sentinel.example.com/backend
WEB_URL=https://sentinel.example.com
POSTGRES_ADMIN_USER=sentinel_owner
POSTGRES_DB=sentinel_audit
LOG_LEVEL=info
```

Enter the two Discord secrets without passing them on the command line:

```bash
sudoedit /srv/docker/sentinel/secrets/discord_token
sudoedit /srv/docker/sentinel/secrets/discord_client_secret
```

The remaining secrets are generated automatically by the installer.

Verify permissions:

```bash
sudo find /srv/docker/sentinel/secrets -maxdepth 1 -type f -printf '%m %u:%g %p\n'
```

`postgres_admin_password` remains `600 root:root`. Secrets read by the API/bot containers are `640 root:1000`: the `/srv/docker/sentinel/secrets` directory remains `700 root:root`, so normal host users cannot traverse it, while the non-root `node` process inside the containers (gid 1000) can read the secret bind mounts.

## 4. Configure Nginx Proxy Manager

The `edge` container joins the external Docker network `proxy_net` with the alias:

```text
sentinel-edge
```

Create a Proxy Host in Nginx Proxy Manager:

- Scheme: `http`
- Forward Hostname/IP: `sentinel-edge`
- Forward Port: `8080`
- Websockets: optional
- SSL: according to the policy already used on the VPS

NPM sees only the small edge proxy. The `web` container is not connected directly to `proxy_net` and receives no secrets.

## 5. Configure Discord OAuth2

In the Discord Developer Portal, add:

```text
https://sentinel.example.com/backend/auth/discord/callback
```

The value must match `PUBLIC_BASE_URL` exactly.

### Linked Roles (plan roles in a server)

Sentinel can give the buyer of a plan a role in a server through Discord
Linked Roles. The bot registers a single metadata field, `plan_level`
(0 none, 1 Plus, 2 Pro, 3 Brand, compared with "equal"), at every start.

1. Add a second redirect URI: `https://sentinel.example.com/backend/linked-role/callback`.
2. Set **Linked Roles Verification URL** (General Information) to
   `https://sentinel.example.com/backend/linked-role`.
3. In the server: Server Settings → Roles → the role → Links → Add requirement
   → Sentinel → "Sentinel plan" equal to 1, 2 or 3.

Members connect once by opening the role. Plan sync updates the value when a
purchase starts, changes or ends; only the buyer of a guild subscription
counts, never manual plans.

## 6. Configure GitHub

First create the GitHub **`production` environment**, restrict it to the `main` branch, and, when available, require at least one reviewer. Then add the following secrets **inside the `production` environment** (not as general repository secrets):

- `VPS_HOST` - VPS hostname or IPv4 address;
- `VPS_PORT` - normally `22`;
- `VPS_DEPLOY_KEY` - complete contents of the private `sentinel_deploy` key;
- `VPS_KNOWN_HOSTS` - verified SSH host key for the VPS.

For `VPS_KNOWN_HOSTS`, obtain the key directly from the VPS and build a verified known_hosts line. With port 22:

```text
vps.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA...
```

If an IP address is used in the `VPS_HOST` secret, the first column must contain that same IP. For non-standard ports, use `[host]:port` syntax.

Do not use `StrictHostKeyChecking=no`, and do not trust an unverified `ssh-keyscan` executed inside CI.

Also create the repository variable:

```text
ENABLE_VPS_DEPLOY=true
```

Until this variable is `true`, the workflow builds/pushes the images but does not contact the VPS.

### `production` environment

The `production` environment is a security boundary: it must allow deployment only from `main`. If supported by the GitHub plan in use, also require approval/reviewer. This prevents an arbitrary branch from automatically receiving the production SSH secrets.

## 7. GHCR

Images are published as Container packages in GitHub Container Registry.

Because the repository is public, the simplest setup is to make the `haxurus/sentinel` package public as well. In that case, the VPS can run `docker pull` without GitHub credentials.

If the package must remain private, log in to GHCR once on the VPS with a **read-only packages token**, and keep the Docker credentials only under the root account.

## 8. First deployment

After completing the previous steps, a push/merge to `main` starts:

1. the full CI pipeline (`verify`): build and typecheck, unit tests, migrations and database privilege checks on a fresh PostgreSQL, Compose/Nginx validation, image build and smoke test — nothing below runs if it fails;
2. runtime and migration image builds;
3. BuildKit SBOM and provenance;
4. push to GHCR;
5. deployment of immutable digests through the restricted SSH command, which:
   - refuses to start if less than 3 GiB are free on `/var/lib/docker` (it first tries to prune old Sentinel images below 5 GiB);
   - takes a pre-deploy database backup if a database already exists;
   - pulls the images, runs migrations and database role hardening, starts the stack;
   - waits for API, bot, web and edge health checks;
   - removes Sentinel images that belong neither to the current nor to the previous release.

If services do not become healthy within the expected window, the script attempts to restore the previous application image.

> Pruning matters: every release pulls 1-2 GB of images. On 2026-10-06 images that were never removed filled the disk and stopped PostgreSQL.

## Updating the VPS infrastructure files

Files under `deploy/`, `ops/` and `security/` are installed by hand and are **not** updated by the application deploy. After a reviewed change, either re-run the installer from an up-to-date checkout:

```bash
sudo ./ops/install-vps.sh /path/to/sentinel_deploy.pub
```

or update a single file pinned to a commit and verify it before installing, for example the deploy wrapper:

```bash
curl -fsSL -o /tmp/sentinel-deploy https://raw.githubusercontent.com/haxurus/Sentinel/<commit-sha>/ops/sentinel-deploy
sha256sum /tmp/sentinel-deploy   # compare with: git show <commit-sha>:ops/sentinel-deploy | sha256sum
sudo install -o root -g root -m 755 /tmp/sentinel-deploy /usr/local/sbin/sentinel-deploy
```

## Installation access and status notifications

- The hosted bot is open to every server: **Public Bot** must be enabled in the Discord Developer Portal. The website's "Add" buttons link straight to the Discord authorisation page.
- Blacklisted servers and installers (super console → Blacklist) are left immediately.
- `SUPER_ADMIN_USER_ID` selects the super console owner; `INVITE_ALLOWED_USER_IDS` is only used to derive it when it is not set.
- Choose the status channel in **Super console → Notifications** and send a test message.

## 9. Rollback

From GitHub:

**Actions -> Rollback production -> Run workflow**

Or from the VPS:

```bash
sudo /usr/local/sbin/sentinel-deploy rollback
```

The script alternates between the current and previous releases recorded in root-only files.

### Migration note

Automatic rollback cannot magically reverse a destructive migration. Migrations must follow an expand/contract approach:

1. add compatible schema;
2. deploy new code;
3. migrate data if necessary;
4. remove obsolete columns/tables only in a later release, once rollback no longer depends on them.

### Backups

Before every deployment after the first one, a PostgreSQL dump is stored in `/srv/docker/sentinel/backups/` with root-only permissions and a local retention of 14 days. The dump is **encrypted with [age](https://age-encryption.org)** while it is written, so it never touches the disk in clear; the private key stays off the VPS. Without a valid key, `sentinel-deploy` refuses to deploy.

One-time setup:

1. On your computer, create the key pair and keep the file somewhere safe (password manager or encrypted storage); without it the backups cannot be restored:

   ```bash
   age-keygen -o sentinel-backup.key
   ```

   The command prints the public key, `age1…`.
2. On the VPS, install age and store the public key:

   ```bash
   sudo apt install age
   echo 'age1…' | sudo tee /srv/docker/sentinel/backup-recipients.txt
   sudo chmod 600 /srv/docker/sentinel/backup-recipients.txt
   ```
3. Only then install the updated `sentinel-deploy`. At the first encrypted backup, the older unencrypted `.dump` files are deleted.

Restore (copy the backup and the key to a trusted machine, or pipe the key in for the duration of the command):

```bash
age -d -i sentinel-backup.key predeploy-YYYYMMDDTHHMMSSZ.dump.age > restore.dump
pg_restore --clean --if-exists -d "$DATABASE_URL" restore.dump
shred -u restore.dump
```

## Monitoring

- **Super console → Monitoring:** bot status, *down*/*restored* alarms to a Discord webhook (set it there) and the instance event feed.
- **Super console → Logs:** latest bot and API log lines, redacted, in memory only.
- **Docker logs** are capped by the Compose file (`json-file`, 5 × 10 MB per service). After updating `deploy/docker-compose.prod.yml`, reinstall it on the VPS and recreate the containers.
- **External monitor:** check `https://<host>/backend/health` (API and database) and `https://<host>/backend/health/bot` (bot connected to Discord) from a service outside the VPS.

## 10. Repository protection

Configured on GitHub for `haxurus/Sentinel`:

- **Ruleset "Protect main":** changes only through pull requests, the `Typecheck, tests and migrations` and `Compose and container images` checks must pass, unresolved review threads block the merge, force pushes and branch deletion are blocked. No bypass.
- **Environment `production`:** deployments allowed only from `main`; it holds the VPS secrets.
- **Secret scanning with push protection**, **CodeQL** code scanning (default setup), **Dependabot** alerts and security updates, **private vulnerability reporting**.
- **Actions:** `GITHUB_TOKEN` read-only by default and unable to approve pull requests, every action must be pinned to a full commit SHA, workflows from outside contributors need approval.

Changes to `deploy/`, `ops/`, `security/`, `.github/workflows/` and migrations should always be reviewed carefully: they reach production or the VPS.

## 11. Shutting down the hosted instance

The Discord Developer Terms require deleting all collected data when an application stops operating. To shut the hosted instance down for good:

1. Unpublish the Discord subscription SKUs and tell subscribers in advance (see the terms of service).
2. Announce the shutdown on the support server and the website, giving server administrators time to export their history.
3. Stop the stack: `docker compose --project-name sentinel -f /srv/docker/sentinel/docker-compose.yml down -v` (the `-v` deletes the database and Redis volumes).
4. Delete `/srv/docker/sentinel/backups/`, the secrets in `/srv/docker/sentinel/secrets/` and the container images.
5. Reset the bot token and the OAuth client secret in the Developer Portal, then delete the application or remove the bot from every server.
6. Revoke the deploy key on the VPS and the GitHub `production` secrets.
