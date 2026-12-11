# browsed Architecture

`browsed` is a self-hosted remote browser platform that lets a team access isolated, persistent browser instances running in another region through a single NetBird-only web console.

This document records the system architecture, security boundaries, extensibility interfaces, and phased roadmap. The HTTP and WebSocket contract lives in [`docs/API.md`](API.md).

---

## 1. Goals & Non-Goals

### Goals

- **Single unified entry point**: team members authenticate to one web console over NetBird and interact with remote browser instances directly in their browser via noVNC.
- **Strict isolation by construction**:
  - Only the ingress component joins NetBird.
  - Zero ports published on the Docker host (`ports:` is never used).
  - Zero TCP/UDP listening sockets on any container's `eth0` interface.
  - Zero privileged Linux capabilities (`cap_drop: [ALL]`, no `CAP_NET_ADMIN`, no `/dev/net/tun`).
  - Browser instances cannot reach one another, the console, or NetBird credentials.
- **Role-based and many-to-many access control**:
  - Global two-tier roles (`admin` / `user`) with OIDC sign-in (modeled after `blift`).
  - Per-browser many-to-many grants with at least two server-enforced access levels: `viewer` (read-only) and `operator` (interactive).
- **Persistent state**: browser profiles (cookies, sessions, bookmarks, extensions), console metadata, and NetBird peer identity survive restarts and image upgrades.
- **Clean evolution paths**:
  - Phase 1 runs all containers on a single Docker host using Chromium + TigerVNC/noVNC + lightweight exclusive control handoff.
  - Core boundaries (`Runtime`, `Transport`, `StreamAdapter`, `CollabPolicy`) are abstracted from day one to support Kubernetes / multi-region nodes, additional browser engines, alternative streaming protocols (e.g. KasmVNC, WebRTC), and richer collaboration modes (concurrent input, partitioned regions/keymaps).

### Non-Goals (Phase 1)

- Public internet exposure without NetBird.
- Full Linux desktop environments, terminal/SSH access, or user shell inside browser containers.
- Multi-tenant billing, enterprise SIEM pipelines, or native VNC client exposure (noVNC only in Phase 1).

---

## 2. System Topology & Security Boundaries

### 2.1 Phase 1 Topology (Single Docker Host)

TLS is terminated upstream by NetBird Reverse Proxy (or an upstream NetBird-reachable gateway), forwarding HTTP/WebSocket traffic over the NetBird mesh to `nb-ingress`.

```text
Team Member Browser (local region, HTTPS / WSS)
        │  TLS terminated by NetBird Reverse Proxy
        ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Remote Region Host (Docker Engine, 0 host ports, 0 privileged caps)     │
│                                                                         │
│  ┌────────────────────────────────────┐                                 │
│  │ nb-ingress (Go, userspace NetBird) │◄── vol: browsed-netbird         │
│  │  • netbird/client/embed            │    (/var/lib/netbird)           │
│  │  • embed.ListenTCP(":80") ONLY     │───► net: ingress-egress         │
│  │  • 0 listeners on eth0             │     (NetBird control/relay)     │
│  └─────────────────┬──────────────────┘                                 │
│                    │ UDS: /run/console/http.sock                        │
│                    ▼                                                    │
│  ┌────────────────────────────────────┐                                 │
│  │ console (Hono + React/Kumo+SQLite) │◄── vol: browsed-console (/data) │
│  │  • 0 listeners on eth0             │◄── /var/run/docker.sock         │
│  │  • OIDC + Admin/User + Authz       │───► net: console-egress         │
│  │  • DockerRuntime + Transport       │     (OIDC IdP egress, icc=false)│
│  │  • WS-RFB Proxy + SessionHub       │                                 │
│  └───────┬───────────────────┬────────┘                                 │
│          │ UDS + Transfer    │ UDS + Transfer                           │
│          │ /run/browsers/a/  │ /run/browsers/b/                         │
│          ▼                   ▼                                          │
│  ┌────────────────┐  ┌────────────────┐   ◄ Pairwise isolated           │
│  │ browser-a      │  │ browser-b      │     • 0 TCP/UDP listeners       │
│  │ Openbox + Xvnc │  │ Openbox + Xvnc │     • No NetBird binary/keys    │
│  │ Chromium       │  │ Chromium       │     • Dedicated profile volume  │
│  │ vol: profile-a │  │ vol: profile-b │     • Dedicated socket/xfer dir │
│  └───────┬────────┘  └───────┬────────┘                                 │
│          └─────────┬─────────┘                                          │
│                    ▼                                                    │
│      Docker Bridge: browser-egress (enable_icc=false)                   │
│                    │  Outbound internet only; container-to-container    │
│                    │  traffic dropped at bridge level                   │
│                    ▼                                                    │
│           Remote Region Internet / Target Websites                      │
└─────────────────────────────────────────────────────────────────────────┘
```

