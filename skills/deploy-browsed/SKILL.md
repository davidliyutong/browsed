---
name: deploy-browsed
description: Deploy and operate browsed, a self-hosted platform serving isolated, persistent Chromium instances through a NetBird-only web console, on a Linux Docker host. Use when a user wants to install, configure, verify, upgrade or troubleshoot browsed (repo davidliyutong/browsed, images ghcr.io/davidliyutong/browsed-*).
---

# Deploying browsed

This skill gives you two things: the decisions to settle with the user, and the project-specific facts that are not obvious without reading the source. The repository files are authoritative, so read them at the version you deploy:

- `deploy/docker-compose.yml`
- `deploy/.env.example`
- `README.md`
- `docs/ARCHITECTURE.md`

## What runs

- **`nb-ingress`:** joins the user's NetBird network as a userspace peer and proxies to the console's Unix socket.
- **`console`:** the web UI, API and control plane. It has no TCP listener and manages browsers through the host's `/var/run/docker.sock`.
- **Browser containers (`browsed-browser-<id>`, one per browser):** each has its own `browsed-profile-<id>` volume. The console creates them; they are **not** part of the Compose project.

The security model rests on four invariants. If a request conflicts with one, explain the trade-off to the user; don't quietly work around it.

- No published host ports, host networking or extra privileges. NetBird is the only way in.
- The setup key and `/var/lib/netbird` belong to `nb-ingress` alone.
- The console listens only on its Unix socket.
- The console's access to `docker.sock` is root-equivalent on the host.

## Settle with the user before acting

Present the options, recommend one with a reason, and let the user choose. Items marked ⚠ are hard to change later.

1. **Host: dedicated or shared.**
   - `docker.sock` gives the console root-equivalent control of the host.
   - browsed manages and reconciles every `browsed.managed=true` container on the host, and the `browsed-browser-<id>` / `browsed-profile-<id>` names are host-global.
   - So a second install, or a trial stack, on the same host will interfere with the first.
2. **⚠ Access path.** This determines `PUBLIC_URL`.
   - **A. HTTPS through a TLS-terminating reverse proxy that is a NetBird peer**, for example NetBird Reverse Proxy.
     - Gives a secure context, so the browser's native clipboard API works.
     - The proxy needs WebSocket support and long idle timeouts.
     - Set `TRUSTED_PROXY_CIDRS` to the proxy's NetBird CIDR so `sessions.peer_ip` records the leftmost valid `X-Forwarded-For` client IP (otherwise it records the proxy's mesh IP).
   - **B. Plain HTTP to the peer's NetBird FQDN or IP**, still encrypted by WireGuard.
     - Simplest option.
     - No native clipboard API; the built-in manual clipboard box still works.
     - The FQDN is known only after the peer registers.
3. **NetBird setup.**
   - Cloud or self-hosted (`NB_MANAGEMENT_URL`).
   - A setup key that is **not ephemeral**: ephemeral peers are deleted while offline.
   - The peer name (`NB_HOSTNAME`).
   - The group and access policy that let users reach the peer on TCP 80.
4. **Image source and tag.**
   - Published tags: `vX.Y.Z` and `X.Y.Z` are fixed; `X.Y`, `latest`, `edge` and `sha-*` move. Moving tags make browser upgrades manual (see Facts).
   - Local build (`make bake` / `docker-bake.hcl`): builds for the host architecture only, needs buildx, and requires checking out the matching tag first.
5. **Where the files live.**
   - A full checkout at the chosen tag allows local builds and diffs on upgrade.
   - Fetching only `deploy/` is lighter.
   - Either way, keep the deploy files in step with the image version.
6. **⚠ Compose project name.**
   - Volume names derive from it, e.g. `<project>_browsed-console`.
   - The Compose file sets no `name:`, so the default is the directory name; `make up` gives `deploy`.
   - For an existing install, reuse its name.
7. **Setup key delivery.**
   - `NB_SETUP_KEY` in `.env`: simple, but visible in `docker inspect`.
   - A Compose secret through `NB_SETUP_KEY_FILE`: needs an override file, and the secret file must be readable by uid 1000.
   - Also agree whether the user types the key themselves (which keeps it out of your transcript) and whether to remove it once the peer has registered.
