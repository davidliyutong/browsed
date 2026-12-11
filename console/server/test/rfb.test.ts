import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ExclusiveCollabPolicy } from "../src/collab/policy";
import type { LiveSession } from "../src/collab/types";
import { randomString } from "../src/lib/ids";
import { C2SRfbGate, parsePixelFormat, RFB_ENCODING, RfbProtocolError, S2CRfbFilter } from "../src/stream/rfb-parser";
import { reverseByte, verifyVncAuthResponse, vncAuthResponse, vncDesKey } from "../src/stream/vnc-auth";
import { WS_CLOSE } from "../src/types";
import { createTestHarness, defaultPixelFormatBuf, extractCookies, MockRfbServer } from "./helpers";

function makeSession(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    sessionId: "sess-1",
    authSessionId: "auth-1",
    browserId: "b-1",
    user: { id: "u-1", username: "alice", display_name: "Alice" },
    role: "operator",
    isAdmin: false,
    allowDynamicResize: true,
    isController: true,
    ...overrides,
  };
}

function keyEventFrame(down: boolean, key: number): Buffer {
  const b = Buffer.alloc(8);
  b[0] = 4;
  b[1] = down ? 1 : 0;
  b.writeUInt32BE(key, 4);
  return b;
}

function pointerEventFrame(mask: number, x: number, y: number): Buffer {
  const b = Buffer.alloc(6);
  b[0] = 5;
  b[1] = mask;
  b.writeUInt16BE(x, 2);
  b.writeUInt16BE(y, 4);
  return b;
}

function fbuReqFrame(): Buffer {
  const b = Buffer.alloc(10);
  b[0] = 3;
  b[1] = 1;
  b.writeUInt16BE(1280, 6);
  b.writeUInt16BE(800, 8);
  return b;
}

function clientCutTextClassic(text: string): Buffer {
  const payload = Buffer.from(text, "latin1");
  const b = Buffer.alloc(8 + payload.length);
  b[0] = 6;
  b.writeInt32BE(payload.length, 4);
  payload.copy(b, 8);
  return b;
}

function clientCutTextExtended(payload: Buffer): Buffer {
  const b = Buffer.alloc(8 + payload.length);
  b[0] = 6;
  b.writeInt32BE(-payload.length, 4); // Negative signed int32 for TigerVNC Extended Clipboard!
  payload.copy(b, 8);
  return b;
}

function setDesktopSizeFrame(w: number, h: number): Buffer {
  const b = Buffer.alloc(8 + 16);
  b[0] = 251;
  b.writeUInt16BE(w, 2);
  b.writeUInt16BE(h, 4);
  b[6] = 1; // 1 screen
  b.writeUInt32BE(1, 8);
  b.writeUInt16BE(w, 16);
  b.writeUInt16BE(h, 18);
  return b;
}

function qemuKeyEventFrame(down: boolean, keysym: number, keycode: number): Buffer {
  const b = Buffer.alloc(12);
  b[0] = 255;
  b[1] = 0; // Extended Key Event
  b.writeUInt16BE(down ? 1 : 0, 2);
  b.writeUInt32BE(keysym, 4);
  b.writeUInt32BE(keycode, 8);
  return b;
}

function serverCutTextClassic(text: string): Buffer {
  const payload = Buffer.from(text, "latin1");
  const b = Buffer.alloc(8 + payload.length);
  b[0] = 3;
  b.writeInt32BE(payload.length, 4);
  payload.copy(b, 8);
  return b;
}

function serverCutTextExtended(payload: Buffer): Buffer {
  const b = Buffer.alloc(8 + payload.length);
  b[0] = 3;
  b.writeInt32BE(-payload.length, 4);
  payload.copy(b, 8);
  return b;
}

function rawFbuFrame(w: number, h: number, bpp = 4): Buffer {
  const pixels = Buffer.alloc(w * h * bpp, 0xaa);
  const b = Buffer.alloc(4 + 12 + pixels.length);
  b[0] = 0; // FramebufferUpdate
  b.writeUInt16BE(1, 2); // 1 rect
  b.writeUInt16BE(0, 4);
  b.writeUInt16BE(0, 6);
  b.writeUInt16BE(w, 8);
  b.writeUInt16BE(h, 10);
  b.writeInt32BE(RFB_ENCODING.RAW, 12);
  pixels.copy(b, 16);
  return b;
}