### 2.2 Security Invariants

These properties are treated as hard invariants and verified by automated hardening tests:

| Invariant | Mechanism |
| --- | --- |
| **Zero host ports** | No `ports:` mappings anywhere in `deploy/docker-compose.yml` or dynamically created containers. |
| **Zero `eth0` inbound listeners** | `nb-ingress` listens exclusively on gVisor userspace netstack (`embed.ListenTCP`); `console` listens exclusively on `/run/console/http.sock`; every browser's `Xvnc` runs with `-rfbunixpath /run/vnc/vnc.sock -rfbport -1 -nolisten tcp`. |
| **Zero kernel capabilities** | `nb-ingress`, `console`, and every `browser-*` container run with `cap_drop: [ALL]` and `no-new-privileges:true`. No `CAP_NET_ADMIN` and no `/dev/net/tun`. |
| **NetBird credential isolation** | Only `nb-ingress` receives `NB_SETUP_KEY` (or `NB_SETUP_KEY_FILE`) and mounts `/var/lib/netbird`. Neither `console` nor browser containers can read NetBird keys or state. |
| **Browser-to-browser isolation** | All browsers attach to `browser-egress` with `com.docker.network.bridge.enable_icc: "false"`, have zero network listeners, and mount only their own `<id>` socket/transfer directories and `browsed-profile-<id>` volume. |
| **Browser-to-console isolation** | Browsers are not on `console-egress` or `ingress-egress`, and `console` has no TCP listening socket. |
| **Fail-closed startup & auth** | `nb-ingress` refuses to serve if NetBird registration fails; `console` fails closed on startup if Docker runtime initialization or `CHROMIUM_SECCOMP_PROFILE` validation fails, denies unknown sessions, and returns `404` for browsers a user is not authorized to access; RFB proxy drops unpermitted client-to-server frames and closes on unknown opcodes. |
| **Label-scoped Docker operations** | `DockerRuntime` attaches `browsed.managed=true` and `browsed.browser_id=<id>` to every container and volume it creates, and refuses to inspect/start/stop/remove any unmanaged resource. |

---

## 3. Component Design

### 3.1 `nb-ingress` (Userspace NetBird Ingress)

A small static Go binary (`CGO_ENABLED=0`) built on `github.com/netbirdio/netbird/client/embed`.

- **Why `client/embed` over NetBird CLI netstack**: CLI netstack mode requires `NB_ENABLE_NETSTACK_LOCAL_FORWARDING` for inbound connections, which broadly exposes localhost ports. `embed.Client.ListenTCP` exposes **only** the single explicit HTTP listener proxied to `console`.
- **Identity persistence**: `embed.Options` explicitly sets `ConfigPath: /var/lib/netbird/config.json` and `StatePath: /var/lib/netbird/state.json` on a persistent volume. Leaving these unset in userspace mode would keep identity in memory and re-register a new peer on every restart.
- **Configuration**:
  - `NB_SETUP_KEY` or `NB_SETUP_KEY_FILE` (preferred for secret hygiene; consumed on first registration, cleared from env).
  - `NB_MANAGEMENT_URL` (supports self-hosted NetBird).
  - `NB_HOSTNAME` (peer name visible in NetBird dashboard, default `browsed-console`).
  - `INGRESS_LISTEN_ADDR` (default `:80` inside the NetBird overlay).
  - `UPSTREAM_URL` (default `unix:///run/console/http.sock`; also accepts `http://host:port` for future Kubernetes sidecar deployment).
  - `TRUSTED_PROXY_CIDRS` (optional comma-separated CIDRs; when the WireGuard peer IP matches a trusted upstream reverse proxy such as NetBird Reverse Proxy, `nb-ingress` validates and forwards `X-Forwarded-For` / `X-Forwarded-Proto` / `X-Forwarded-Host` while always setting `X-NetBird-Peer-IP` unconditionally, and `console` records the leftmost valid forwarded client IP in `sessions.peer_ip`, falling back to `X-NetBird-Peer-IP` for direct NetBird peers; spoofed `X-Forwarded-*` headers from untrusted peers are stripped by `nb-ingress`).
