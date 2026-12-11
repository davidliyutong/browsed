<img src="console/web/public/logo.svg" width="64" height="64" alt="browsed logo" />

# browsed

[![ci](https://github.com/davidliyutong/browsed/actions/workflows/ci.yml/badge.svg)](https://github.com/davidliyutong/browsed/actions/workflows/ci.yml)
[![publish](https://github.com/davidliyutong/browsed/actions/workflows/publish.yml/badge.svg)](https://github.com/davidliyutong/browsed/actions/workflows/publish.yml)
[![license](https://img.shields.io/github/license/davidliyutong/browsed)](LICENSE)

**browsed** is a self-hosted remote browser platform for running isolated, persistent Chromium
instances behind a single NetBird-only web console. All inbound traffic enters over a userspace
NetBird WireGuard peer with zero published host ports and zero `eth0` listeners, while users
access authorized browsers in a web UI built with Cloudflare's `@cloudflare/kumo` design system
and an embedded `@novnc/novnc` workspace.

Every browser runs in its own least-privilege container on an ICC-disabled bridge network with a
persistent profile volume, server-enforced `viewer` / `operator` collaboration, bidirectional
UTF-8 clipboard sync, and hardened drag-and-drop file transfer.

![Browser workspace (operator view)](docs/screenshots/workspace-operator.png)

## Features

- **Userspace NetBird ingress (`nb-ingress`).** A single static Go binary built on
  `netbird/client/embed` listens exclusively on the NetBird userspace netstack (`embed.ListenTCP`)
  and proxies over a Unix domain socket to `console`. Zero published host ports, zero `eth0`
  listeners, no `CAP_NET_ADMIN` or `/dev/net/tun`, and fail-closed startup.
- **Least-privilege isolation.** `nb-ingress`, `console`, and every browser container run non-root
  (`1000:1000`) with `cap_drop: [ALL]` and `no-new-privileges:true`. Browser containers attach to a
  dedicated `enable_icc=false` bridge network with isolated profile volumes, Unix-socket VNC
  directories (`Xvnc -rfbunixpath ... -rfbport -1 -nolisten tcp`), and transfer directories.
- **Single sign-on & many-to-many access control.** OIDC with PKCE and auto-discovery (Authentik,
  Keycloak, Okta, …) alongside optional local password accounts with TOTP 2FA and a one-off
  bootstrap secret. Global `admin` / `user` roles pair with many-to-many per-browser `viewer`
  (read-only) and `operator` (interactive) grants, with non-member hiding (`404`) and immediate
  WebSocket revocation (`4003`) on downgrade or removal.
- **Defense-in-depth remote viewing & control.** Embedded `@novnc/novnc` canvas (never an iframe)
  backed by dual-password TigerVNC (`viewOnly` vs `interact`) and a server-side binary RFB frame
  gate. Supports live multi-user presence, zero-reconnect **Take Control / Release Control**, and
  strict server-side gating of input, resize, and clipboard frames (`4008` on unknown opcodes).
- **Bidirectional clipboard.** UTF-8 Extended Clipboard (`ClientCutText` / `ServerCutText`) with
  native browser clipboard sync over HTTPS and a built-in manual clipboard popover fallback, gated
  exclusively to the active controller.
- **Hardened drag-and-drop file transfer.** Slide-over drawer for per-browser uploads and downloads
  with drag-and-drop upload, per-browser transfer quotas, `O_NOFOLLOW` symlink-escape defense, and
  `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and
  `Content-Security-Policy: default-src 'none'` download headers.
- **Persistent browser profiles.** Cookies, logins, bookmarks, and settings persist across container
  restarts and per-browser image upgrades, with automatic `SingletonLock` cleanup on startup.
- **Kumo web console.** Built with React 19 and `@cloudflare/kumo` — searchable user/browser
  pickers, grid and list views, admin overview and settings, English and Chinese (`en` / `zh`), and
  light and dark themes.
- **Multi-arch CI/CD.** Native `linux/amd64` and `linux/arm64` GHCR images via `docker-bake.hcl`
  (zero QEMU), gated by static hardening checks, Go/Node unit tests, and a full Docker + Playwright
  E2E security suite before promoting release tags.

## Screenshots

| | | |
| --- | --- | --- |
| ![Browsers (light)](docs/screenshots/browsers.png) | ![Browsers (dark)](docs/screenshots/browsers-dark.png) | ![Browsers (Chinese)](docs/screenshots/browsers-zh.png) |
| Browser directory (light theme) | Browser directory (dark theme) | Bilingual interface (简体中文) |

| | |
| --- | --- |
| ![Workspace viewer & presence](docs/screenshots/workspace-viewer.png) | ![Drag-and-drop file transfer](docs/screenshots/workspace-files.png) |
| Read-only viewer mode with live participant presence | Per-browser drag-and-drop uploads, downloads, and quota |
| ![Admin browsers](docs/screenshots/admin-browsers.png) | ![Admin members](docs/screenshots/admin-members.png) |
| Admin browser lifecycle, resources, and live status | Searchable Kumo user picker for `viewer` / `operator` grants |
| ![Admin settings](docs/screenshots/admin-settings.png) | ![Sign in](docs/screenshots/login.png) |
| Site identity, OIDC discovery, and default browser specs | SSO-first sign-in with optional local accounts and TOTP 2FA |

## How it works

```mermaid
flowchart LR
  U["User Browser<br/>(HTTPS / WSS)"] -- "NetBird Overlay<br/>(WireGuard)" --> I["nb-ingress<br/>(netbird/client/embed)"]
  I -- "Unix socket<br/>/run/console/http.sock" --> C["console<br/>(Hono + React + SQLite)"]
  C --- DB[("SQLite<br/>/data")]
  C -. "Docker API<br/>/var/run/docker.sock" .-> D["Docker Engine"]
  C -- "UDS RFB +<br/>transfers" --> B1["browser-a<br/>(Chromium + Xvnc)"]
  C -- "UDS RFB +<br/>transfers" --> B2["browser-b<br/>(Chromium + Xvnc)"]
  U -. "OIDC / PKCE" .-> IDP["Identity Provider"]
```

- `nb-ingress` joins your NetBird network in userspace (`embed.ListenTCP`) and holds the only copy
  of `NB_SETUP_KEY` and `/var/lib/netbird`.
- `console` listens strictly on a Unix domain socket, manages labeled `browsed.managed=true`
  containers and profile volumes through Docker, authenticates sessions, and proxies WebSocket
  streams through its RFB frame gate to each browser's VNC Unix socket.
- Each `browser-*` container runs Openbox, Unix-only TigerVNC, `vncconfig`, and Chromium inside an
  `enable_icc=false` bridge network with no listening TCP/UDP ports.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the complete system design and security
invariants, and [docs/API.md](docs/API.md) for the HTTP & WebSocket v1 contract.

## Deployment

Agent deployment skill: [skills/deploy-browsed/SKILL.md](skills/deploy-browsed/SKILL.md)

### Production (Docker Compose + NetBird)

1. Clone the repository (or fetch `deploy/docker-compose.yml` and `deploy/.env.example`) and create
   `deploy/.env`:

   ```sh
   git clone https://github.com/davidliyutong/browsed && cd browsed
   cp deploy/.env.example deploy/.env
   ```

2. Edit `deploy/.env` with your deployment settings (`PUBLIC_URL`, host `DOCKER_GID`, and
   `NB_SETUP_KEY` or `NB_SETUP_KEY_FILE`), then pull the browser image (the console never pulls
   images automatically) and start the stack:

   ```sh
   docker pull ghcr.io/davidliyutong/browsed-browser-chromium:latest
   docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d
   ```

3. Read the one-off bootstrap secret from `console` logs (unless `BOOTSTRAP_SECRET` was set in
   `deploy/.env`) and open `${PUBLIC_URL}/setup` over NetBird to create the initial `admin` account:

   ```sh
   docker compose -f deploy/docker-compose.yml logs console
   ```

### Configuration

All deployment variables are documented in [deploy/.env.example](deploy/.env.example):

| Variable | Description |
| --- | --- |
| `PUBLIC_URL` | Canonical origin seen in the browser (e.g. `https://browsed.example.com`). Drives OIDC `redirect_uri` and cookie `Secure` flag. |
| `DOCKER_GID` | Host group ID of `/var/run/docker.sock` (`stat -c '%g' /var/run/docker.sock`). |
| `NB_SETUP_KEY` / `NB_SETUP_KEY_FILE` | Non-ephemeral NetBird setup key for initial peer registration; identity persists in `browsed-netbird`. |
| `NB_MANAGEMENT_URL` | Optional self-hosted NetBird management URL (leave empty for NetBird Cloud). |
| `NB_HOSTNAME` | Peer hostname registered in NetBird (default: `browsed-console`). |
| `TRUSTED_PROXY_CIDRS` | Optional comma-separated CIDRs of trusted upstream NetBird reverse proxies. When matched, `nb-ingress` validates and forwards `X-Forwarded-For` / `X-Forwarded-Proto` / `X-Forwarded-Host` and `console` records the leftmost forwarded client IP in `sessions.peer_ip` (falling back to `X-NetBird-Peer-IP` for direct peers; spoofed headers from untrusted peers are stripped by `nb-ingress`). |
| `APP_SECRET` | Signs sessions and encrypts OIDC/VNC secrets at rest. Auto-generated in `/data` if unset; keep constant across upgrades. |
| `BOOTSTRAP_SECRET` | One-off secret for `/setup`. Auto-generated and logged on first start when unset; stops working once an admin exists. |
| `DEFAULT_BROWSER_IMAGE` | Default browser image used for new instances (default: `ghcr.io/davidliyutong/browsed-browser-chromium:latest`). |
| `CHROMIUM_SECCOMP_PROFILE` | Optional path **inside the `console` container** (bind-mounted from the host, e.g. `/etc/browsed/seccomp-chrome.json`, not a raw host path) to a seccomp JSON profile so Chromium runs with its internal sandbox instead of `--no-sandbox`. `console` fails closed on startup if the profile is unreadable or invalid JSON. |
| `MAX_UPLOAD_MB` | Optional per-file upload size limit in MiB (in addition to per-browser transfer quota). |

Site branding, OIDC settings, and default browser resources (CPU, RAM, `/dev/shm`, viewport,
transfer quota) are configured in **Administration → Settings**.

### Single sign-on (OIDC)

1. Register a confidential OAuth2/OIDC client in your identity provider (Authentik, Keycloak, Okta,
   etc.) with redirect URI `https://<your-domain>/api/auth/oidc/callback`.
2. In **Administration → Settings → OpenID Connect (OIDC)**, enter the issuer URL, client ID,
   client secret, scopes (`openid profile email`), and optional admin group claim/value, then click
   **Test** to verify discovery.
3. Once verified, you can optionally disable local password sign-in under **General**.

## Container images & CI/CD

Multi-architecture images (`linux/amd64`, `linux/arm64`) are published to GitHub Container Registry
from [docker-bake.hcl](docker-bake.hcl):

| Image | Contents |
| --- | --- |
| `ghcr.io/davidliyutong/browsed-ingress` | Static Go `nb-ingress` userspace NetBird proxy |
| `ghcr.io/davidliyutong/browsed-console` | Node 24 Hono API, SQLite control plane, RFB gate, and Kumo SPA |
| `ghcr.io/davidliyutong/browsed-browser-base` | Debian Bookworm + Openbox + Unix-only TigerVNC + `vncconfig` + `supervisord` |
| `ghcr.io/davidliyutong/browsed-browser-chromium` | Chromium + Managed Policies + `SingletonLock` pre-start hook |

- **CI ([.github/workflows/ci.yml](.github/workflows/ci.yml))**: runs `actionlint`, `shellcheck`,
  `hadolint`, `docker-bake.hcl` / Compose / Renovate validation, static hardening checks, Go
  (`go vet` + `go test -race`) and TypeScript/Vitest unit suites, and the full Docker + Playwright
  E2E security suite.
- **CD ([.github/workflows/publish.yml](.github/workflows/publish.yml))**: builds `linux/amd64`
  (`ubuntu-24.04`) and `linux/arm64` (`ubuntu-24.04-arm`) natively without QEMU, pushes by digest,
  merges multi-arch candidate manifests (`:<version>-staging`), runs the full E2E hardening gate
  against the candidate images, and only then promotes the exact tested digests to `edge` /
  `sha-<short>` (on `main`) or `vX.Y.Z`, `X.Y.Z`, `X.Y`, `latest` plus a GitHub Release (on `v*`
  tags).

Build images locally with Docker Buildx Bake:

```sh
make discover              # inspect resolved docker-bake.hcl JSON plan
make bake                  # build all 4 images locally for the host architecture (--load)
make bake TARGET=browsers  # build only browser-base + browser-chromium
VERSION=v0.1.0 make bake-push
```

## Development

```text
nb-ingress/       Go userspace NetBird ingress proxy (client/embed -> UDS)
console/server/   TypeScript control plane (Node 24, Hono, node:sqlite, ws, jose)
console/web/      Web console SPA (React 19, Vite, @cloudflare/kumo, @novnc/novnc)
images/           Multi-arch browser-base and browser-chromium container images
deploy/           Zero-port docker-compose.yml, .env.example, and local-test override
docs/             ARCHITECTURE.md, API.md, and UI screenshots
skills/           Agent deployment skill (deploy-browsed)
tests/            Full-stack Docker + Playwright E2E and security hardening suite
```

### Local dev & unit tests

```sh
make install        # install console/server & console/web dependencies
make dev            # run API (127.0.0.1:8787) and Vite dev server (:5173)
make test           # typecheck + server Vitest suite + nb-ingress go vet / go test -race
make compose-config # validate deploy/docker-compose.yml
make test-static    # run static manifest & docker-bake.hcl hardening checks
```

### Full-stack E2E & security hardening suite

The `tests/` suite launches the real Docker stack via `deploy/docker-compose.yml` +
`deploy/docker-compose.local-test.yml` (keeping `console` strictly UDS-only behind a loopback test
bridge) and verifies zero host ports / zero `eth0` listeners, ICC-disabled browser isolation, live
Playwright + `@novnc/novnc` collaboration, raw RFB viewer-gate injection (`4008`), immediate
revocation (`4003`), symlink-escape defense (`O_NOFOLLOW`), and profile persistence across restarts:

```sh
make bake           # build local host-arch images first
make test-e2e-deps  # sync uv venv and Playwright Chromium
make test-e2e       # run full Docker + Playwright E2E suite
```

API changes start in [docs/API.md](docs/API.md). See [AGENTS.md](AGENTS.md) for contributor
conventions and non-negotiable security invariants.

## License

[MIT](LICENSE)
