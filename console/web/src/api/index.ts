import { http, qs, uploadBinary, wsUrl } from "./client";
import type {
  AdminOverview,
  AdminSettings,
  AdminSettingsPatch,
  Browser,
  BrowserMember,
  BrowserRole,
  CreateBrowserInput,
  GlobalRole,
  Info,
  OidcTestResult,
  Participant,
  Session,
  TransferArea,
  TransferFile,
  TransferFileList,
  UpdateBrowserInput,
  User,
  UserBrowserGrant,
} from "./types";

export * from "./types";
export { ApiError, isAbortError, onUnauthorized, wsUrl } from "./client";

const enc = encodeURIComponent;

export const api = {
  health: () => http.get<{ ok: boolean }>("/api/health"),
  info: () => http.get<Info>("/api/info"),
  setup: (body: { secret: string; username: string; password: string; email?: string }) =>
    http.post<{ user: User }>("/api/setup", body),

  auth: {
    me: () => http.get<{ user: User; mfa_pending: boolean }>("/api/auth/me", { quiet401: true }),
    login: (username: string, password: string) =>
      http.post<{ user: User; mfa_required: boolean }>(
        "/api/auth/login",
        { username, password },
        { quiet401: true },
      ),
    mfa: (code: string) => http.post<{ user: User }>("/api/auth/mfa", { code }, { quiet401: true }),
    logout: () => http.post<void>("/api/auth/logout"),
    oidcStartUrl: (redirect: string) => `/api/auth/oidc/start${qs({ redirect })}`,
    totpSetup: () => http.post<{ secret: string; otpauth_url: string }>("/api/auth/totp/setup"),
    totpEnable: (code: string) => http.post<void>("/api/auth/totp/enable", { code }),
    totpDisable: (code: string) => http.post<void>("/api/auth/totp/disable", { code }),
    password: (body: { current_password?: string; new_password: string }) =>
      http.post<void>("/api/auth/password", body),
    sessions: () => http.get<{ sessions: Session[] }>("/api/auth/sessions"),
    revokeSession: (id: string) => http.del(`/api/auth/sessions/${enc(id)}`),
  },

  browsers: {
    list: () => http.get<{ browsers: Browser[] }>("/api/browsers"),
    get: (id: string) => http.get<{ browser: Browser; participants: Participant[] }>(`/api/browsers/${enc(id)}`),
    create: (body: CreateBrowserInput) => http.post<{ browser: Browser }>("/api/browsers", body),
    update: (id: string, body: UpdateBrowserInput) =>
      http.patch<{ browser: Browser }>(`/api/browsers/${enc(id)}`, body),
    remove: (id: string, deleteData = true) =>
      http.del(`/api/browsers/${enc(id)}${qs({ delete_data: deleteData ? 1 : 0 })}`),
    start: (id: string) => http.post<{ browser: Browser }>(`/api/browsers/${enc(id)}/start`),
    stop: (id: string) => http.post<{ browser: Browser }>(`/api/browsers/${enc(id)}/stop`),
    restart: (id: string) => http.post<{ browser: Browser }>(`/api/browsers/${enc(id)}/restart`),

    members: (id: string) => http.get<{ members: BrowserMember[] }>(`/api/browsers/${enc(id)}/members`),
    setMember: (id: string, userId: string, role: BrowserRole) =>
      http.put<{ member: BrowserMember }>(`/api/browsers/${enc(id)}/members/${enc(userId)}`, { role }),
    removeMember: (id: string, userId: string) =>
      http.del(`/api/browsers/${enc(id)}/members/${enc(userId)}`),

    files: (id: string, area?: TransferArea) =>
      http.get<TransferFileList>(`/api/browsers/${enc(id)}/files${qs({ area })}`),
    downloadHref: (id: string, area: TransferArea, name: string) =>
      `/api/browsers/${enc(id)}/files/${enc(area)}/${enc(name)}`,
    uploadFile: (
      id: string,
      name: string,
      file: Blob,
      onProgress?: (loaded: number, total: number) => void,
      signal?: AbortSignal,
    ) =>
      uploadBinary<{ file: TransferFile }>(
        `/api/browsers/${enc(id)}/files/uploads/${enc(name)}`,
        file,
        onProgress,
        signal,
      ),
    deleteFile: (id: string, area: TransferArea, name: string) =>
      http.del(`/api/browsers/${enc(id)}/files/${enc(area)}/${enc(name)}`),

    controlWsUrl: (id: string) => wsUrl(`/api/browsers/${enc(id)}/ws/control`),
    rfbWsUrl: (id: string) => wsUrl(`/api/browsers/${enc(id)}/ws/rfb`),
  },

  admin: {
    overview: () => http.get<AdminOverview>("/api/admin/overview"),
    users: (p: { q?: string; limit?: number; cursor?: string } = {}, init?: { signal?: AbortSignal }) =>
      http.get<{ users: User[]; next_cursor: string | null }>(`/api/admin/users${qs(p)}`, init),
    createUser: (body: {
      username: string;
      password?: string;
      email?: string;
      display_name?: string;
      role?: GlobalRole;
    }) => http.post<{ user: User }>("/api/admin/users", body),
    updateUser: (
      id: string,
      body: {
        role?: GlobalRole;
        status?: "active" | "disabled";
        display_name?: string | null;
        email?: string | null;
        password?: string;
      },
    ) => http.patch<{ user: User }>(`/api/admin/users/${enc(id)}`, body),
    deleteUser: (id: string) => http.del(`/api/admin/users/${enc(id)}`),
    userBrowsers: (id: string) => http.get<{ grants: UserBrowserGrant[] }>(`/api/admin/users/${enc(id)}/browsers`),
    settings: () => http.get<AdminSettings>("/api/admin/settings"),
    saveSettings: (body: AdminSettingsPatch) => http.patch<AdminSettings>("/api/admin/settings", body),
    testOidc: (issuer: string) => http.post<OidcTestResult>("/api/admin/settings/oidc/test", { issuer }),
  },
};