- **Proxy behavior**:
  - Uses Go's `httputil.ReverseProxy` with `FlushInterval: -1` and native WebSocket upgrade support over Unix domain socket (`http.Transport.DialContext` dialing `unix`) so RFB and control WebSockets stream with minimal latency.
  - Graceful shutdown on `SIGTERM`/`SIGINT` drains listeners and closes the embedded NetBird client cleanly.

### 3.2 `console/server` (Control Plane & Stream Proxy)

Modeled on `blift/server`: **TypeScript, Hono, `node:sqlite`, `jose`**, running on Node.js 24 with zero external database dependencies.

Responsibilities:
1. **Authentication & Users** (aligned with `blift`):
   - One-off `/setup` bootstrap using `BOOTSTRAP_SECRET` (auto-generated into `/data` if unset) to create the initial `admin`.
   - OIDC login (`/api/auth/oidc/start` & `/callback`) with PKCE (`S256`), `nonce`, signed JWT state cookie, auto-discovery, `admin_group` promotion, and AES-GCM encrypted `client_secret` keyed from `APP_SECRET`.
   - Optional local password + TOTP MFA; opaque session tokens stored as SHA-256 only (`browsed_session` HttpOnly cookie, `Secure` derived from `PUBLIC_URL`).
   - `PUBLIC_URL` (e.g. `https://browsed.internal.example.com`) is the source of truth for OIDC `redirect_uri`, cookie security flags, and WebSocket origins behind NetBird Reverse Proxy.
2. **Browser Lifecycle Management (`DockerRuntime`)**:
   - Communicates directly with `/var/run/docker.sock` via Node's native `http.request({ socketPath })` — no Docker CLI binary or bloated client SDK inside the container.
   - **Host path self-discovery**: on startup, inspects its own container mounts (`GET /containers/$HOSTNAME/json`) to resolve the host backing paths for `/run/browsers` (sockets) and `/var/lib/browsed/transfers` (file exchange), overridable via `DOCKER_SOCKETS_HOST_DIR` and `DOCKER_TRANSFERS_HOST_DIR`.
   - Ensures the `browser-egress` bridge network exists with `com.docker.network.bridge.enable_icc: "false"`.
   - Reconciles SQLite records against Docker container states on startup.
3. **Many-to-Many Authorization**:
   - `browser_members(browser_id, user_id, role)` where `role ∈ {"viewer", "operator"}`.
   - Every browser endpoint goes through a single guard `loadBrowser(c, id, needRole)`:
     - `admin` implicitly acts with full `operator` + management rights on every browser.
     - Non-members receive `404` (never `403`) so browser IDs do not leak.
     - `viewer` requesting an `operator`-only operation receives `403`.
4. **Real-Time `SessionHub` & WS-RFB Proxy**:
   - Maintains in-memory presence, active controller state, and open WebSocket handles per browser.
   - Immediately terminates or downgrades live WebSocket connections when a member's permission is revoked/downgraded, a user is disabled, or a browser is stopped/deleted.
5. **Isolated File Transfer API**:
   - Streams downloads from and uploads to each browser's isolated transfer directory with strict traversal and symlink defenses (see Section 6).

### 3.3 `console/web` (Web UI)