describe("RFB VncAuth DES (RFC 6143)", () => {
  it("reverses bits per byte and matches known DES & TigerVNC vectors", () => {
    expect(reverseByte(0b1000_0000)).toBe(0b0000_0001);
    expect(reverseByte(0b1101_0010)).toBe(0b0100_1011);
    // TigerVNC fixed obfuscation key {23,82,107,6,35,78,88,7} bit-reversed == e84ad660c4721ae0
    const fixed = [23, 82, 107, 6, 35, 78, 88, 7].map(reverseByte);
    expect(Buffer.from(fixed).toString("hex")).toBe("e84ad660c4721ae0");

    // NIST FIPS 46-3 vector: DES key 0x01*8 (which is bit-reversed 0x80*8) encrypting 0x00*8 -> 8ca64de9c1b123a7
    const pw = Buffer.alloc(8, 0x80).toString("latin1");
    expect(vncDesKey(pw).toString("hex")).toBe("0101010101010101");
    const resp = vncAuthResponse(pw, Buffer.alloc(16, 0));
    expect(resp.toString("hex")).toBe("8ca64de9c1b123a78ca64de9c1b123a7");
  });

  it("truncates passwords to 8 chars, zero-pads shorter ones, and verifies cleanly", () => {
    const challenge = Buffer.from("fedcba9876543210", "ascii");
    const r1 = vncAuthResponse("MyPass12", challenge);
    const r2 = vncAuthResponse("MyPass12EXTRA", challenge);
    expect(r1.equals(r2)).toBe(true);
    expect(verifyVncAuthResponse("MyPass12", challenge, r1)).toBe(true);
    expect(verifyVncAuthResponse("WrongPwd", challenge, r1)).toBe(false);

    const shortResp = vncAuthResponse("abc", challenge);
    expect(verifyVncAuthResponse("abc", challenge, shortResp)).toBe(true);
    expect(verifyVncAuthResponse("abcd", challenge, shortResp)).toBe(false);
  });
});

