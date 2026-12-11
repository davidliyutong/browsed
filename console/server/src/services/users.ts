import type { UserRow } from "../env";
import type { User, UserRef } from "../types";

export function toUser(u: UserRow): User {
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    display_name: u.display_name,
    role: u.role,
    status: u.status,
    totp_enabled: !!u.totp_enabled,
    has_password: !!u.password_hash,
    oidc_linked: !!u.oidc_sub,
    created_at: u.created_at,
    last_login_at: u.last_login_at,
  };
}

export function toUserRef(u: Pick<UserRow, "id" | "username" | "display_name">): UserRef {
  return {
    id: u.id,
    username: u.username,
    display_name: u.display_name,
  };
}
