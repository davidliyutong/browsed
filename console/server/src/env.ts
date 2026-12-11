import type { Context } from "hono";
import type { SessionHub } from "./collab/hub";
import type { CollabPolicyRegistry } from "./collab/policy";
import type { DB } from "./db";
import type { BrowserKindRegistry } from "./runtime/kinds";
import type { BrowserRuntime } from "./runtime/types";
import type { StreamAdapterRegistry } from "./stream";
import type { TransportRegistry } from "./transport";
import type { BrowserKind, BrowserStatus, CollabMode, GlobalRole, StreamProtocol } from "./types";

export type Bindings = {
  DB: DB;
  /** Signs cookies/JWTs and encrypts secrets at rest. Required. */
  APP_SECRET: string;
  /** One-off secret enabling initial admin creation via POST /api/setup. */
  BOOTSTRAP_SECRET?: string;
  /** Canonical public origin (e.g. https://browsed.internal.example.com). */
  PUBLIC_URL?: string;
  /** Trust X-Forwarded-* headers from upstream ingress proxy (defaults to true in UDS mode). */
  TRUST_PROXY?: boolean;
  /** Default container image for new browser instances. */
  DEFAULT_BROWSER_IMAGE?: string;
  /** Max single file upload size in bytes (optional cap in addition to transfer quota). */
  MAX_UPLOAD_BYTES?: number;
  /** Container/pod runtime implementation (DockerRuntime or MockRuntime). */
  RUNTIME: BrowserRuntime;
  /** Transport registry for dialing browser streams (unix://, tcp://). */
  TRANSPORTS: TransportRegistry;
  /** Optional stream protocol adapter registry (defaults to rfb-novnc). */
  STREAMS?: StreamAdapterRegistry;
  /** Optional collaboration policy registry (defaults to exclusive). */
  COLLAB_POLICIES?: CollabPolicyRegistry;
  /** Optional browser kind registry (defaults to chromium). */
  BROWSER_KINDS?: BrowserKindRegistry;
  /** Live presence, control arbitration, and WS lifecycle hub. */
  HUB: SessionHub;
};

export type UserRow = {
  id: string;
  username: string;
  email: string | null;
  display_name: string | null;
  password_hash: string | null;
  oidc_sub: string | null;
  role: GlobalRole;
  status: "active" | "disabled";
  totp_secret: string | null;
  totp_enabled: number;
  created_at: number;
  last_login_at: number | null;
};

export type SessionInfo = {
  id: string;
  name: string | null;
  peer_ip: string | null;
  mfa_pending: number;
  expires_at: number;
  last_used_at: number;
};

export type BrowserRow = {
  id: string;
  name: string;
  description: string;
  kind: BrowserKind;
  image: string;
  status: BrowserStatus;
  runtime_type: string;
  runtime_ref: string | null;
  transport_uri: string | null;
  stream_protocol: StreamProtocol;
  collab_mode: CollabMode;
  files_enabled: number;
  config_json: string;
  vnc_secrets_enc: string;
  volume_name: string;
  last_error: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
};

export type AppEnv = {
  Bindings: Bindings;
  Variables: {
    user?: UserRow;
    session?: SessionInfo;
  };
};

export type Ctx = Context<AppEnv>;
