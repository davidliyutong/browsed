// Shared API & domain types mirroring docs/API.md verbatim.

export type GlobalRole = "admin" | "user";
export type BrowserRole = "viewer" | "operator";
export type BrowserKind = "chromium";
export type BrowserStatus = "creating" | "running" | "stopped" | "error" | "deleting";
export type CollabMode = "exclusive";
export type StreamProtocol = "rfb-novnc";
export type TransferArea = "downloads" | "uploads";

export type User = {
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

export type UserRef = {
  id: string;
  username: string;
  display_name: string | null;
};

export type BrowserConfig = {
  width: number;
  height: number;
  allow_dynamic_resize: boolean;
  memory_mb: number;
  cpu_cores: number;
  shm_mb: number;
  start_url: string;
  timezone: string;
  locale: string;
  transfer_quota_mb: number;
};

export type Browser = {
  id: string;
  name: string;
  description: string;
  kind: BrowserKind;
  image: string;
  status: BrowserStatus;
  role: BrowserRole;
  can_manage: boolean;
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

export type BrowserMember = {
  user: UserRef;
  role: BrowserRole;
  created_at: number;
  updated_at: number;
};

export type Participant = {
  session_id: string;
  user: UserRef;
  role: BrowserRole;
  is_controller: boolean;
  connected_at: number;
};

export type TransferFile = {
  name: string;
  area: TransferArea;
  size: number;
  modified_at: number;
};

export type Session = {
  id: string;
  name: string | null;
  peer_ip: string | null;
  created_at: number;
  last_used_at: number;
  expires_at: number;
  current: boolean;
};

export type ControlServerMsg =
  | {
      type: "state";
      self_session_id: string;
      role: BrowserRole;
      collab_mode: CollabMode;
      controller_session_id: string | null;
      participants: Participant[];
    }
  | { type: "error"; code: string; message: string };

export type ControlClientMsg =
  | { type: "take_control" }
  | { type: "release_control" }
  | { type: "ping" };

export const WS_CLOSE = {
  SESSION_EXPIRED: 4001,
  PERMISSION_REVOKED: 4003,
  BROWSER_STOPPED: 4004,
  PROTOCOL_VIOLATION: 4008,
} as const;