Modeled directly after `blift/web`:
- **Stack**: React 19, Vite, Tailwind v4, `@cloudflare/kumo`, `@phosphor-icons/react`, `react-router` 7, `@novnc/novnc`.
- **Visual language**: Cloudflare Dashboard aesthetic via `@cloudflare/kumo` components and semantic tokens only (`bg-kumo-base`, `text-kumo-subtle`, `border-kumo-line`, etc.; dark/light via `data-mode`, no raw Tailwind palette colors or `dark:` overrides).
- **Internationalization**: bilingual English + Simplified Chinese (`en.ts` / `zh.ts` typed against `en.ts`, accessed via `useT()`).
- **Embedded Remote Browser Workspace** (no raw noVNC iframe):
  - Mounts `@novnc/novnc`'s `RFB` canvas directly inside a Kumo workspace layout.
  - Collapsible top bar displaying: browser name & health badge, live online participants with active controller indicator, **"Take Control" / "Release Control"** button (or read-only lock badge for `viewer`), **Clipboard** popover, **Files** drawer (downloads & uploads for `operator`), display scaling (`Fit` / `1:1` / `Dynamic Resize` for active controller), and fullscreen toggle.
- **Admin views**:
  - Browsers management (create/edit/start/stop/restart/delete, resource limits, image/kind selection, member authorization matrix).
  - Users management (create, role toggle `admin`/`user`, disable/enable, reset password, view browser assignments).
  - System settings (site name, OIDC configuration & discovery test, default browser resource limits & policies).

### 3.4 Browser Images (`images/browser-base` & `images/browser-chromium`)

Follows `idekube-container`'s `docker-bake.hcl` + layered image pattern for multi-architecture (`linux/amd64`, `linux/arm64`) builds and single-source version pinning.

#### `images/browser-base`

- Base OS: `debian:bookworm-slim` (native `amd64` + `arm64` official apt packages for `tigervnc-standalone-server` and `chromium`, no third-party PPA required).
- Process supervision: `tini` + `supervisord` (`stdout`/`stderr` streamed cleanly to container logs).
- Minimal GUI stack:
  - `tigervnc-standalone-server` (`Xvnc`) + `tigervnc-tools` (`vncconfig` for X11 ↔ Extended Clipboard sync).
  - `openbox` with a minimal `rc.xml` rule forcing normal browser windows to launch borderless and maximized while still properly managing OAuth popups, file pickers, focus, and XRandR dynamic resize.
  - `dbus-x11`, `fonts-noto-cjk`, `fonts-noto-color-emoji`, `fonts-liberation`.
- Non-root runtime user `browser` (`uid=1000`, `gid=1000`).
- `Xvnc` command:
  ```text
  Xvnc :1 -rfbunixpath /run/vnc/vnc.sock -rfbunixmode 0660 -rfbport -1 -nolisten tcp \
    -geometry <WIDTH>x<HEIGHT> -depth 24 -AlwaysShared=1 \
    -SecurityTypes VncAuth -PasswordFile /tmp/.vncpasswd
  ```
- **Bootstrap password handoff**: before starting a browser container, `DockerRuntime` writes a temporary `0600` bootstrap secret file inside the browser's dedicated `/run/vnc/.vncpasswd.init` containing the 2-line TigerVNC password pair (`interact` + `viewOnly`). The browser entrypoint copies it to `/tmp/.vncpasswd` (`0600`), unlinks `/run/vnc/.vncpasswd.init`, removes stale `/tmp/.X*-lock` and `/run/vnc/vnc.sock`, then execs `tini -- supervisord`. VNC passwords never appear in `docker inspect` environment variables.

#### `images/browser-chromium`

- `FROM target:browser-base`.
- Installs Debian's official `chromium` package.
- Entrypoint pre-start hooks:
  - Cleans stale `SingletonLock`, `SingletonSocket`, and `SingletonCookie` from `/data/profile` so crashes or restarts never wedge persistent profiles.
  - Renders `/etc/chromium/policies/managed/browsed.json` from runtime config (e.g., `DownloadDirectory: "/data/files/downloads"`, optional startup URLs, language, policy toggles).
- Chromium launch profile:
  - Runs with `--user-data-dir=/data/profile`, `--start-maximized`, `--no-first-run`, `--no-default-browser-check`, `--disable-background-networking`, `--disable-component-update`.
  - **Sandbox strategy**: Phase 1 defaults to `--no-sandbox` (security relies on the outer container boundary: non-root user, `cap_drop: [ALL]`, `no-new-privileges`, `enable_icc=false`, memory/CPU/PID caps, dedicated volumes). Setting `CHROMIUM_SECCOMP_PROFILE` to the path of a custom seccomp JSON profile **bind-mounted inside the `console` container** (e.g. `/etc/browsed/seccomp-chrome.json`, not a raw host path) passes that profile to Docker so Chromium runs with its internal user-namespace sandbox enabled without `--no-sandbox`. If the configured file is unreadable or invalid JSON, `console` fails closed on startup.
  - Supervised by `supervisord` with `autorestart=true`: if a user closes the last tab/window, Chromium restarts automatically on the same persistent profile.

