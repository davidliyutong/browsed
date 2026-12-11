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

export type TransferFileList = {
  files: TransferFile[];
  used_bytes: number;
  quota_bytes: number;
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

export type Info = {
  name: string;
  version: string;
  setup_required: boolean;
  oidc_enabled: boolean;
  oidc_button_label: string;
  password_login_enabled: boolean;
  public_url: string;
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

export type AdminOverview = {
  users_total: number;
  browsers_total: number;
  browsers_running: number;
  active_sessions: number;
  runtime_type: string;
};

export type UserBrowserGrant = {
  browser_id: string;
  browser_name: string;
  role: BrowserRole;
};

export type OidcSettings = {
  enabled: boolean;
  issuer: string;
  client_id: string;
  has_client_secret: boolean;
  scopes: string;
  admin_group: string;
  button_label: string;
  auto_register: boolean;
};

export type DefaultBrowserSettings = BrowserConfig & {
  image: string;
};

export type AdminSettings = {
  site_name: string;
  password_login_enabled: boolean;
  oidc: OidcSettings;
  defaults: DefaultBrowserSettings;
};

export type AdminSettingsPatch = {
  site_name?: string;
  password_login_enabled?: boolean;
  oidc?: Partial<Omit<OidcSettings, "has_client_secret">> & { client_secret?: string };
  defaults?: Partial<DefaultBrowserSettings>;
};

export type OidcTestResult = {
  ok: true;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
};

export type CreateBrowserInput = {
  name: string;
  description?: string;
  kind?: BrowserKind;
  image?: string;
  collab_mode?: CollabMode;
  files_enabled?: boolean;
  config?: Partial<BrowserConfig>;
  auto_start?: boolean;
};

export type UpdateBrowserInput = {
  name?: string;
  description?: string;
  image?: string;
  collab_mode?: CollabMode;
  files_enabled?: boolean;
  config?: Partial<BrowserConfig>;
};
