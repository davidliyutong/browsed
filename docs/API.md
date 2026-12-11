# browsed HTTP & WebSocket API (v1)

This document is the **single source of truth** between the console server (`console/server/`),
the web UI (`console/web/`), and automated tests (`tests/`) in [`github.com/davidliyutong/browsed`](https://github.com/davidliyutong/browsed). Change it together with the code.

---

## Conventions

- Base path: `/api`. Request and response bodies are JSON (`Content-Type: application/json`)
  unless noted otherwise (file download/upload and WebSocket endpoints).
- Authentication:
  - Cookie `browsed_session=<token>` (`HttpOnly; SameSite=Lax; Path=/`; `Secure` when `PUBLIC_URL`
    is `https:`).
  - Only the SHA-256 hash of `<token>` is stored in SQLite.
- Client IP & trusted proxy forwarding:
  - When `nb-ingress` receives traffic from a NetBird peer matching `TRUSTED_PROXY_CIDRS` (e.g.
    NetBird Reverse Proxy), it validates and forwards `X-Forwarded-For`, `X-Forwarded-Proto`, and
    `X-Forwarded-Host` while always setting `X-NetBird-Peer-IP` from the WireGuard peer address.
    Spoofed `X-Forwarded-*` headers from untrusted peers are stripped by `nb-ingress`.
  - Behind `nb-ingress` over UDS, `console` records the leftmost valid forwarded client IP from
    `X-Forwarded-For` in `sessions.peer_ip`, falling back to `X-NetBird-Peer-IP` for direct NetBird
    peers.
- Timestamps are **unix milliseconds** (integers). Sizes are **bytes** (integers).
- IDs are opaque strings (16 lowercase base32 chars).
- Errors always use a non-2xx HTTP status and this JSON body:

  ```json
  { "error": { "code": "not_found", "message": "browser not found" } }
  ```

  Clients translate `code` for display via i18n; `message` is English debug text.

| code | status | meaning |
| --- | --- | --- |
| `bad_request` | 400 | invalid input (`message` explains why) |
| `unauthorized` | 401 | not signed in, or session expired/revoked |
| `mfa_required` | 401 | session exists but TOTP verification is pending |
| `invalid_credentials` | 401 | wrong username or password |
| `invalid_code` | 400 | wrong TOTP code |
| `forbidden` | 403 | authenticated but lacks required role/permission |
| `account_disabled` | 403 | user disabled by an admin |
| `invalid_secret` | 403 | wrong bootstrap secret |
| `files_disabled` | 403 | file transfer is disabled on this browser |
| `not_found` | 404 | resource not found (or caller is not authorized to see it) |
| `conflict` | 409 | generic state conflict (e.g. starting an already-running browser) |
| `name_taken` | 409 | username or browser name already exists |
| `setup_done` | 409 | initial admin bootstrap already completed |
| `payload_too_large` | 413 | uploaded file exceeds per-file or per-browser transfer quota |
| `browser_not_running` | 409 | stream or control connection requested while browser is stopped/errored |
| `not_configured` | 503 | OIDC or bootstrap secret not configured |
| `oidc_error` | 502 | OIDC provider error |
| `runtime_error` | 502 | container runtime (Docker/K8s) operation failed |
| `internal` | 500 | unexpected server error |

---

## Object Shapes

```ts
type GlobalRole = "admin" | "user";
type BrowserRole = "viewer" | "operator";
type BrowserKind = "chromium"; // extensible: "firefox" | "chrome" | ...
type BrowserStatus = "creating" | "running" | "stopped" | "error" | "deleting";
type CollabMode = "exclusive"; // extensible: "concurrent" | "partitioned"
type StreamProtocol = "rfb-novnc"; // extensible: "kasmvnc" | "webrtc"

type User = {
  id: string;
  username: string;
  email: string | null;
  display_name: string | null;
  role: GlobalRole;
  status: "active" | "disabled";
  totp_enabled: boolean;
  has_password: boolean;
  oidc_linked: boolean;
  created_at: number;
  last_login_at: number | null;
};

type UserRef = {
  id: string;
  username: string;
  display_name: string | null;
};

type BrowserConfig = {
  width: number;             // initial/fixed viewport width, e.g. 1440 (640..3840)
  height: number;            // initial/fixed viewport height, e.g. 900 (480..2160)
  allow_dynamic_resize: boolean; // whether active controller may trigger XRandR resize
  memory_mb: number;         // container memory limit, e.g. 2048
  cpu_cores: number;         // container CPU limit, e.g. 2
  shm_mb: number;            // /dev/shm size, e.g. 1024
  start_url: string;         // initial URL on fresh launch, e.g. "about:blank"
  timezone: string;          // e.g. "UTC" or "Asia/Shanghai"
  locale: string;            // e.g. "en-US" or "zh-CN"
  transfer_quota_mb: number; // max total size in /data/files, e.g. 2048
};

type Browser = {
  id: string;
  name: string;
  description: string;
  kind: BrowserKind;
  image: string;             // e.g. "ghcr.io/davidliyutong/browsed-browser-chromium:latest"
  status: BrowserStatus;
  role: BrowserRole;         // caller's effective role on this browser (admins get "operator")
  can_manage: boolean;       // true for admins
  stream_protocol: StreamProtocol;
  collab_mode: CollabMode;
  files_enabled: boolean;
  config: BrowserConfig;
  online_count: number;
  controller: UserRef | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

type BrowserMember = {
  user: UserRef;
  role: BrowserRole;
  created_at: number;
  updated_at: number;
};

type Participant = {
  session_id: string;        // ephemeral connection id (not the auth token)
  user: UserRef;
  role: BrowserRole;
  is_controller: boolean;
  connected_at: number;
};

type TransferFile = {
  name: string;
  area: "downloads" | "uploads";
  size: number;
  modified_at: number;
};

type Session = {
  id: string;                // opaque session id (never the raw cookie token)
  name: string | null;       // e.g. "Chrome on macOS"
  peer_ip: string | null;    // leftmost valid X-Forwarded-For client IP (when TRUSTED_PROXY_CIDRS matches), else X-NetBird-Peer-IP
  created_at: number;
  last_used_at: number;
  expires_at: number;
  current: boolean;
};
```

### Naming Rules

- **Username**: `^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$`, unique case-insensitively.
- **Browser name**: `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, unique case-insensitively.
- **Transfer filename**: 1–255 chars, no `/`, `\`, NUL or control chars, not `.` or `..`.

---

## Meta

- `GET /api/health` (no auth) → `{ "ok": true }`
- `GET /api/info` (no auth) →

  ```json
  {
    "name": "browsed",
    "version": "0.1.0",
    "setup_required": false,
    "oidc_enabled": true,
    "oidc_button_label": "Sign in with OIDC",
    "password_login_enabled": true,
    "public_url": "https://browsed.example.com"
  }
  ```

---

## Bootstrap (One-Off)

- `POST /api/setup` (no auth) — only succeeds when no `admin` user exists.
  - Body: `{ "secret": "...", "username": "admin", "password": "...", "email": "admin@example.com" }`
  - Response `201`: `{ "user": User }` + sets `browsed_session` cookie.
  - Errors: `setup_done`, `invalid_secret`, `not_configured`.

---

## Auth & OIDC

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/auth/login` | `{ username, password }` | `{ user, mfa_required }` + cookie |
| POST | `/api/auth/mfa` | `{ code }` | `{ user }` (clears `mfa_pending`) |
| POST | `/api/auth/logout` | – | `204` + clears cookie |
| GET | `/api/auth/me` | – | `{ user, mfa_pending }` |
| GET | `/api/auth/oidc/start?redirect=/path` | – | `302` redirect to IdP authorization endpoint |
| GET | `/api/auth/oidc/callback` | – | `302` redirect to safe relative `redirect` (or `/login?mfa=1&redirect=…`, or `/login?error=<code>`) |
| POST | `/api/auth/totp/setup` | – | `{ secret, otpauth_url }` |
| POST | `/api/auth/totp/enable` | `{ code }` | `204` |
| POST | `/api/auth/totp/disable` | `{ code }` | `204` |
| POST | `/api/auth/password` | `{ current_password?, new_password }` | `204` |
| GET | `/api/auth/sessions` | – | `{ sessions: Session[] }` |
| DELETE | `/api/auth/sessions/:id` | – | `204` (also terminates live browser WS bound to that session) |

OIDC sign-in rules (matching `blift`):
- Verifies PKCE (`S256`), `state`, and `nonce` from a short-lived signed HttpOnly cookie.
- Looks up the user by `oidc_sub`, falling back to a matching unlinked `email` (case-insensitive), or auto-provisions a new `user` when `oidc.auto_register` is enabled.
- Promotes `role` to `admin` if `oidc.admin_group` is configured and present in the verified `groups` claim.
- Disabled accounts (`status !== "active"`) are rejected with `account_disabled`.
- While `mfa_pending` is true, every endpoint except `/api/auth/mfa`, `/api/auth/me`, and `/api/auth/logout` returns `401 mfa_required`.

---

## Browsers

Access rules:
- `GET /api/browsers` returns all active browsers for `admin`, and only granted browsers for `user`.
- `GET /api/browsers/:id` returns `404` if the browser does not exist or the caller has no grant (never `403`).
- Lifecycle mutations (`POST`, `PATCH`, `DELETE`, `start`, `stop`, `restart`) and member management require `admin` in Phase 1.

| Method | Path | Role | Body / Query | Response |
| --- | --- | --- | --- | --- |
| GET | `/api/browsers` | user | – | `{ browsers: Browser[] }` |
| GET | `/api/browsers/:id` | member | – | `{ browser: Browser, participants: Participant[] }` |
| POST | `/api/browsers` | admin | `{ name, description?, kind?, image?, collab_mode?, files_enabled?, config?, auto_start? }` | `{ browser: Browser }` (`201`) |
| PATCH | `/api/browsers/:id` | admin | `{ name?, description?, image?, collab_mode?, files_enabled?, config? }` | `{ browser: Browser }` |
| DELETE | `/api/browsers/:id` | admin | `?delete_data=1` (default `true`) | `204` (closes live WS, removes container & optionally profile/transfer data) |
| POST | `/api/browsers/:id/start` | admin | – | `{ browser: Browser }` |
| POST | `/api/browsers/:id/stop` | admin | – | `{ browser: Browser }` (closes live WS) |
| POST | `/api/browsers/:id/restart` | admin | – | `{ browser: Browser }` |

### Browser Member Authorization (Many-to-Many)

| Method | Path | Role | Body | Response |
| --- | --- | --- | --- | --- |
| GET | `/api/browsers/:id/members` | admin | – | `{ members: BrowserMember[] }` |
| PUT | `/api/browsers/:id/members/:userId` | admin | `{ role: "viewer" \| "operator" }` | `{ member: BrowserMember }` |
| DELETE | `/api/browsers/:id/members/:userId` | admin | – | `204` |

Side effects:
- Downgrading `operator` → `viewer` immediately revokes control lock (if held) and closes that user's live RFB WebSocket (so reconnect negotiates `viewOnly` VncAuth).
- Removing a member immediately closes all of that user's live control and RFB WebSockets on that browser.

---

## Browser File Transfer

Requires `files_enabled === true` on the browser and `operator` (or `admin`) role. `viewer` receives `403 forbidden`. Non-members receive `404 not_found`.

| Method | Path | Query / Body | Response |
| --- | --- | --- | --- |
| GET | `/api/browsers/:id/files` | `?area=downloads\|uploads` (optional; returns both if omitted) | `{ files: TransferFile[], used_bytes: number, quota_bytes: number }` |
| GET | `/api/browsers/:id/files/:area/:name` | – | Binary stream with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff` |
| PUT | `/api/browsers/:id/files/uploads/:name` | Raw binary body (`application/octet-stream`) | `{ file: TransferFile }` (`201`) |
| DELETE | `/api/browsers/:id/files/:area/:name` | – | `204` |

Security rules:
- `:area` must be `downloads` or `uploads` (`PUT` only allows `uploads`).
- `:name` is validated strictly against the transfer filename rule; symlinks and non-regular files are rejected with `403 forbidden`.

---

## Real-Time WebSockets

Both WebSocket endpoints authenticate using the `browsed_session` cookie during the HTTP `Upgrade` handshake, enforce `mfa_pending === false`, verify browser membership (`404` if not granted), and require `browser.status === "running"` (`409 browser_not_running`).

### 1. Control & Presence Channel

`GET /api/browsers/:id/ws/control` (WebSocket, JSON text frames)

Server → Client messages:

```ts
type ControlServerMsg =
  | {
      type: "state";
      self_session_id: string;
      role: BrowserRole;
      collab_mode: CollabMode;
      controller_session_id: string | null;
      participants: Participant[];
    }
  | { type: "error"; code: string; message: string };
```

Client → Server messages:

```ts
type ControlClientMsg =
  | { type: "take_control" }     // operator only; atomically transfers control lock
  | { type: "release_control" }  // active controller only; releases control lock
  | { type: "ping" };
```

Server broadcasts a fresh `state` frame to all connected participants of that browser whenever:
- a participant joins or leaves,
- control is granted, transferred, or released, or
- `collab_mode` is updated by an admin.

### 2. RFB Stream Channel

`GET /api/browsers/:id/ws/rfb` (WebSocket, binary frames; supports subprotocol `binary`)

- **Client side (`@novnc/novnc`)**: negotiates RFB 3.8 with `SecurityType = None (1)` (authentication already occurred on the HTTP Upgrade).
- **Upstream side (`Xvnc` over UDS)**: server transparently completes `VncAuth (2)` with the browser's `viewOnly` password (for `viewer`) or `interact` password (for `operator`).
- **Frame gating**: server parses client-to-server RFB frames and forwards input/clipboard/resize frames **only** when `CollabPolicy` permits them for the session's current control state. Unknown client opcodes from non-controlling clients close the socket.
- **Clipboard isolation**: server strips upstream `ServerCutText` frames for sessions not permitted to read clipboard (`viewer` and non-controlling `operator`).

### Application WebSocket Close Codes

| Close code | Meaning |
| --- | --- |
| `4001` | Session expired or signed out |
| `4003` | Permission revoked or downgraded (client should reload browser state) |
| `4004` | Browser stopped or deleted |
| `4008` | Protocol violation / disallowed RFB opcode |

---

## Admin

All `/api/admin/*` endpoints require `user.role === "admin"`.

| Method | Path | Body / Query | Response |
| --- | --- | --- | --- |
| GET | `/api/admin/overview` | – | `{ users_total, browsers_total, browsers_running, active_sessions, runtime_type }` |
| GET | `/api/admin/users` | `?q=&limit=&cursor=` | `{ users: User[], next_cursor: string \| null }` |
| POST | `/api/admin/users` | `{ username, password?, email?, display_name?, role? }` | `{ user: User }` (`201`) |
| PATCH | `/api/admin/users/:id` | `{ role?, status?, display_name?, email?, password? }` | `{ user: User }` |
| DELETE | `/api/admin/users/:id` | – | `204` (cannot delete self or the last active admin) |
| GET | `/api/admin/users/:id/browsers` | – | `{ grants: { browser_id, browser_name, role }[] }` |
| GET | `/api/admin/settings` | – | `{ site_name, password_login_enabled, oidc: { enabled, issuer, client_id, has_client_secret, scopes, admin_group, button_label, auto_register }, defaults: BrowserConfig & { image } }` |
| PATCH | `/api/admin/settings` | partial settings object | updated settings (write-only `oidc.client_secret` encrypted at rest, never echoed back) |
| POST | `/api/admin/settings/oidc/test` | `{ issuer }` | `{ ok: true, authorization_endpoint, token_endpoint, jwks_uri }` |