---

## 4. Extensibility Abstractions

Four explicit TypeScript interfaces isolate Phase 1 choices from the rest of the console:

```ts
// 1. Container / Pod lifecycle orchestration
interface BrowserRuntime {
  readonly type: "docker" | "kubernetes" | "remote-agent";
  init(): Promise<void>;
  create(spec: BrowserSpec): Promise<RuntimeHandle>;
  start(handle: RuntimeHandle, bootstrap: BootstrapSecrets): Promise<void>;
  stop(handle: RuntimeHandle): Promise<void>;
  restart(handle: RuntimeHandle, bootstrap: BootstrapSecrets): Promise<void>;
  remove(handle: RuntimeHandle, opts: { deleteData: boolean }): Promise<void>;
  inspect(handle: RuntimeHandle): Promise<RuntimeStatus>;
  reconcile(known: BrowserRecord[]): Promise<ReconcileResult>;
  files(handle: RuntimeHandle): BrowserFileStore;
}

// 2. Data-plane connectivity between console and browser instance
interface BrowserTransport {
  readonly scheme: "unix" | "tcp" | "tls";
  dial(uri: string, signal?: AbortSignal): Promise<Duplex>;
}

// 3. Remote display streaming protocol adapter
interface StreamAdapter {
  readonly protocol: "rfb-novnc" | "kasmvnc" | "webrtc";
  attach(ctx: StreamContext): Promise<void>;
}

// 4. Multi-user input arbitration policy
interface CollabPolicy {
  readonly mode: "exclusive" | "concurrent" | "partitioned";
  canSendInput(session: LiveSession, event: InputEvent): boolean;
  canResize(session: LiveSession): boolean;
  canWriteClipboard(session: LiveSession): boolean;
  canReadClipboard(session: LiveSession): boolean;
}
```

| Future Evolution | Components Changed | Untouched |
| --- | --- | --- |
| Migrate to Kubernetes / multi-region nodes | Add `KubernetesRuntime` / `RemoteAgentRuntime` + `TcpTransport` / `TlsTransport` | Auth, OIDC, RBAC, UI, `SessionHub`, `CollabPolicy` |
| Migrate from noVNC to KasmVNC or WebRTC | Add `StreamAdapter` + matching browser base image + frontend viewer component | `Runtime`, `Transport`, Auth, RBAC, File Transfer |
| Add Firefox / Chrome / GPU-accelerated browser | Add `images/browser-firefox` (or `-chrome`, `-gpu`) + register kind in console | Everything else |
| Add concurrent or partitioned collaboration (e.g. multiplayer games) | Add `ConcurrentCollabPolicy` / `PartitionedCollabPolicy` (coordinate/keymap rules in RFB gate) | `Runtime`, `Transport`, Auth, Browser images |

---

## 5. Server-Enforced Permissions & Collaboration

### 5.1 Defense-in-Depth for `viewer` vs `operator`

Relying on client-side `rfb.viewOnly = true` is insufficient because any user can craft WebSocket RFB frames. `browsed` enforces permissions at **two independent layers**:

1. **Upstream VncAuth Role Binding**:
   - The console's `RfbNoVncAdapter` speaks RFB `SecurityType=None (1)` to the browser client (already authenticated via `browsed_session` cookie on the WebSocket upgrade).
   - Toward `Xvnc`, the adapter performs the RFB `VncAuth (2)` DES challenge-response transparently using:
     - the instance's `viewOnly` password for `viewer` sessions (so `Xvnc` itself rejects all input and resize messages across every RFB extension), and
     - the instance's `interact` password for `operator` sessions.