describe("C2SRfbGate & S2CRfbFilter streaming binary parsing", () => {
  const policy = new ExclusiveCollabPolicy();
  const pf = parsePixelFormat(defaultPixelFormatBuf());

  it("gates coalesced and 1-byte-fragmented C2S frames by CollabPolicy (including Extended Clipboard)", () => {
    let session = makeSession({ role: "viewer", isController: false });
    const forwarded: Buffer[] = [];
    const dropped: number[] = [];

    const gate = new C2SRfbGate({
      getSession: () => session,
      getPolicy: () => policy,
      onForward: (f) => forwarded.push(f),
      onDrop: (op) => dropped.push(op),
    });

    // Build SetEncodings with both allowed and disallowed encodings (e.g. xvp -309 should be filtered out!)
    const setEnc = Buffer.alloc(4 + 3 * 4);
    setEnc[0] = 2;
    setEnc.writeUInt16BE(3, 2);
    setEnc.writeInt32BE(RFB_ENCODING.TIGHT, 4);
    setEnc.writeInt32BE(-309, 8); // xvp - disallowed
    setEnc.writeInt32BE(RFB_ENCODING.EXTENDED_CLIPBOARD, 12);

    const fence = Buffer.from([248, 0, 0, 0, 0, 0, 0, 1, 3, 0x61, 0x62, 0x63]);
    const contUpd = Buffer.from([150, 1, 0, 0, 0, 0, 4, 0, 3, 0]);
    const extClip = clientCutTextExtended(Buffer.from([0x00, 0x00, 0x00, 0x01, 0x78, 0x9c, 0x01, 0x02]));

    const coalesced = Buffer.concat([
      setEnc,
      fbuReqFrame(),
      keyEventFrame(true, 0x61),
      pointerEventFrame(1, 100, 200),
      clientCutTextClassic("secret paste"),
      extClip,
      setDesktopSizeFrame(1024, 768),
      qemuKeyEventFrame(true, 0x61, 30),
      contUpd,
      fence,
    ]);

    // Feed 1 byte at a time as viewer!
    for (let i = 0; i < coalesced.length; i++) {
      gate.push(coalesced.subarray(i, i + 1));
    }

    // Only SetEncodings (filtered to 2), FBUReq (3), EnableContinuousUpdates (150), ClientFence (248) pass!
    expect(forwarded.map((f) => f[0])).toEqual([2, 3, 150, 248]);
    expect(forwarded[0]!.readUInt16BE(2)).toBe(2); // -309 stripped!
    expect(dropped).toEqual([4, 5, 6, 6, 251, 255]);

    // Now switch to active controller operator (with allowDynamicResize=false first)
    forwarded.length = 0;
    dropped.length = 0;
    session = makeSession({ role: "operator", isController: true, allowDynamicResize: false });
    gate.push(
      Buffer.concat([
        keyEventFrame(true, 0x62),
        pointerEventFrame(1, 10, 20),
        clientCutTextClassic("ok"),
        extClip,
        setDesktopSizeFrame(800, 600),
        qemuKeyEventFrame(false, 0x62, 48),
      ]),
    );
    expect(forwarded.map((f) => f[0])).toEqual([4, 5, 6, 6, 255]);
    expect(dropped).toEqual([251]); // allowDynamicResize=false blocked SetDesktopSize!

    // With allowDynamicResize=true, SetDesktopSize passes
    forwarded.length = 0;
    dropped.length = 0;
    session = makeSession({ role: "operator", isController: true, allowDynamicResize: true });
    gate.push(setDesktopSizeFrame(800, 600));
    expect(forwarded.map((f) => f[0])).toEqual([251]);
  });

  it("throws RfbProtocolError on unknown C2S opcodes and malformed lengths", () => {
    const gate = new C2SRfbGate({
      getSession: () => makeSession({ role: "viewer", isController: false }),
      getPolicy: () => policy,
      onForward: () => {},
    });
    expect(() => gate.push(Buffer.from([99, 0, 0, 0]))).toThrow(RfbProtocolError);

    const gate2 = new C2SRfbGate({
      getSession: () => makeSession({ role: "viewer", isController: false }),
      getPolicy: () => policy,
      onForward: () => {},
    });
    // Unsupported QEMU submessage 1
    expect(() => gate2.push(Buffer.from([255, 1, 0, 0]))).toThrow(RfbProtocolError);

    // Int32 min overflow in ClientCutText
    const gate3 = new C2SRfbGate({
      getSession: () => makeSession(),
      getPolicy: () => policy,
      onForward: () => {},
    });
    const badCut = Buffer.alloc(8);
    badCut[0] = 6;
    badCut.writeInt32BE(-2147483648, 4);
    expect(() => gate3.push(badCut)).toThrow(RfbProtocolError);
  });

  it("strips classic and Extended Clipboard ServerCutText for non-controllers while preserving all other S2C frames", () => {
    let session = makeSession({ role: "viewer", isController: false });
    const out: Buffer[] = [];
    let stripped = 0;
    const filter = new S2CRfbFilter(pf, {
      getSession: () => session,
      getPolicy: () => policy,
      onForward: (chunk) => out.push(chunk),
      onStripClipboard: () => stripped++,
    });

    // Build a multi-rect FramebufferUpdate (Tight Fill + ZRLE + CopyRect + ExtendedDesktopSize + LastRect)
    const tightFillRect = Buffer.alloc(12 + 1 + 3);
    tightFillRect.writeUInt16BE(10, 4);
    tightFillRect.writeUInt16BE(10, 6);
    tightFillRect.writeInt32BE(RFB_ENCODING.TIGHT, 8);
    tightFillRect[12] = 0x80; // FillCompression (8 << 4), 3-byte TPIXEL for 24-depth 32bpp trueColor
    tightFillRect[13] = 0x11;
    tightFillRect[14] = 0x22;
    tightFillRect[15] = 0x33;

    const zrleRect = Buffer.alloc(12 + 4 + 5);
    zrleRect.writeUInt16BE(8, 4);
    zrleRect.writeUInt16BE(8, 6);
    zrleRect.writeInt32BE(RFB_ENCODING.ZRLE, 8);
    zrleRect.writeUInt32BE(5, 12);
    Buffer.from([1, 2, 3, 4, 5]).copy(zrleRect, 16);

    const lastRect = Buffer.alloc(12);
    lastRect.writeInt32BE(RFB_ENCODING.LAST_RECT, 8);

    const fbuHeader = Buffer.from([0, 0, 0xff, 0xff]); // LastRect terminates early
    const multiFbu = Buffer.concat([fbuHeader, tightFillRect, zrleRect, lastRect]);

    const bell = Buffer.from([2]);
    const classicCut = serverCutTextClassic("top-secret-password");
    const extCut = serverCutTextExtended(Buffer.from([0x08, 0x00, 0x00, 0x01, 0xde, 0xad, 0xbe, 0xef]));
    const rawFbu = rawFbuFrame(4, 2);
    const fence = Buffer.from([248, 0, 0, 0, 0, 0, 0, 0, 2, 0x4f, 0x4b]);

    const wire = Buffer.concat([multiFbu, classicCut, bell, extCut, rawFbu, fence]);

    // Feed 1 byte at a time!
    for (let i = 0; i < wire.length; i++) {
      filter.push(wire.subarray(i, i + 1));
    }

    expect(stripped).toBe(2);
    expect(Buffer.concat(out).equals(Buffer.concat([multiFbu, bell, rawFbu, fence]))).toBe(true);

    // Now switch to active controller -> both ServerCutText frames pass through untouched!
    out.length = 0;
    stripped = 0;
    session = makeSession({ role: "operator", isController: true });
    filter.push(Buffer.concat([classicCut, extCut]));
    expect(stripped).toBe(0);
    expect(Buffer.concat(out).equals(Buffer.concat([classicCut, extCut]))).toBe(true);
  });

  it("frames Hextile, RRE, Tight Palette/JPEG, Cursor, and ExtendedDesktopSize rectangles accurately across splits", () => {
    const out: Buffer[] = [];
    let stripped = 0;
    const filter = new S2CRfbFilter(pf, {
      getSession: () => makeSession({ role: "viewer", isController: false }),
      getPolicy: () => policy,
      onForward: (c) => out.push(c),
      onStripClipboard: () => stripped++,
    });

    // 1. CopyRect (4 bytes)
    const copyRect = Buffer.alloc(12 + 4);
    copyRect.writeUInt16BE(16, 4);
    copyRect.writeUInt16BE(16, 6);
    copyRect.writeInt32BE(RFB_ENCODING.COPY_RECT, 8);

    // 2. RRE (1 subrect: 4 + 4 bpp + 1*(4+8) = 20 bytes)
    const rreRect = Buffer.alloc(12 + 20);
    rreRect.writeUInt16BE(8, 4);
    rreRect.writeUInt16BE(8, 6);
    rreRect.writeInt32BE(RFB_ENCODING.RRE, 8);
    rreRect.writeUInt32BE(1, 12);

    // 3. Hextile (16x16 = 1 tile: bg + fg + 1 colored subrect = 1 + 4 + 4 + 1 + (4+2) = 16 bytes)
    const hexRect = Buffer.alloc(12 + 16);
    hexRect.writeUInt16BE(16, 4);
    hexRect.writeUInt16BE(16, 6);
    hexRect.writeInt32BE(RFB_ENCODING.HEXTILE, 8);
    hexRect[12] = 2 | 4 | 8 | 16; // bg + fg + anySubrects + coloredSubrects
    hexRect[12 + 1 + 4 + 4] = 1; // 1 subrect

    // 4. Tight Palette (2 colors, 8x2 => 2 bytes uncompressed < 12, raw: cc(1) + filterId(1) + nColorsMinus1(1) + 2*3(6) + 2 = 11 bytes)
    const tightPal = Buffer.alloc(12 + 11);
    tightPal.writeUInt16BE(8, 4);
    tightPal.writeUInt16BE(2, 6);
    tightPal.writeInt32BE(RFB_ENCODING.TIGHT, 8);
    tightPal[12] = 0x40; // Basic + read filterId
    tightPal[13] = 1; // PaletteFilter
    tightPal[14] = 1; // 2 colors (nColorsMinus1 = 1)

    // 5. Tight JPEG (cc=0x90 + 2-byte compact len for 130 bytes + 130 bytes)
    const tightJpeg = Buffer.alloc(12 + 1 + 2 + 130);
    tightJpeg.writeUInt16BE(32, 4);
    tightJpeg.writeUInt16BE(32, 6);
    tightJpeg.writeInt32BE(RFB_ENCODING.TIGHT, 8);
    tightJpeg[12] = 0x90;
    tightJpeg[13] = 0x82; // low 7 bits = 2, continuation set
    tightJpeg[14] = 0x01; // 2 | (1 << 7) = 130

    // 6. Cursor (4x2: 4*2*4 + ceil(4/8)*2 = 32 + 2 = 34 bytes)
    const cursorRect = Buffer.alloc(12 + 34);
    cursorRect.writeUInt16BE(4, 4);
    cursorRect.writeUInt16BE(2, 6);
    cursorRect.writeInt32BE(RFB_ENCODING.CURSOR, 8);

    // 7. ExtendedDesktopSize (1 screen: 4 + 16 = 20 bytes)
    const extDs = Buffer.alloc(12 + 20);
    extDs.writeUInt16BE(1440, 4);
    extDs.writeUInt16BE(900, 6);
    extDs.writeInt32BE(RFB_ENCODING.EXTENDED_DESKTOP_SIZE, 8);
    extDs[12] = 1;

    // 8. QEMU Extended Key Event pseudo-rectangle (-258, 0 payload bytes — sent by TigerVNC Xvnc!)
    const qemuExtKeyAck = Buffer.alloc(12);
    qemuExtKeyAck.writeInt32BE(RFB_ENCODING.QEMU_EXTENDED_KEY_EVENT, 8);

    const fbu = Buffer.concat([
      Buffer.from([0, 0, 0, 8]),
      copyRect,
      rreRect,
      hexRect,
      tightPal,
      tightJpeg,
      cursorRect,
      extDs,
      qemuExtKeyAck,
    ]);
    const cutAfter = serverCutTextClassic("must-be-stripped-after-complex-fbu");
    const bellAfter = Buffer.from([2]);
    const combined = Buffer.concat([fbu, cutAfter, bellAfter]);

    // Split in odd 7-byte chunks
    for (let i = 0; i < combined.length; i += 7) {
      filter.push(combined.subarray(i, Math.min(i + 7, combined.length)));
    }
    expect(stripped).toBe(1);
    expect(Buffer.concat(out).equals(Buffer.concat([fbu, bellAfter]))).toBe(true);
  });

  it("delivers structured InputEvent metadata (pointer x/y/mask, key keysym/down, qemu_key keysym/keycode/down) to CollabPolicy", () => {
    const seen: unknown[] = [];
    // Simulated PartitionedCollabPolicy: only allows pointer in x < 500 and keysym 0x77 ('w') / keycode 17
    const partitionedPolicy = {
      mode: "partitioned" as const,
      canSendInput(_s: LiveSession, ev: import("../src/collab/types").InputEvent) {
        seen.push(ev);
        if (ev.kind === "pointer") return ev.x < 500;
        if (ev.kind === "key") return ev.keysym === 0x77;
        if (ev.kind === "qemu_key") return ev.keycode === 17;
        return false;
      },
      canResize: () => false,
      canWriteClipboard: () => false,
      canReadClipboard: () => false,
    };

    const forwarded: Buffer[] = [];
    const dropped: number[] = [];
    const gate = new C2SRfbGate({
      getSession: () => makeSession(),
      getPolicy: () => partitionedPolicy,
      onForward: (f) => forwarded.push(f),
      onDrop: (op) => dropped.push(op),
    });

    gate.push(
      Buffer.concat([
        pointerEventFrame(1, 250, 120), // allowed (x < 500)
        pointerEventFrame(1, 900, 120), // dropped (x >= 500)
        keyEventFrame(true, 0x77), // allowed ('w')
        keyEventFrame(false, 0x61), // dropped ('a')
        qemuKeyEventFrame(true, 0x77, 17), // allowed (keycode 17)
        qemuKeyEventFrame(false, 0x61, 30), // dropped (keycode 30)
      ]),
    );

    expect(seen).toEqual([
      { kind: "pointer", buttonMask: 1, x: 250, y: 120 },
      { kind: "pointer", buttonMask: 1, x: 900, y: 120 },
      { kind: "key", down: true, keysym: 0x77 },
      { kind: "key", down: false, keysym: 0x61 },
      { kind: "qemu_key", down: true, keysym: 0x77, keycode: 17 },
      { kind: "qemu_key", down: false, keysym: 0x61, keycode: 30 },
    ]);
    expect(forwarded.map((f) => f[0])).toEqual([5, 4, 255]);
    expect(dropped).toEqual([5, 4, 255]);
  });

  it("enforces OOM caps on huge C2S/S2C declared lengths and frames Zlib (6) rectangles cleanly", () => {
    // 1. Huge positive & negative ClientCutText (e.g. 1 GiB) rejected immediately from 8-byte header
    const c2s = new C2SRfbGate({
      getSession: () => makeSession(),
      getPolicy: () => policy,
      onForward: () => {},
    });
    const hugeCut = Buffer.alloc(8);
    hugeCut[0] = 6;
    hugeCut.writeInt32BE(1024 * 1024 * 1024, 4);
    expect(() => c2s.push(hugeCut)).toThrow(RfbProtocolError);

    const c2sExt = new C2SRfbGate({
      getSession: () => makeSession(),
      getPolicy: () => policy,
      onForward: () => {},
    });
    const hugeExtCut = Buffer.alloc(8);
    hugeExtCut[0] = 6;
    hugeExtCut.writeInt32BE(-(1024 * 1024 * 1024), 4);
    expect(() => c2sExt.push(hugeExtCut)).toThrow(RfbProtocolError);

    // 2. Huge S2C ZRLE / DesktopName / Raw lengths rejected immediately before buffering
    for (const makeBadRect of [
      () => {
        const b = Buffer.alloc(4 + 12 + 4);
        b[0] = 0;
        b.writeUInt16BE(1, 2);
        b.writeInt32BE(RFB_ENCODING.ZRLE, 12);
        b.writeUInt32BE(0x7fff_ffff, 16);
        return b;
      },
      () => {
        const b = Buffer.alloc(4 + 12 + 4);
        b[0] = 0;
        b.writeUInt16BE(1, 2);
        b.writeInt32BE(RFB_ENCODING.DESKTOP_NAME, 12);
        b.writeUInt32BE(1_000_000, 16);
        return b;
      },
      () => {
        const b = Buffer.alloc(4 + 12);
        b[0] = 0;
        b.writeUInt16BE(1, 2);
        b.writeUInt16BE(8000, 8);
        b.writeUInt16BE(8000, 10);
        b.writeInt32BE(RFB_ENCODING.RAW, 12);
        return b;
      },
    ]) {
      const s2cBad = new S2CRfbFilter(pf, {
        getSession: () => makeSession(),
        getPolicy: () => policy,
        onForward: () => {},
      });
      expect(() => s2cBad.push(makeBadRect())).toThrow(RfbProtocolError);
    }

    // 3. Zlib (6) rectangle frames cleanly
    const out: Buffer[] = [];
    const s2c = new S2CRfbFilter(pf, {
      getSession: () => makeSession(),
      getPolicy: () => policy,
      onForward: (c) => out.push(c),
    });
    const zlibRect = Buffer.alloc(4 + 12 + 4 + 6);
    zlibRect[0] = 0;
    zlibRect.writeUInt16BE(1, 2);
    zlibRect.writeUInt16BE(16, 8);
    zlibRect.writeUInt16BE(16, 10);
    zlibRect.writeInt32BE(RFB_ENCODING.ZLIB, 12);
    zlibRect.writeUInt32BE(6, 16);
    Buffer.from([0x78, 0x9c, 1, 2, 3, 4]).copy(zlibRect, 20);
    s2c.push(zlibRect);
    expect(Buffer.concat(out).equals(zlibRect)).toBe(true);
  });
});