8. **⚠ `APP_SECRET`.**
   - Auto-generated: stored in the console volume, so backing up that volume backs it up too.
   - Externally managed: must never change afterwards. It signs sessions and encrypts the OIDC client secret and each browser's VNC secrets.
9. **Chromium sandbox.**
   - Default: `--no-sandbox`, relying on the container's hardening.
   - Alternative: a seccomp profile through `CHROMIUM_SECCOMP_PROFILE`. None ships with the repo.
10. **Capacity.**
    - Per-browser defaults are 2 GiB RAM, 2 CPU, 1 GiB `/dev/shm` and a 2 GiB transfer quota, adjustable in Admin → Settings.
    - `MAX_UPLOAD_MB` caps the size of a single upload.
    - Size the host for the expected number of concurrent browsers.
11. **Sign-in.**
    - Local password + TOTP, or OIDC with callback `${PUBLIC_URL}/api/auth/oidc/callback`.
    - Whether to disable password login once OIDC works.
12. **Backups:** whether to set them up, and where they are stored (see Facts for what they contain).
13. **Trial first?** The loopback trial (below) or straight to NetBird.

## Facts that trip agents

- **The console never pulls images.** The default browser image, and any per-browser image, must already exist on the host daemon, or browser create/start fails with `No such image`.
- **`PUBLIC_URL` must equal the address-bar origin.** It sets the session cookie's `Secure` flag and the OIDC redirect URI. An `https` `PUBLIC_URL` opened over `http` makes login silently bounce back. There is no Origin check beyond that.
- **`TRUSTED_PROXY_CIDRS` controls forwarded client IPs.** When the upstream reverse proxy's NetBird IP matches a CIDR here, `nb-ingress` validates and forwards `X-Forwarded-For` / `X-Forwarded-Proto` / `X-Forwarded-Host` and the console records the leftmost valid client IP in `sessions.peer_ip`; otherwise it strips spoofed `X-Forwarded-*` headers and records the direct peer's mesh IP (`X-NetBird-Peer-IP`).
- **Docker must be rootful.** Compose bind-mounts `/var/run/docker.sock`, and `DOCKER_GID` must be that socket's gid.
- **nb-ingress startup and identity.**
  - It starts only after the console is healthy.
  - The peer identity persists in `<project>_browsed-netbird`, so later starts need no key.
  - If `NB_SETUP_KEY_FILE` is set, that file must exist: clear the variable before deleting the file.
  - `NB_START_TIMEOUT` (default 60s) is not passed through by Compose. Add it in an override for slow management servers.
- **Bootstrap secret.**
  - It appears in the console log after `No admin yet` and in `/data/bootstrap-secret`, unless `BOOTSTRAP_SECRET` was set.
  - It works only until the first admin is created at `${PUBLIC_URL}/setup`.
- **Browser containers live outside Compose.**
  - `docker compose down` (even with `-v`) leaves them and their profile volumes alone.
  - They keep running while the console is down.
  - Their restart policy is `no`, so after a host reboot they stay stopped until started from the console.
- **Browser upgrades are per browser.** Each browser stores its own image, and its container is recreated only when its spec (image string, resources, …) changes. Re-pulling a moving tag therefore updates nothing: change each browser's image in Admin → Browsers and restart it. The profile is kept.
- **The admin-saved default image wins.** Saving any browser default in Admin → Settings also stores the current default image in the database. From then on, `DEFAULT_BROWSER_IMAGE` in `.env` is ignored.
- **`CHROMIUM_SECCOMP_PROFILE` is a path inside the console container**, so bind-mount the host seccomp JSON into `console` (via `deploy/docker-compose.yml` or an override) and set the container path. An unreadable or invalid JSON profile—or an unreachable Docker socket in UDS mode—fails closed on startup (`fatal startup error: ...`) instead of reporting healthy.
- **Host path discovery.** The console finds the host paths of its socket and transfer volumes by inspecting its own container through `$HOSTNAME`. Don't set `hostname:` on the console. If discovery fails, use `DOCKER_SOCKETS_HOST_DIR` and `DOCKER_TRANSFERS_HOST_DIR`.
- **The browser network must have `enable_icc=false`.** The console creates it that way, but only warns if a pre-existing network lacks the option.
- **What backups hold.**
  - Console volume: SQLite (WAL) plus the generated secrets. Stop the console for a consistent copy.
  - NetBird volume: the peer's private key.
  - Profile volumes: live login cookies.
  - Treat backups as secrets. Restored files must be owned by uid 1000.