2. **Console RFB Frame Gate (Default-Deny Allowlist)**:
   - After `ServerInit`, every client-to-server RFB message is framed by type:
     - **Always permitted** (required to view the stream): `SetPixelFormat (0)`, `SetEncodings (2)`, `FramebufferUpdateRequest (3)`, `EnableContinuousUpdates (150)`, `ClientFence (248)`.
     - **Controller-gated** (evaluated via `CollabPolicy` per frame): `KeyEvent (4)`, `PointerEvent (5)`, `ClientCutText (6)` (including Extended Clipboard negative-length payloads), `SetDesktopSize (251)`, `QEMU Client Message (255)`.
     - **Unknown message types** from a non-controlling client: terminate connection (fail-closed) rather than blindly forwarding.
   - Server-to-client `ServerCutText (3)` (including Extended Clipboard) is **stripped** for sessions where `canReadClipboard` is false (default: `viewer` and non-controlling `operator`), preventing clipboard secret leakage across observers.

### 5.2 Lightweight Control Handoff (`exclusive` mode)

- Multiple `viewer` and `operator` users may watch the same browser simultaneously (`Xvnc -AlwaysShared=1`).
- When the first `operator` connects to a browser with no controller, `SessionHub` automatically grants them the control lock.
- Additional `operator`s join in **standby** (view-only at the RFB gate) and see who holds control in the top bar.
- Clicking **Take Control** sends a `take_control` message over the control WebSocket; `SessionHub` atomically reassigns `controllerSessionId` and broadcasts updated presence/control state.
  - Because `operator` sockets are already authenticated with the interactive VncAuth upstream and gated in memory, **control switches instantaneously with zero WebSocket reconnection and zero screen flicker**.
- When the active controller disconnects or clicks **Release Control**, control returns to idle (or can be claimed by any connected `operator`).
- Only the active controller's viewport triggers remote XRandR resize (`SetDesktopSize`); all other connected clients scale smoothly on the client canvas, avoiding resize thrashing.

---

## 6. Clipboard & File Transfer

### 6.1 Bidirectional Clipboard

- Uses TigerVNC Extended Clipboard (UTF-8) bridged via `vncconfig` inside the browser container and `@novnc/novnc` on the web client, ensuring CJK/Unicode text transfers cleanly without Latin-1 corruption.
- Permitted exclusively for the active controller (both inbound paste and outbound copy); blocked for `viewer`s at the RFB gate.
- Because `browsed` is accessed over HTTPS via NetBird Reverse Proxy, the web UI integrates with the browser's native Clipboard API and also provides a manual paste/copy box in the toolbar for restricted browsers.

### 6.2 Browser File Transfer (Downloads Export & Upload Import)

- Enabled per browser via `files_enabled` (default `true`; admins may disable it for strict isolation instances).
- Each browser mounts its own isolated directory `${TRANSFERS_HOST_DIR}/<id>` at `/data/files` with two subdirectories:
  - `/data/files/downloads`: configured as Chromium's default `DownloadDirectory` via Managed Policy.
  - `/data/files/uploads`: mounted read/write so files uploaded via Console appear immediately in Chromium's native file picker.