describe("Live WS-RFB Bridge end-to-end (VncAuth UDS + control handoff + 4008)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  async function doClientRfbHandshake(ws: WebSocket): Promise<{ serverInit: Buffer; recvQueue: Buffer[] }> {
    const recvQueue: Buffer[] = [];
    let waiter: (() => void) | null = null;
    ws.on("message", (d: Buffer) => {
      recvQueue.push(Buffer.from(d));
      waiter?.();
      waiter = null;
    });

    const readBytes = async (n: number): Promise<Buffer> => {
      let acc = Buffer.alloc(0);
      while (acc.length < n) {
        if (recvQueue.length === 0) {
          await new Promise<void>((r) => {
            waiter = r;
          });
        }
        acc = Buffer.concat([acc, recvQueue.shift()!]);
      }
      if (acc.length > n) {
        recvQueue.unshift(acc.subarray(n));
        return acc.subarray(0, n);
      }
      return acc;
    };

    const ver = await readBytes(12);
    expect(ver.toString("ascii")).toBe("RFB 003.008\n");
    ws.send(Buffer.from("RFB 003.008\n", "ascii"));

    const secOffer = await readBytes(2);
    expect(secOffer[0]).toBe(1);
    expect(secOffer[1]).toBe(1); // SecurityType = None (1)
    ws.send(Buffer.from([1]));

    const secRes = await readBytes(4);
    expect(secRes.readUInt32BE(0)).toBe(0); // OK

    // Intentionally send shared=0 to verify server forces shared=1 upstream!
    ws.send(Buffer.from([0]));

    const header = await readBytes(24);
    const nameLen = header.readUInt32BE(20);
    const name = await readBytes(nameLen);
    return { serverInit: Buffer.concat([header, name]), recvQueue };
  }

  it("bridges None <-> VncAuth over UDS, enforces role passwords, live handoff, and closes on 4008", async () => {
    const sockPath = join(tmpdir(), `browsed-rfb-test-${randomString(8)}.sock`);
    let mockRfb: MockRfbServer | null = null;

    const h = await createTestHarness({
      transportUriFor: () => `unix://${sockPath}`,
    });
    cleanups.push(async () => {
      await mockRfb?.close();
      await h.close();
      rmSync(sockPath, { force: true });
    });

    // Bootstrap admin
    const setupRes = await h.apiFetch("/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: "test-bootstrap-secret", username: "admin", password: "password123" }),
    });
    const adminCookie = extractCookies(setupRes);

    // Create browser
    const createRes = await h.apiFetch("/api/browsers", {
      method: "POST",
      cookie: adminCookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "chrome-1" }),
    });
    const { browser } = (await createRes.json()) as { browser: { id: string } };
    const secrets = h.runtime.instances.get(browser.id)!.lastBootstrap!;
    expect(secrets.interact).not.toBe(secrets.viewOnly);

    // Start MockRfbServer on the Unix socket with the browser's generated secrets
    mockRfb = new MockRfbServer(secrets);
    await mockRfb.listenUnix(sockPath);

    // Create operator & viewer users
    const mkUser = async (username: string, role: "operator" | "viewer") => {
      const uRes = await h.apiFetch("/api/admin/users", {
        method: "POST",
        cookie: adminCookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password: "password123" }),
      });
      const { user } = (await uRes.json()) as { user: { id: string } };
      await h.apiFetch(`/api/browsers/${browser.id}/members/${user.id}`, {
        method: "PUT",
        cookie: adminCookie,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role }),
      });
      const loginRes = await h.apiFetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password: "password123" }),
      });
      return { user, cookie: extractCookies(loginRes) };
    };

    const op1 = await mkUser("op1", "operator");
    const op2 = await mkUser("op2", "operator");
    const viewer = await mkUser("viewer1", "viewer");

    // Open control + RFB for op1 (auto-gets control)
    const op1Ctrl = new WebSocket(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/control`, {
      headers: { cookie: op1.cookie },
    });
    await new Promise<void>((r) => op1Ctrl.once("message", () => r()));

    const op1Rfb = new WebSocket(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/rfb`, ["binary"], {
      headers: { cookie: op1.cookie },
    });
    await new Promise<void>((r) => op1Rfb.once("open", () => r()));
    expect(op1Rfb.protocol).toBe("binary");
    await doClientRfbHandshake(op1Rfb);
    await mockRfb.connections[0]!.handshakeDone;
    expect(mockRfb.connections[0]!.authRole).toBe("interact");
    expect(mockRfb.connections[0]!.clientInitShared).toBe(1); // Server forced shared=1

    // Open control + RFB for op2 (standby!)
    const op2Ctrl = new WebSocket(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/control`, {
      headers: { cookie: op2.cookie },
    });
    await new Promise<void>((r) => op2Ctrl.once("message", () => r()));

    const op2Rfb = new WebSocket(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/rfb`, ["binary"], {
      headers: { cookie: op2.cookie },
    });
    await new Promise<void>((r) => op2Rfb.once("open", () => r()));
    const op2Recv = await doClientRfbHandshake(op2Rfb);
    await mockRfb.connections[1]!.handshakeDone;
    expect(mockRfb.connections[1]!.authRole).toBe("interact");

    // Open RFB for viewer (negotiates viewOnly password!)
    const viewerRfb = new WebSocket(`${h.wsBaseUrl}/api/browsers/${browser.id}/ws/rfb`, ["binary"], {
      headers: { cookie: viewer.cookie },
    });
    await new Promise<void>((r) => viewerRfb.once("open", () => r()));
    const viewerRecv = await doClientRfbHandshake(viewerRfb);
    await mockRfb.connections[2]!.handshakeDone;
    expect(mockRfb.connections[2]!.authRole).toBe("viewOnly");

    // op1 sends KeyEvent -> arrives at upstream!
    op1Rfb.send(keyEventFrame(true, 0x41));
    // op2 (standby) & viewer send KeyEvent + FBUReq -> KeyEvent dropped, FBUReq forwarded!
    op2Rfb.send(Buffer.concat([keyEventFrame(true, 0x42), fbuReqFrame()]));
    viewerRfb.send(Buffer.concat([keyEventFrame(true, 0x43), fbuReqFrame()]));

    await new Promise((r) => setTimeout(r, 60));
    expect(Buffer.concat(mockRfb.connections[0]!.receivedChunks)[0]).toBe(4);
    expect(Buffer.concat(mockRfb.connections[1]!.receivedChunks)[0]).toBe(3); // KeyEvent dropped!
    expect(Buffer.concat(mockRfb.connections[2]!.receivedChunks)[0]).toBe(3); // KeyEvent dropped!

    // Upstream pushes ServerCutText + Bell to viewer & op2 (standby): clipboard stripped, Bell delivered!
    mockRfb.connections[1]!.sendRaw(Buffer.concat([serverCutTextClassic("secret"), Buffer.from([2])]));
    mockRfb.connections[2]!.sendRaw(
      Buffer.concat([serverCutTextExtended(Buffer.from([0, 0, 0, 1, 9, 9])), Buffer.from([2])]),
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(Buffer.concat(op2Recv.recvQueue).equals(Buffer.from([2]))).toBe(true);
    expect(Buffer.concat(viewerRecv.recvQueue).equals(Buffer.from([2]))).toBe(true);

    // op2 takes control instantaneously (zero WS reconnect!)
    const stateUpdated = new Promise<void>((r) => op2Ctrl.once("message", () => r()));
    op2Ctrl.send(JSON.stringify({ type: "take_control" }));
    await stateUpdated;

    mockRfb.connections[0]!.receivedChunks.length = 0;
    mockRfb.connections[1]!.receivedChunks.length = 0;
    op2Recv.recvQueue.length = 0;

    op1Rfb.send(Buffer.concat([keyEventFrame(true, 0x50), fbuReqFrame()]));
    op2Rfb.send(keyEventFrame(true, 0x51));
    mockRfb.connections[1]!.sendRaw(serverCutTextClassic("hello-op2"));
    await new Promise((r) => setTimeout(r, 60));

    expect(Buffer.concat(mockRfb.connections[0]!.receivedChunks)[0]).toBe(3); // op1 KeyEvent now dropped!
    expect(Buffer.concat(mockRfb.connections[1]!.receivedChunks)[0]).toBe(4); // op2 KeyEvent now forwarded!
    expect(Buffer.concat(op2Recv.recvQueue).equals(serverCutTextClassic("hello-op2"))).toBe(true);

    // Viewer sends unknown opcode -> closed immediately with 4008!
    const viewerClosed = new Promise<number>((r) => viewerRfb.once("close", (code) => r(code)));
    viewerRfb.send(Buffer.from([0xfe, 0x00, 0x00]));
    expect(await viewerClosed).toBe(WS_CLOSE.PROTOCOL_VIOLATION);

    op1Ctrl.close();
    op2Ctrl.close();
    op1Rfb.close();
    op2Rfb.close();
  });
});
