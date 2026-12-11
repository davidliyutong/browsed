// Real-time presence, exclusive control lock handoff, and immediate WebSocket revocation hub.
import { newId } from "../lib/ids";
import {
  WS_CLOSE,
  type BrowserRole,
  type CollabMode,
  type ControlClientMsg,
  type ControlServerMsg,
  type Participant,
  type UserRef,
} from "../types";
import type { LiveSession } from "./types";

export interface WsHandle {
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

const WS_OPEN = 1;

type ControlConn = {
  sessionId: string;
  authSessionId: string;
  browserId: string;
  user: UserRef;
  role: BrowserRole;
  isAdmin: boolean;
  connectedAt: number;
  ws: WsHandle;
};

type RfbConn = {
  rfbId: string;
  controlSessionId: string | null;
  authSessionId: string;
  browserId: string;
  user: UserRef;
  role: BrowserRole;
  isAdmin: boolean;
  revoked: boolean;
  ws: WsHandle;
};

type BrowserRoom = {
  browserId: string;
  collabMode: CollabMode;
  allowDynamicResize: boolean;
  controllerSessionId: string | null;
  /** Used only if an operator opens /ws/rfb directly with zero /ws/control connections. */
  rfbFallbackControllerId: string | null;
  controlSessions: Map<string, ControlConn>;
  rfbSessions: Map<string, RfbConn>;
};

export type JoinControlArgs = {
  browserId: string;
  authSessionId: string;
  user: UserRef;
  role: BrowserRole;
  isAdmin: boolean;
  collabMode: CollabMode;
  allowDynamicResize: boolean;
  ws: WsHandle;
};

export type AttachRfbArgs = {
  browserId: string;
  authSessionId: string;
  user: UserRef;
  role: BrowserRole;
  isAdmin: boolean;
  collabMode: CollabMode;
  allowDynamicResize: boolean;
  controlSessionId?: string | null;
  ws: WsHandle;
};

export type AttachedRfb = {
  rfbId: string;
  getLiveSession: () => LiveSession;
  getCollabMode: () => CollabMode;
  detach: () => void;
};

function safeSend(ws: WsHandle, msg: ControlServerMsg): void {
  if (ws.readyState !== WS_OPEN) return;
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    // Ignore write errors on dying sockets.
  }
}

function safeClose(ws: WsHandle, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Ignore close errors on already-closed sockets.
  }
}

export class SessionHub {
  private readonly rooms = new Map<string, BrowserRoom>();

  private getOrCreateRoom(browserId: string, collabMode: CollabMode, allowDynamicResize: boolean): BrowserRoom {
    let room = this.rooms.get(browserId);
    if (!room) {
      room = {
        browserId,
        collabMode,
        allowDynamicResize,
        controllerSessionId: null,
        rfbFallbackControllerId: null,
        controlSessions: new Map(),
        rfbSessions: new Map(),
      };
      this.rooms.set(browserId, room);
    } else {
      room.collabMode = collabMode;
      room.allowDynamicResize = allowDynamicResize;
    }
    return room;
  }

  private pruneRoom(room: BrowserRoom): void {
    if (room.controlSessions.size === 0 && room.rfbSessions.size === 0) {
      this.rooms.delete(room.browserId);
    }
  }

  private buildParticipants(room: BrowserRoom): Participant[] {
    const out: Participant[] = [];
    for (const c of room.controlSessions.values()) {
      out.push({
        session_id: c.sessionId,
        user: c.user,
        role: c.role,
        is_controller: room.controllerSessionId === c.sessionId,
        connected_at: c.connectedAt,
      });
    }
    return out;
  }

  private broadcastState(room: BrowserRoom): void {
    const participants = this.buildParticipants(room);
    for (const c of room.controlSessions.values()) {
      safeSend(c.ws, {
        type: "state",
        self_session_id: c.sessionId,
        role: c.role,
        collab_mode: room.collabMode,
        controller_session_id: room.controllerSessionId,
        participants,
      });
    }
  }

  /** Connects a client to `/ws/control`, auto-granting control to the first operator when idle. */
  joinControl(args: JoinControlArgs): ControlConn {
    const room = this.getOrCreateRoom(args.browserId, args.collabMode, args.allowDynamicResize);
    const conn: ControlConn = {
      sessionId: newId(),
      authSessionId: args.authSessionId,
      browserId: args.browserId,
      user: args.user,
      role: args.role,
      isAdmin: args.isAdmin,
      connectedAt: Date.now(),
      ws: args.ws,
    };
    room.controlSessions.set(conn.sessionId, conn);
    // Once any control channel exists, control is explicitly governed by control sessions.
    room.rfbFallbackControllerId = null;

    if (conn.role === "operator" && room.controllerSessionId === null) {
      room.controllerSessionId = conn.sessionId;
    }

    this.broadcastState(room);
    return conn;
  }