- **Rollback.** A newer console may migrate the database in ways an older one can't read. Keep a console-volume backup from before each upgrade.
- **`make up-local-test` / `make down-local-test`** isolate themselves with `--env-file /dev/null`, `-p browsed-local-test`, and `DOCKER_BROWSER_NETWORK=browsed-local-test-browser-egress`, so `down-local-test` (`down -v`) leaves a production `deploy` stack's volumes and networks alone. The same-host `browsed.managed=true` caveat from decision 1 still applies to browser containers.

## Verify

- `nb-ingress` logs `nb-ingress listening exclusively on NetBird userspace overlay`.
- The console answers on its socket, with no port needed. Check `setup_required` and that `public_url` matches:

  ```bash
  docker compose exec -T console node -e 'require("node:http").get({socketPath:"/run/console/http.sock",path:"/api/info"},r=>{let b="";r.on("data",d=>b+=d);r.on("end",()=>console.log(r.statusCode,b))}).on("error",e=>{console.error(e.message);process.exit(1)})'
  ```

- No container of the stack, and no `browsed.managed=true` container, has published ports.
- From a NetBird-connected device (usually the user's, not yours), `${PUBLIC_URL}/api/health` returns `{"ok":true}`.
- After setup, the user creates and opens one browser as a smoke test.

## Troubleshooting

| Log / symptom | Cause |
| --- | --- |
| `NB_SETUP_KEY_FILE or NB_SETUP_KEY is required (no usable persisted NetBird identity …)` | No key and no stored identity: a fresh or lost `browsed-netbird` volume. |
| `read NB_SETUP_KEY_FILE …` | The secret is not mounted, or uid 1000 cannot read it. |
| `start netbird overlay: …` | Management unreachable, wrong `NB_MANAGEMENT_URL`, or the key is expired, used up, revoked or ephemeral. |
| `fatal startup error:` with `docker socket error … EACCES` | Wrong `DOCKER_GID` (console fails closed in UDS mode). |
| `fatal startup error: RuntimeConfigError:` naming `CHROMIUM_SECCOMP_PROFILE` | Unreadable or invalid JSON at the container path (mount the host file into `console`). |
| `No such image` | The browser image is not on the host. |
| `timed out waiting for VNC socket` / `terminated before VNC socket became ready` | Check `docker logs browsed-browser-<id>` for `FATAL` lines. Otherwise host path discovery failed: see `DOCKER_*_HOST_DIR`. |
| `network '…' exists without enable_icc="false"` | A pre-existing network. Stop the browsers, remove the network and restart the console. |
| Login bounces back to the login page | `PUBLIC_URL` ≠ the origin in the address bar. |
| OIDC or browsers broken after editing `.env` | `APP_SECRET` changed. |

## Loopback trial (no NetBird)

`deploy/docker-compose.local-test.yml` disables `nb-ingress` and adds a proxy on `127.0.0.1:${LOCAL_TEST_PORT:-18080}`. Unless you supply `APP_SECRET` and `BOOTSTRAP_SECRET`, it falls back to fixed test values, so use it for evaluation only.

Run it with:

- its own project name and its own `DOCKER_BROWSER_NETWORK`
- `PUBLIC_URL=http://127.0.0.1:<port>`

On a remote host, reach it through an SSH tunnel. The same-host caveats from decision 1 apply.

## References

- `docs/ARCHITECTURE.md`: topology, invariants, storage.
- `docs/API.md`: the HTTP/WS API, for scripting users and browsers.
- `deploy/.env.example`: every deployment variable.