- **Permissions**: `operator` (and `admin`) can list, download, upload, and delete files for authorized browsers; `viewer` receives `403`.
- **Untrusted-browser filesystem hardening**:
  - Chromium runs in a browser container and is treated as untrusted relative to `console`.
  - Every file read/write/delete in `console/server` strictly validates filenames (no `/`, `\`, control chars, `.`, `..`), opens descriptors with `O_NOFOLLOW`, verifies `fstat` is a regular file (never a symlink, FIFO, or device node), and checks canonical containment under `/var/lib/browsed/transfers/<id>/{downloads,uploads}`.
  - All downloads are served with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'`.
  - Per-browser transfer directory quota (configurable, default `2 GiB`) and single-upload size limit prevent disk exhaustion.

---

## 7. Persistence & Data Model

### 7.1 Persistent Storage Inventory

| Volume / Path | Mounted In | Contents | Lifecycle |
| --- | --- | --- | --- |
| `browsed-netbird` (`/var/lib/netbird`) | `nb-ingress` | NetBird WireGuard key, `config.json`, `state.json` | Permanent (preserves Peer IP/FQDN) |
| `browsed-console` (`/data`) | `console` | SQLite DB (`browsed.db`), `APP_SECRET`, one-off `BOOTSTRAP_SECRET` | Permanent |
| `browsed-console-sock` (`/run/console`) | `nb-ingress`, `console` | `http.sock` (`0660`) | Ephemeral runtime IPC |
| `browsed-browser-socks` (`/run/browsers`) | `console` (root), `browser-<id>` (`<id>:/run/vnc`) | Per-browser `vnc.sock` (`0660`) | Ephemeral runtime IPC |
| `browsed-transfers` (`/var/lib/browsed/transfers`) | `console` (root), `browser-<id>` (`<id>:/data/files`) | Per-browser `downloads/` & `uploads/` | Tied to browser lifecycle |
| `browsed-profile-<id>` (`/data/profile`) | `browser-<id>` only | Chromium `--user-data-dir` (cookies, logins, bookmarks, extensions) | Preserved across restarts/upgrades; deleted only on browser removal |

### 7.2 SQLite Schema Summary

Uses `blift`'s append-only migration runner on `node:sqlite` (WAL mode, no ORM, explicit referential cleanup):

- **`settings(key, value, updated_at)`**: JSON settings — `site_name`, `oidc` (`enabled`, `issuer`, `client_id`, `client_secret` AES-GCM encrypted, `scopes`, `admin_group`, `button_label`, `auto_register`), `defaults` (default browser image, resolution, memory/CPU/shm limits, transfer quota).
- **`users(id, username, email, display_name, password_hash, oidc_sub, role, status, totp_secret, totp_enabled, created_at, last_login_at)`**: global role `admin` | `user`, status `active` | `disabled`.
- **`sessions(id, user_id, name, peer_ip, mfa_pending, mfa_failures, created_at, expires_at, last_used_at)`**: `id` is SHA-256 of the opaque session token; `peer_ip` records the leftmost valid forwarded client IP from `X-Forwarded-For` when requests arrive via a proxy matching `TRUSTED_PROXY_CIDRS`, falling back to `X-NetBird-Peer-IP` for direct NetBird peers (spoofed headers from untrusted peers are stripped by `nb-ingress`).
- **`browsers(id, name, description, kind, image, status, runtime_type, runtime_ref, transport_uri, stream_protocol, collab_mode, files_enabled, config_json, vnc_secrets_enc, volume_name, last_error, created_by, created_at, updated_at)`**:
  - `status`: `creating` | `running` | `stopped` | `error` | `deleting`.
  - `vnc_secrets_enc`: AES-GCM encrypted `{ interact, viewOnly }` internal VNC credentials.
- **`browser_members(browser_id, user_id, role, created_at, updated_at)`**:
  - `PRIMARY KEY (browser_id, user_id)`, `INDEX (user_id)`.
  - `role`: `viewer` | `operator`.

---

## 8. Repository Layout, Build & Testing

### 8.1 Monorepo Structure

```text
browsed/
├── .github/
│   ├── workflows/
│   │   ├── ci.yml             # PR & push CI (static lint, Go/Node unit tests, full E2E)
│   │   └── publish.yml        # Native amd64+arm64 GHCR publish, E2E gate, GitHub Release
│   └── pull_request_template.md
├── .hadolint.yaml             # Dockerfile linting policy
├── LICENSE                    # MIT License
├── renovate.json              # Renovate config (bake pins, Actions, Go, pnpm, uv)
├── docker-bake.hcl            # Centralized multi-arch targets & Renovate version pins
├── Makefile                   # install, dev, test, bake, compose-config, test-e2e
├── nb-ingress/                # Go userspace NetBird ingress (client/embed)
│   ├── cmd/nb-ingress/
│   ├── internal/
│   ├── Dockerfile
│   └── go.mod
├── console/
│   ├── server/                # TypeScript, Hono, node:sqlite, OIDC, DockerRuntime, RFB Proxy
│   ├── web/                   # React 19, Vite, Tailwind v4, @cloudflare/kumo, @novnc/novnc
│   └── Dockerfile
├── images/
│   ├── browser-base/          # Debian + Openbox + TigerVNC (UDS) + fonts + tini + supervisord
│   └── browser-chromium/      # Chromium + Managed Policies + lock cleanup
├── deploy/
│   ├── docker-compose.yml     # Zero host ports: nb-ingress + console + isolated networks
│   ├── docker-compose.local-test.yml
│   └── .env.example
├── docs/
│   ├── ARCHITECTURE.md        # This document
│   └── API.md                 # Single-source-of-truth HTTP & WebSocket contract
└── tests/
    ├── pyproject.toml         # uv-managed pytest + Playwright hardening & E2E suite
    ├── conftest.py
    └── test_00_*.py .. test_06_*.py
```

### 8.2 Build & Release Conventions

- **Canonical repository**: `https://github.com/davidliyutong/browsed`
- **Centralized `docker-bake.hcl`** (from `idekube-container`): all upstream versions pinned in one place with Renovate annotations; native `linux/amd64` (`ubuntu-24.04`) + `linux/arm64` (`ubuntu-24.04-arm`) builds without QEMU; per-arch push by digest → `docker buildx imagetools create` multi-arch merge → `linux/amd64` E2E gate → tag promotion (`edge`, semver, `latest`) and GitHub Release.
- **GHCR image targets**:
  - `ghcr.io/davidliyutong/browsed-ingress` (`nb-ingress`)
  - `ghcr.io/davidliyutong/browsed-console` (`console`)
  - `ghcr.io/davidliyutong/browsed-browser-base` (`images/browser-base`)
  - `ghcr.io/davidliyutong/browsed-browser-chromium` (`images/browser-chromium`)

### 8.3 Verification & Hardening Suite

Before any release, automated tests verify:
1. **Zero network exposure**: inspect running containers (`ss -tuln` / `/proc/net/tcp*`) to prove `nb-ingress`, `console`, and `browser-*` expose zero listening sockets on `eth0` and zero published host ports.
2. **Pairwise isolation**: execute probes from `browser-a` confirming `browser-b`, `console`, and `nb-ingress` are unreachable and `/var/lib/netbird` / other browser volumes are inaccessible.
3. **Server-enforced `viewer` boundary**: craft raw WebSocket RFB `KeyEvent`, `PointerEvent`, `ClientCutText`, and `SetDesktopSize` frames as a `viewer` and assert they are dropped and never mutate the remote Chromium state.
4. **Immediate revocation**: revoke an active `operator`'s access and assert their RFB and control WebSockets close immediately.
5. **File transfer safety**: place a symlink pointing to `/etc/passwd` inside a browser's `downloads/` directory and assert the Console file API rejects it (`403`/`404`) and never leaks host/container files.
6. **Persistence**: set cookies/localStorage in Chromium, restart the browser container, and confirm state survives intact.

---

## 9. Phased Roadmap

### Phase 1 — Single-Host MVP

- `nb-ingress` (Go `netbird/client/embed`, UDS upstream, persistent peer state).
- `images/browser-base` + `images/browser-chromium` (Debian, Openbox, TigerVNC UDS, Chromium, CJK/Emoji fonts, Extended Clipboard, Managed Policies).
- `console/server` (Bootstrap, local auth + TOTP + OIDC, `admin`/`user`, `browser_members` `viewer`/`operator`, `DockerRuntime`, `UnixSocketTransport`, `RfbNoVncAdapter`, `exclusive` control handoff, isolated file export/upload).
- `console/web` (`@cloudflare/kumo` UI, EN/zh-CN i18n, embedded `@novnc/novnc` workspace, presence & Take Control bar, Clipboard & Files drawers, Admin pages).
- `deploy/docker-compose.yml` + `docker-bake.hcl` + smoke & hardening tests.

### Phase 2 — Richer Collaboration & Browser Variants

- Additional `CollabPolicy` modes: `concurrent` (simultaneous multi-operator input) and `partitioned` (region/keymap-based collaborative control).
- Additional browser images (`browser-firefox`, `browser-chrome` for Widevine DRM on amd64, optional GPU/VirtualGL variant).
- Optional OIDC group-to-browser authorization bindings and custom seccomp profile preset for in-container Chromium sandbox.

### Phase 3 — Multi-Node / Kubernetes & Next-Gen Streaming

- `KubernetesRuntime` (StatefulSet/Pod + PVC + strict `NetworkPolicy`) and `RemoteAgentRuntime` (one Console orchestrating browser nodes across multiple geographic regions).
- `TcpTransport` / mTLS transport for cross-host streaming.
- Alternative `StreamAdapter` implementations (KasmVNC / WebRTC with audio and higher frame rates).