  /** Disconnects a client from `/ws/control`, releasing control if it held the lock. */
  leaveControl(browserId: string, sessionId: string): void {
    const room = this.rooms.get(browserId);
    if (!room) return;
    if (!room.controlSessions.delete(sessionId)) return;

    if (room.controllerSessionId === sessionId) {
      room.controllerSessionId = null;
    }
    this.broadcastState(room);
    this.pruneRoom(room);
  }

  /** Processes an incoming JSON message on `/ws/control`. */
  handleControlMessage(browserId: string, sessionId: string, raw: string): void {
    const room = this.rooms.get(browserId);
    const conn = room?.controlSessions.get(sessionId);
    if (!room || !conn) return;

    let msg: Partial<ControlClientMsg>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      msg = parsed as Partial<ControlClientMsg>;
    } catch {
      safeSend(conn.ws, { type: "error", code: "bad_request", message: "invalid JSON control message" });
      return;
    }

    switch (msg.type) {
      case "take_control": {
        if (conn.role !== "operator") {
          safeSend(conn.ws, { type: "error", code: "forbidden", message: "only operators can take control" });
          return;
        }
        if (room.controllerSessionId !== conn.sessionId) {
          room.controllerSessionId = conn.sessionId;
          room.rfbFallbackControllerId = null;
          this.broadcastState(room);
        }
        return;
      }
      case "release_control": {
        if (room.controllerSessionId !== conn.sessionId) {
          safeSend(conn.ws, { type: "error", code: "forbidden", message: "you do not hold control" });
          return;
        }
        room.controllerSessionId = null;
        this.broadcastState(room);
        return;
      }
      case "ping": {
        return;
      }
      default: {
        safeSend(conn.ws, { type: "error", code: "bad_request", message: "unknown control message type" });
      }
    }
  }

  /** Attaches an RFB stream WebSocket to the browser room for live policy evaluation and revocation. */
  attachRfb(args: AttachRfbArgs): AttachedRfb {
    const room = this.getOrCreateRoom(args.browserId, args.collabMode, args.allowDynamicResize);
    const rfbId = newId();
    const conn: RfbConn = {
      rfbId,
      controlSessionId: args.controlSessionId ?? null,
      authSessionId: args.authSessionId,
      browserId: args.browserId,
      user: args.user,
      role: args.role,
      isAdmin: args.isAdmin,
      revoked: false,
      ws: args.ws,
    };
    room.rfbSessions.set(rfbId, conn);

    // If an operator connects directly to /ws/rfb without any /ws/control session present,
    // allow that first operator RFB socket to hold control until a control session joins.
    if (
      conn.role === "operator" &&
      room.controlSessions.size === 0 &&
      room.controllerSessionId === null &&
      room.rfbFallbackControllerId === null
    ) {
      room.rfbFallbackControllerId = rfbId;
    }

    const getLiveSession = (): LiveSession => {
      if (conn.revoked) {
        return {
          sessionId: rfbId,
          authSessionId: conn.authSessionId,
          browserId: conn.browserId,
          user: conn.user,
          role: "viewer",
          isAdmin: false,
          allowDynamicResize: false,
          isController: false,
        };
      }
      let isController = false;
      if (conn.role === "operator") {
        if (room.controllerSessionId !== null) {
          const ctrl = room.controlSessions.get(room.controllerSessionId);
          if (ctrl) {
            isController = conn.controlSessionId
              ? ctrl.sessionId === conn.controlSessionId
              : ctrl.authSessionId === conn.authSessionId;
          }
        } else if (room.controlSessions.size === 0 && room.rfbFallbackControllerId === rfbId) {
          isController = true;
        }
      }
      return {
        sessionId: rfbId,
        authSessionId: conn.authSessionId,
        browserId: conn.browserId,
        user: conn.user,
        role: conn.role,
        isAdmin: conn.isAdmin,
        allowDynamicResize: room.allowDynamicResize,
        isController,
      };
    };

    const detach = () => {
      conn.revoked = true;
      const r = this.rooms.get(args.browserId);
      if (!r) return;
      r.rfbSessions.delete(rfbId);
      if (r.rfbFallbackControllerId === rfbId) {
        r.rfbFallbackControllerId = null;
      }
      this.pruneRoom(r);
    };

    return {
      rfbId,
      getLiveSession,
      getCollabMode: () => room.collabMode,
      detach,
    };
  }

  /** Snapshot of online participants and current controller for REST responses. */
  getPresence(browserId: string): { onlineCount: number; controller: UserRef | null; participants: Participant[] } {
    const room = this.rooms.get(browserId);
    if (!room) return { onlineCount: 0, controller: null, participants: [] };
    const participants = this.buildParticipants(room);
    const ctrl = room.controllerSessionId ? room.controlSessions.get(room.controllerSessionId) : undefined;
    return {
      onlineCount: participants.length,
      controller: ctrl ? ctrl.user : null,
      participants,
    };
  }

  /** Updates collab_mode / allow_dynamic_resize when an admin PATCHes a running browser. */
  updateBrowserMeta(browserId: string, meta: { collabMode?: CollabMode; allowDynamicResize?: boolean }): void {
    const room = this.rooms.get(browserId);
    if (!room) return;
    let changed = false;
    if (meta.collabMode !== undefined && meta.collabMode !== room.collabMode) {
      room.collabMode = meta.collabMode;
      changed = true;
    }
    if (meta.allowDynamicResize !== undefined) {
      room.allowDynamicResize = meta.allowDynamicResize;
    }
    if (changed) this.broadcastState(room);
  }

  /** Closes all control & RFB WebSockets tied to a revoked/logged-out auth session (4001). */
  revokeAuthSession(authSessionId: string): void {
    for (const room of [...this.rooms.values()]) {
      let controlChanged = false;
      for (const [sid, conn] of [...room.controlSessions.entries()]) {
        if (conn.authSessionId !== authSessionId) continue;
        room.controlSessions.delete(sid);
        if (room.controllerSessionId === sid) room.controllerSessionId = null;
        safeClose(conn.ws, WS_CLOSE.SESSION_EXPIRED, "session revoked");
        controlChanged = true;
      }
      for (const [rid, conn] of [...room.rfbSessions.entries()]) {
        if (conn.authSessionId !== authSessionId) continue;
        conn.revoked = true;
        room.rfbSessions.delete(rid);
        if (room.rfbFallbackControllerId === rid) room.rfbFallbackControllerId = null;
        safeClose(conn.ws, WS_CLOSE.SESSION_EXPIRED, "session revoked");
      }
      if (controlChanged) this.broadcastState(room);
      this.pruneRoom(room);
    }
  }

  /** Closes all sessions for a user except `keepAuthSessionId` (4001), e.g. on password change. */
  revokeUserSessionsExcept(userId: string, keepAuthSessionId: string): void {
    for (const room of [...this.rooms.values()]) {
      let controlChanged = false;
      for (const [sid, conn] of [...room.controlSessions.entries()]) {
        if (conn.user.id !== userId || conn.authSessionId === keepAuthSessionId) continue;
        room.controlSessions.delete(sid);
        if (room.controllerSessionId === sid) room.controllerSessionId = null;
        safeClose(conn.ws, WS_CLOSE.SESSION_EXPIRED, "session revoked");
        controlChanged = true;
      }
      for (const [rid, conn] of [...room.rfbSessions.entries()]) {
        if (conn.user.id !== userId || conn.authSessionId === keepAuthSessionId) continue;
        conn.revoked = true;
        room.rfbSessions.delete(rid);
        if (room.rfbFallbackControllerId === rid) room.rfbFallbackControllerId = null;
        safeClose(conn.ws, WS_CLOSE.SESSION_EXPIRED, "session revoked");
      }
      if (controlChanged) this.broadcastState(room);
      this.pruneRoom(room);
    }
  }

  /** Immediately closes all control & RFB WebSockets for a disabled or deleted user (4003). */
  revokeUser(userId: string): void {
    for (const room of [...this.rooms.values()]) {
      this.revokeBrowserUser(room.browserId, userId, true);
    }
  }

  /** Immediately closes all control & RFB WebSockets for a user removed from a browser (4003). */
  revokeBrowserUser(browserId: string, userId: string, includeAdmin = false): void {
    const room = this.rooms.get(browserId);
    if (!room) return;
    let controlChanged = false;
    for (const [sid, conn] of [...room.controlSessions.entries()]) {
      if (conn.user.id !== userId || (!includeAdmin && conn.isAdmin)) continue;
      room.controlSessions.delete(sid);
      if (room.controllerSessionId === sid) room.controllerSessionId = null;
      safeClose(conn.ws, WS_CLOSE.PERMISSION_REVOKED, "permission revoked");
      controlChanged = true;
    }
    for (const [rid, conn] of [...room.rfbSessions.entries()]) {
      if (conn.user.id !== userId || (!includeAdmin && conn.isAdmin)) continue;
      conn.revoked = true;
      room.rfbSessions.delete(rid);
      if (room.rfbFallbackControllerId === rid) room.rfbFallbackControllerId = null;
      safeClose(conn.ws, WS_CLOSE.PERMISSION_REVOKED, "permission revoked");
    }
    if (controlChanged) this.broadcastState(room);
    this.pruneRoom(room);
  }

  /**
   * Handles a member's role change on a browser (e.g. operator -> viewer downgrade):
   * revokes control lock if held, updates control state, and closes live RFB sockets with 4003
   * so reconnect negotiates the matching VncAuth password (viewOnly vs interact).
   */
  updateBrowserUserRole(browserId: string, userId: string, newRole: BrowserRole): void {
    const room = this.rooms.get(browserId);
    if (!room) return;
    let controlChanged = false;
    for (const conn of room.controlSessions.values()) {
      if (conn.user.id !== userId || conn.isAdmin) continue;
      if (conn.role !== newRole) {
        conn.role = newRole;
        if (newRole === "viewer" && room.controllerSessionId === conn.sessionId) {
          room.controllerSessionId = null;
        }
        controlChanged = true;
      }
    }
    for (const [rid, conn] of [...room.rfbSessions.entries()]) {
      if (conn.user.id !== userId || conn.isAdmin) continue;
      if (conn.role !== newRole) {
        conn.role = newRole;
        conn.revoked = true;
        room.rfbSessions.delete(rid);
        if (room.rfbFallbackControllerId === rid) room.rfbFallbackControllerId = null;
        safeClose(conn.ws, WS_CLOSE.PERMISSION_REVOKED, "permission changed");
      }
    }
    if (controlChanged) this.broadcastState(room);
    this.pruneRoom(room);
  }

  /** Reconciles live connections after an admin is demoted to a regular user. */
  reconcileUserGrants(userId: string, grantsByBrowserId: Map<string, BrowserRole>): void {
    for (const room of [...this.rooms.values()]) {
      const grant = grantsByBrowserId.get(room.browserId);
      for (const conn of room.controlSessions.values()) {
        if (conn.user.id === userId) conn.isAdmin = false;
      }
      for (const conn of room.rfbSessions.values()) {
        if (conn.user.id === userId) conn.isAdmin = false;
      }
      if (!grant) {
        this.revokeBrowserUser(room.browserId, userId, true);
      } else {
        this.updateBrowserUserRole(room.browserId, userId, grant);
      }
    }
  }

  /** Immediately closes all control & RFB WebSockets on a stopped, restarting, or deleted browser (4004). */
  closeBrowser(browserId: string, reason = "browser stopped"): void {
    const room = this.rooms.get(browserId);
    if (!room) return;
    for (const conn of [...room.controlSessions.values()]) {
      safeClose(conn.ws, WS_CLOSE.BROWSER_STOPPED, reason);
    }
    for (const conn of [...room.rfbSessions.values()]) {
      conn.revoked = true;
      safeClose(conn.ws, WS_CLOSE.BROWSER_STOPPED, reason);
    }
    room.controlSessions.clear();
    room.rfbSessions.clear();
    room.controllerSessionId = null;
    room.rfbFallbackControllerId = null;
    this.rooms.delete(browserId);
  }

  /** Closes all active control & RFB WebSockets across every browser room (e.g. server shutdown). */
  closeAll(reason = "server shutting down"): void {
    for (const room of [...this.rooms.values()]) {
      for (const conn of [...room.controlSessions.values()]) {
        safeClose(conn.ws, 1001, reason);
      }
      for (const conn of [...room.rfbSessions.values()]) {
        conn.revoked = true;
        safeClose(conn.ws, 1001, reason);
      }
      room.controlSessions.clear();
      room.rfbSessions.clear();
      room.controllerSessionId = null;
      room.rfbFallbackControllerId = null;
    }
    this.rooms.clear();
  }
}
