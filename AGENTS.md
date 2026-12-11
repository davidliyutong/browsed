# AGENTS.md — contributor & agent guide for browsed

`browsed` is a self-hosted remote browser platform exposing isolated, persistent Chromium instances through a single NetBird-only web console.

- **Repository**: `https://github.com/davidliyutong/browsed`
- **GHCR Images**:
  - `ghcr.io/davidliyutong/browsed-ingress`
  - `ghcr.io/davidliyutong/browsed-console`
  - `ghcr.io/davidliyutong/browsed-browser-base`
  - `ghcr.io/davidliyutong/browsed-browser-chromium`

## Monorepo Layout

| Path | Contents | Stack |
| --- | --- | --- |
| `nb-ingress/` | Userspace NetBird ingress proxy (`client/embed` -> UDS) | Go 1.26+, `CGO_ENABLED=0` |
| `console/server/` | Control plane, auth/OIDC, `DockerRuntime`, WS-RFB proxy, file transfer | TypeScript, Node 24 (`node:sqlite`), Hono, `ws`, `jose` |
| `console/web/` | Web console SPA + embedded `@novnc/novnc` workspace | React 19, Vite, Tailwind v4, `@cloudflare/kumo`, `react-router` 7 |
| `console/Dockerfile` | Multi-stage image bundling `web/dist` + `server/dist/server.mjs` | `node:24-slim`, non-root `node` |
| `images/browser-base/` | Debian Bookworm + Openbox + TigerVNC (UDS-only) + `vncconfig` + `tini`/`supervisord` | Multi-arch (`amd64`, `arm64`) |
| `images/browser-chromium/` | Chromium + Managed Policies + `SingletonLock` cleanup pre-start hook | `FROM base-image` |
| `deploy/` | Zero-port production `docker-compose.yml`, `.env.example`, local-test override | Docker Compose |
| `docker-bake.hcl` | Centralized multi-arch build targets & Renovate version pins | Docker Buildx Bake |
| `.github/workflows/` | PR CI (`ci.yml`) & native multi-arch GHCR release (`publish.yml`) | GitHub Actions |
| `renovate.json`, `.hadolint.yaml` | Automated dependency pinning & Dockerfile lint policy | Renovate, Hadolint |
| `docs/ARCHITECTURE.md` | System topology, security invariants, extensibility interfaces | — |
| `docs/API.md` | **Single source of truth** for HTTP & WebSocket API v1 | — |
| `tests/` | Full-stack Docker + Playwright E2E and security hardening suite | `uv`, `pytest`, `playwright`, `websockets` |

## Common Commands

```bash
make install          # pnpm install in console/server and console/web
make dev              # local API (127.0.0.1:8787) + Vite (:5173)
make test             # typecheck + console/server vitest + nb-ingress go test/vet
make bake             # build all 4 images locally for host arch (--load)
make discover         # print resolved docker-bake.hcl JSON plan
make compose-config   # validate deploy/docker-compose.yml
make test-static      # run static manifest & bake hardening pytest checks
make test-e2e-deps    # sync tests/ venv + Playwright Chromium via uv
make test-e2e         # run full Docker + Playwright E2E & hardening suite
```

## Non-Negotiable Security Invariants

Never break any of these invariants (all are enforced by `tests/`):

1. **Zero published host ports**: `deploy/docker-compose.yml` must never define `ports:`, and dynamically created browser containers must never publish host ports.
2. **Zero `eth0` listening sockets**:
   - `nb-ingress` listens exclusively on NetBird userspace netstack (`embed.ListenTCP`); fail closed on startup error with zero fallback to host interfaces.
   - `console` listens exclusively on Unix domain socket (`LISTEN_SOCKET=/run/console/http.sock`) in production and local-test compose.
   - `browser-*` runs `Xvnc` strictly with `-rfbunixpath /run/vnc/vnc.sock -rfbport -1 -nolisten tcp`.
3. **Zero privileged capabilities**: `nb-ingress`, `console`, and every `browser-*` container run non-root (`1000:1000`) with `cap_drop: [ALL]` and `security_opt: [no-new-privileges:true]`.
4. **Network & credential isolation**:
   - Only `nb-ingress` receives `NB_SETUP_KEY` / `NB_SETUP_KEY_FILE` and mounts `/var/lib/netbird`.
   - `console-egress` and `browser-egress` (`browsed-browser-egress`) set `com.docker.network.bridge.enable_icc: "false"`.
   - Browsers mount only their own `<id>` socket dir, `<id>` transfer dir, and `browsed-profile-<id>` volume.
5. **Defense-in-depth `viewer` enforcement**:
   - Upstream VncAuth uses the browser's `viewOnly` password for `viewer` sessions and `interact` password for `operator` sessions.
   - Console's RFB frame gate enforces a default-deny allowlist, gates `KeyEvent (4)`, `PointerEvent (5)`, `ClientCutText (6)` (including Extended Clipboard negative `int32` lengths), `SetDesktopSize (251)`, and `QEMU (255)` through `CollabPolicy`, strips `ServerCutText (3)` for non-clipboard readers, and closes with `4008` on unknown client opcodes from non-controlling clients.
6. **Non-member hiding & immediate revocation**:
   - Non-members receive `404 not_found` (never `403`) for unauthorized browsers.
   - Downgrading or removing a member immediately closes their live WebSockets with `4003`; stopping/deleting closes with `4004`; session revocation closes with `4001`.
7. **Untrusted-browser file transfer hardening**:
   - Filenames are strictly validated; descriptors open with `O_NOFOLLOW`, verify `fstat` is a regular file, and assert canonical containment under `/var/lib/browsed/transfers/<id>/{downloads,uploads}`.
   - Downloads always send `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'`.
8. **Label-scoped Docker management**:
   - Every container and volume managed by `DockerRuntime` carries `browsed.managed=true` and `browsed.browser_id=<id>`; operations on unmanaged resources are rejected.

## Changing the API

1. Update `docs/API.md` first.
2. Update `console/server/src/routes/*` and unit tests (`pnpm --dir console/server test`).
3. Update `console/web/src/api/*` and bilingual i18n keys (`console/web/src/i18n/en.ts` and `zh.ts`).
4. Update E2E coverage in `tests/` when behavior or security boundaries change.

## Component Conventions

- **Web UI (`console/web/`)**: Use `@cloudflare/kumo` components and semantic tokens (`bg-kumo-base`, `text-kumo-subtle`, `border-kumo-line`, etc.) exclusively — no raw Tailwind color classes and no `dark:` overrides (`data-mode` controls theme). Every user-visible string goes through `useT()` with matching keys in `en.ts` and `zh.ts`. Embed `@novnc/novnc` `RFB` directly (never an iframe).
- **Server (`console/server/`)**: Keep `BrowserRuntime`, `BrowserTransport`, `StreamAdapter`, and `CollabPolicy` cleanly decoupled. Append-only SQLite migrations only; never modify existing migration statements.
- **Browser images (`images/`)**: Keep Debian `amd64` + `arm64` parity, non-root `browser` (`1000:1000`), and `.vncpasswd.init` consume-and-unlink hygiene.
- **Build pins (`docker-bake.hcl`)**: Keep upstream base image and toolchain versions centralized in `docker-bake.hcl` with Renovate annotations.
