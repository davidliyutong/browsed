// Streaming binary RFB 3.8 frame parsers & security gates (Client->Server and Server->Client).
// Handles arbitrary TCP/WebSocket fragmentation (down to 1 byte) and multi-frame coalescing.
import type { CollabPolicy, LiveSession } from "../collab/types";

export const MAX_CUT_TEXT_BYTES = 16 * 1024 * 1024; // 16 MiB cap against memory DoS
export const MAX_C2S_BUFFER_BYTES = MAX_CUT_TEXT_BYTES + 64 * 1024; // 16 MiB + header headroom
export const MAX_S2C_BUFFER_BYTES = 64 * 1024 * 1024; // 64 MiB cap (fits a full 4K 32bpp raw frame + headroom)
const MAX_DESKTOP_NAME_BYTES = 64 * 1024;
const MAX_SET_ENCODINGS = 256;

export class RfbProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RfbProtocolError";
  }
}

export type PixelFormat = {
  bitsPerPixel: number;
  depth: number;
  bigEndian: boolean;
  trueColor: boolean;
  redMax: number;
  greenMax: number;
  blueMax: number;
};

export function parsePixelFormat(buf: Buffer, offset = 0): PixelFormat {
  const bitsPerPixel = buf[offset]!;
  const depth = buf[offset + 1]!;
  const bigEndian = buf[offset + 2]! !== 0;
  const trueColor = buf[offset + 3]! !== 0;
  const redMax = buf.readUInt16BE(offset + 4);
  const greenMax = buf.readUInt16BE(offset + 6);
  const blueMax = buf.readUInt16BE(offset + 8);
  if (bitsPerPixel !== 8 && bitsPerPixel !== 16 && bitsPerPixel !== 32) {
    throw new RfbProtocolError(`unsupported bitsPerPixel: ${bitsPerPixel}`);
  }
  return { bitsPerPixel, depth, bigEndian, trueColor, redMax, greenMax, blueMax };
}

function bytesPerPixel(pf: PixelFormat): number {
  return pf.bitsPerPixel >> 3;
}

function tightPixelSize(pf: PixelFormat): number {
  if (
    pf.trueColor &&
    pf.depth <= 24 &&
    pf.bitsPerPixel === 32 &&
    pf.redMax <= 255 &&
    pf.greenMax <= 255 &&
    pf.blueMax <= 255
  ) {
    return 3;
  }
  return bytesPerPixel(pf);
}

// Encodings explicitly supported by S2CRfbFilter or parameter/capability pseudo-encodings.
// Any encoding outside this allowlist is filtered out of SetEncodings so Xvnc never emits
// an unparseable rectangle encoding on the S2C stream.
export const RFB_ENCODING = {
  RAW: 0,
  COPY_RECT: 1,
  RRE: 2,
  HEXTILE: 5,
  ZLIB: 6,
  TIGHT: 7,
  ZRLE: 16,
  DESKTOP_SIZE: -223,
  LAST_RECT: -224,
  CURSOR: -239,
  X_CURSOR: -240,
  QEMU_EXTENDED_KEY_EVENT: -258,
  TIGHT_PNG: -260,
  QEMU_LED_STATE: -261,
  DESKTOP_NAME: -307,
  EXTENDED_DESKTOP_SIZE: -308,
  FENCE: -312,
  CONTINUOUS_UPDATES: -313,
  EXTENDED_CLIPBOARD: -1063131698, // 0xc0a1e5ce as signed int32
} as const;

export function isAllowedEncoding(enc: number): boolean {
  switch (enc) {
    case RFB_ENCODING.RAW:
    case RFB_ENCODING.COPY_RECT:
    case RFB_ENCODING.RRE:
    case RFB_ENCODING.HEXTILE:
    case RFB_ENCODING.ZLIB:
    case RFB_ENCODING.TIGHT:
    case RFB_ENCODING.TIGHT_PNG:
    case RFB_ENCODING.ZRLE:
    case RFB_ENCODING.DESKTOP_SIZE:
    case RFB_ENCODING.LAST_RECT:
    case RFB_ENCODING.CURSOR:
    case RFB_ENCODING.X_CURSOR:
    case RFB_ENCODING.QEMU_EXTENDED_KEY_EVENT:
    case RFB_ENCODING.QEMU_LED_STATE:
    case RFB_ENCODING.DESKTOP_NAME:
    case RFB_ENCODING.EXTENDED_DESKTOP_SIZE:
    case RFB_ENCODING.FENCE:
    case RFB_ENCODING.CONTINUOUS_UPDATES:
    case RFB_ENCODING.EXTENDED_CLIPBOARD:
      return true;
    default:
      // JPEG quality levels (-32..-23), compression levels (-256..-247),
      // fine-grained JPEG quality (-512..-412), JPEG subsampling (-768..-763).
      return (
        (enc >= -32 && enc <= -23) ||
        (enc >= -256 && enc <= -247) ||
        (enc >= -512 && enc <= -412) ||
        (enc >= -768 && enc <= -763)
      );
  }
}

function parseCutTextPayloadLength(rawSignedLen: number, direction: string): number {
  if (rawSignedLen === -2147483648) {
    throw new RfbProtocolError(`${direction} CutText length overflow`);
  }
  const len = rawSignedLen < 0 ? -rawSignedLen : rawSignedLen;
  if (len > MAX_CUT_TEXT_BYTES) {
    throw new RfbProtocolError(`${direction} CutText payload (${len} bytes) exceeds limit`);
  }
  return len;
}

// ============================================================================
// Client -> Server RFB Frame Parser & Default-Deny Security Gate
// ============================================================================

export type C2SGateCallbacks = {
  getSession: () => LiveSession;
  getPolicy: () => CollabPolicy;
  onForward: (frame: Buffer) => void;
  onDrop?: (opcode: number) => void;
  onPixelFormat?: (pf: PixelFormat) => void;
};

export class C2SRfbGate {
  private buf: Buffer = Buffer.alloc(0);

  constructor(private readonly cb: C2SGateCallbacks) {}

  /** Feeds an arbitrary chunk of client bytes; may emit 0, 1, or many frames. */
  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (this.buf.length + chunk.length > MAX_C2S_BUFFER_BYTES) {
      this.buf = Buffer.alloc(0);
      throw new RfbProtocolError(`C2S RFB buffer exceeds ${MAX_C2S_BUFFER_BYTES} bytes`);
    }
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);

    let offset = 0;
    while (offset < this.buf.length) {
      const opcode = this.buf[offset]!;
      const avail = this.buf.length - offset;

      switch (opcode) {
        // 0: SetPixelFormat (20 bytes) — ALWAYS ALLOWED
        case 0: {
          if (avail < 20) {
            this.trim(offset);
            return;
          }
          const frame = this.buf.subarray(offset, offset + 20);
          const pf = parsePixelFormat(frame, 4);
          this.cb.onPixelFormat?.(pf);
          this.cb.onForward(Buffer.from(frame));
          offset += 20;
          break;
        }

        // 2: SetEncodings (4 + 4*n bytes) — ALWAYS ALLOWED (filtered to supported S2C encodings)
        case 2: {
          if (avail < 4) {
            this.trim(offset);
            return;
          }
          const count = this.buf.readUInt16BE(offset + 2);
          if (count > MAX_SET_ENCODINGS) {
            throw new RfbProtocolError(`SetEncodings count too large: ${count}`);
          }
          const total = 4 + count * 4;
          if (avail < total) {
            this.trim(offset);
            return;
          }
          const kept: number[] = [];
          for (let i = 0; i < count; i++) {
            const enc = this.buf.readInt32BE(offset + 4 + i * 4);
            if (isAllowedEncoding(enc)) kept.push(enc);
          }
          const out = Buffer.allocUnsafe(4 + kept.length * 4);
          out[0] = 2;
          out[1] = 0;
          out.writeUInt16BE(kept.length, 2);
          for (let i = 0; i < kept.length; i++) {
            out.writeInt32BE(kept[i]!, 4 + i * 4);
          }
          this.cb.onForward(out);
          offset += total;
          break;
        }

        // 3: FramebufferUpdateRequest (10 bytes) — ALWAYS ALLOWED
        case 3: {
          if (avail < 10) {
            this.trim(offset);
            return;
          }
          this.cb.onForward(Buffer.from(this.buf.subarray(offset, offset + 10)));
          offset += 10;
          break;
        }

        // 4: KeyEvent (8 bytes) — GATED
        case 4: {
          if (avail < 8) {
            this.trim(offset);
            return;
          }
          const frame = this.buf.subarray(offset, offset + 8);
          const session = this.cb.getSession();
          const allowed = this.cb.getPolicy().canSendInput(session, {
            kind: "key",
            down: frame[1]! !== 0,
            keysym: frame.readUInt32BE(4),
          });
          if (allowed) this.cb.onForward(Buffer.from(frame));
          else this.cb.onDrop?.(opcode);
          offset += 8;
          break;
        }

        // 5: PointerEvent (6 bytes) — GATED
        case 5: {
          if (avail < 6) {
            this.trim(offset);
            return;
          }
          const frame = this.buf.subarray(offset, offset + 6);
          const session = this.cb.getSession();
          const allowed = this.cb.getPolicy().canSendInput(session, {
            kind: "pointer",
            buttonMask: frame[1]!,
            x: frame.readUInt16BE(2),
            y: frame.readUInt16BE(4),
          });
          if (allowed) this.cb.onForward(Buffer.from(frame));
          else this.cb.onDrop?.(opcode);
          offset += 6;
          break;
        }

        // 6: ClientCutText (8 + |i32 length| bytes, supports Extended Clipboard negative length) — GATED
        case 6: {
          if (avail < 8) {
            this.trim(offset);
            return;
          }
          const rawLen = this.buf.readInt32BE(offset + 4);
          const payloadLen = parseCutTextPayloadLength(rawLen, "Client");
          const total = 8 + payloadLen;
          if (avail < total) {
            this.trim(offset);
            return;
          }
          const session = this.cb.getSession();
          if (this.cb.getPolicy().canWriteClipboard(session)) {
            this.cb.onForward(Buffer.from(this.buf.subarray(offset, offset + total)));
          } else {
            this.cb.onDrop?.(opcode);
          }
          offset += total;
          break;
        }

        // 150: EnableContinuousUpdates (10 bytes) — ALWAYS ALLOWED
        case 150: {
          if (avail < 10) {
            this.trim(offset);
            return;
          }
          this.cb.onForward(Buffer.from(this.buf.subarray(offset, offset + 10)));
          offset += 10;
          break;
        }

        // 248: ClientFence (9 + length bytes) — ALWAYS ALLOWED
        case 248: {
          if (avail < 9) {
            this.trim(offset);
            return;
          }
          const len = this.buf[offset + 8]!;
          const total = 9 + len;
          if (avail < total) {
            this.trim(offset);
            return;
          }
          this.cb.onForward(Buffer.from(this.buf.subarray(offset, offset + total)));
          offset += total;
          break;
        }

        // 251: SetDesktopSize (8 + numScreens * 16 bytes) — GATED
        case 251: {
          if (avail < 8) {
            this.trim(offset);
            return;
          }
          const numScreens = this.buf[offset + 6]!;
          const total = 8 + numScreens * 16;
          if (avail < total) {
            this.trim(offset);
            return;
          }
          const session = this.cb.getSession();
          if (this.cb.getPolicy().canResize(session)) {
            this.cb.onForward(Buffer.from(this.buf.subarray(offset, offset + total)));
          } else {
            this.cb.onDrop?.(opcode);
          }
          offset += total;
          break;
        }

        // 255: QEMU Client Message — GATED (only submessage 0: Extended Key Event, 12 bytes)
        case 255: {
          if (avail < 2) {
            this.trim(offset);
            return;
          }
          const submessage = this.buf[offset + 1]!;
          if (submessage !== 0) {
            throw new RfbProtocolError(`unsupported QEMU client submessage: ${submessage}`);
          }
          if (avail < 12) {
            this.trim(offset);
            return;
          }
          const frame = this.buf.subarray(offset, offset + 12);
          const session = this.cb.getSession();
          const allowed = this.cb.getPolicy().canSendInput(session, {
            kind: "qemu_key",
            down: frame.readUInt16BE(2) !== 0,
            keysym: frame.readUInt32BE(4),
            keycode: frame.readUInt32BE(8),
          });
          if (allowed) {
            this.cb.onForward(Buffer.from(frame));
          } else {
            this.cb.onDrop?.(opcode);
          }
          offset += 12;
          break;
        }

        // Default-deny: any unknown opcode terminates connection fail-closed (4008).
        default: {
          throw new RfbProtocolError(`disallowed or unknown RFB client opcode: ${opcode}`);
        }
      }
    }

    this.buf = Buffer.alloc(0);
  }

  private trim(offset: number): void {
    if (offset > 0) {
      this.buf = Buffer.from(this.buf.subarray(offset));
    }
  }
}

// ============================================================================
// Server -> Client RFB Streaming Parser & Clipboard Isolation Filter
// ============================================================================

export type S2CFilterCallbacks = {
  getSession: () => LiveSession;
  getPolicy: () => CollabPolicy;
  onForward: (chunk: Buffer) => void;
  onStripClipboard?: () => void;
};

/** Reads TigerVNC Tight 1-to-3-byte compact length at `offset`; returns null if incomplete. */
function readCompactLength(buf: Buffer, offset: number): { value: number; next: number } | null {
  if (offset >= buf.length) return null;
  const b0 = buf[offset]!;
  let len = b0 & 0x7f;
  if ((b0 & 0x80) === 0) return { value: len, next: offset + 1 };

  if (offset + 1 >= buf.length) return null;
  const b1 = buf[offset + 1]!;
  len |= (b1 & 0x7f) << 7;
  if ((b1 & 0x80) === 0) return { value: len, next: offset + 2 };

  if (offset + 2 >= buf.length) return null;
  const b2 = buf[offset + 2]!;
  len |= b2 << 14;
  return { value: len, next: offset + 3 };
}

function assertRectPayloadLimit(payloadBytes: number, label: string): void {
  if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 0 || payloadBytes + 12 > MAX_S2C_BUFFER_BYTES) {
    throw new RfbProtocolError(`S2C ${label} payload (${payloadBytes} bytes) exceeds limit`);
  }
}

/**
 * Parses one FramebufferUpdate rectangle starting at `offset` (including its 12-byte header).
 * Returns `{ next, isLastRect }` once the entire rectangle is present, or `null` if more bytes are needed.
 */
function parseRect(
  buf: Buffer,
  offset: number,
  pf: PixelFormat,
): { next: number; isLastRect: boolean } | null {
  if (buf.length - offset < 12) return null;
  const w = buf.readUInt16BE(offset + 4);
  const h = buf.readUInt16BE(offset + 6);
  const encoding = buf.readInt32BE(offset + 8);
  const bpp = bytesPerPixel(pf);
  let pos = offset + 12;

  switch (encoding) {
    case RFB_ENCODING.RAW: {
      const payloadBytes = w * h * bpp;
      assertRectPayloadLimit(payloadBytes, "Raw");
      const end = pos + payloadBytes;
      return buf.length >= end ? { next: end, isLastRect: false } : null;
    }

    case RFB_ENCODING.COPY_RECT: {
      const end = pos + 4;
      return buf.length >= end ? { next: end, isLastRect: false } : null;
    }

    case RFB_ENCODING.RRE: {
      if (buf.length - pos < 4) return null;
      const nSubrects = buf.readUInt32BE(pos);
      const payloadBytes = 4 + bpp + nSubrects * (bpp + 8);
      assertRectPayloadLimit(payloadBytes, "RRE");
      const end = pos + payloadBytes;
      return buf.length >= end ? { next: end, isLastRect: false } : null;
    }

    case RFB_ENCODING.HEXTILE: {
      for (let ty = 0; ty < h; ty += 16) {
        const th = Math.min(16, h - ty);
        for (let tx = 0; tx < w; tx += 16) {
          const tw = Math.min(16, w - tx);
          if (pos >= buf.length) return null;
          const subenc = buf[pos++]!;
          if (subenc & 1) {
            // Raw tile
            pos += tw * th * bpp;
            if (pos > buf.length) return null;
          } else {
            if (subenc & 2) pos += bpp; // BackgroundSpecified
            if (subenc & 4) pos += bpp; // ForegroundSpecified
            if (subenc & 8) {
              // AnySubrects
              if (pos >= buf.length) return null;
              const nSubrects = buf[pos++]!;
              const subrectBytes = subenc & 16 ? bpp + 2 : 2;
              pos += nSubrects * subrectBytes;
            }
            if (pos > buf.length) return null;
          }
        }
      }
      return { next: pos, isLastRect: false };
    }

    case RFB_ENCODING.TIGHT:
    case RFB_ENCODING.TIGHT_PNG: {
      if (pos >= buf.length) return null;
      const cc = buf[pos++]!;
      const compType = cc >> 4;
      const tpSize = tightPixelSize(pf);

      if (compType === 8) {
        // FillCompression
        const end = pos + tpSize;
        return buf.length >= end ? { next: end, isLastRect: false } : null;
      }

      if (compType === 9 || (encoding === RFB_ENCODING.TIGHT_PNG && compType === 10)) {
        // JpegCompression or PngCompression
        const cl = readCompactLength(buf, pos);
        if (!cl) return null;
        const end = cl.next + cl.value;
        return buf.length >= end ? { next: end, isLastRect: false } : null;
      }

      if (compType <= 7) {
        // BasicCompression
        let filterId = 0;
        if (cc & 0x40) {
          if (pos >= buf.length) return null;
          filterId = buf[pos++]!;
        }
        let uncompressedLen: number;
        if (filterId === 0 || filterId === 2) {
          // CopyFilter or GradientFilter
          uncompressedLen = w * h * tpSize;
        } else if (filterId === 1) {
          // PaletteFilter
          if (pos >= buf.length) return null;
          const nColorsMinus1 = buf[pos++]!;
          const paletteBytes = (nColorsMinus1 + 1) * tpSize;
          pos += paletteBytes;
          if (pos > buf.length) return null;
          uncompressedLen = nColorsMinus1 <= 1 ? Math.ceil(w / 8) * h : w * h;
        } else {
          throw new RfbProtocolError(`invalid Tight filter id: ${filterId}`);
        }

        if (uncompressedLen < 12) {
          const end = pos + uncompressedLen;
          return buf.length >= end ? { next: end, isLastRect: false } : null;
        }
        const cl = readCompactLength(buf, pos);
        if (!cl) return null;
        const end = cl.next + cl.value;
        return buf.length >= end ? { next: end, isLastRect: false } : null;
      }

      throw new RfbProtocolError(`invalid Tight compression control: 0x${cc.toString(16)}`);
    }

    case RFB_ENCODING.ZLIB:
    case RFB_ENCODING.ZRLE: {
      if (buf.length - pos < 4) return null;
      const len = buf.readUInt32BE(pos);
      assertRectPayloadLimit(4 + len, encoding === RFB_ENCODING.ZLIB ? "Zlib" : "ZRLE");
      const end = pos + 4 + len;
      return buf.length >= end ? { next: end, isLastRect: false } : null;
    }

    case RFB_ENCODING.DESKTOP_SIZE:
    case RFB_ENCODING.QEMU_EXTENDED_KEY_EVENT:
      return { next: pos, isLastRect: false };

    case RFB_ENCODING.LAST_RECT:
      return { next: pos, isLastRect: true };

    case RFB_ENCODING.CURSOR: {
      const bitmaskRow = Math.floor((w + 7) / 8);
      const payloadBytes = w * h * bpp + bitmaskRow * h;
      assertRectPayloadLimit(payloadBytes, "Cursor");
      const end = pos + payloadBytes;
      return buf.length >= end ? { next: end, isLastRect: false } : null;
    }

    case RFB_ENCODING.X_CURSOR: {
      if (w * h === 0) return { next: pos, isLastRect: false };
      const bitmaskRow = Math.floor((w + 7) / 8);
      const payloadBytes = 6 + 2 * bitmaskRow * h;
      assertRectPayloadLimit(payloadBytes, "XCursor");
      const end = pos + payloadBytes;
      return buf.length >= end ? { next: end, isLastRect: false } : null;
    }

    case RFB_ENCODING.QEMU_LED_STATE: {
      const end = pos + 1;
      return buf.length >= end ? { next: end, isLastRect: false } : null;
    }

    case RFB_ENCODING.DESKTOP_NAME: {
      if (buf.length - pos < 4) return null;
      const len = buf.readUInt32BE(pos);
      if (len > MAX_DESKTOP_NAME_BYTES) {
        throw new RfbProtocolError(`S2C DesktopName (${len} bytes) exceeds limit`);
      }
      const end = pos + 4 + len;
      return buf.length >= end ? { next: end, isLastRect: false } : null;
    }

    case RFB_ENCODING.EXTENDED_DESKTOP_SIZE: {
      if (buf.length - pos < 4) return null;
      const numScreens = buf[pos]!;
      const end = pos + 4 + numScreens * 16;
      return buf.length >= end ? { next: end, isLastRect: false } : null;
    }

    default:
      throw new RfbProtocolError(`unsupported RFB server rectangle encoding: ${encoding}`);
  }
}

export class S2CRfbFilter {
  private buf: Buffer = Buffer.alloc(0);
  private pf: PixelFormat;
  private remainingRects = 0;

  constructor(
    initialPixelFormat: PixelFormat,
    private readonly cb: S2CFilterCallbacks,
  ) {
    this.pf = initialPixelFormat;
  }

  setPixelFormat(pf: PixelFormat): void {
    this.pf = pf;
  }

  /** Feeds an arbitrary chunk of upstream server bytes; strips ServerCutText when policy denies clipboard read. */
  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (this.buf.length + chunk.length > MAX_S2C_BUFFER_BYTES) {
      this.buf = Buffer.alloc(0);
      throw new RfbProtocolError(`S2C RFB buffer exceeds ${MAX_S2C_BUFFER_BYTES} bytes`);
    }
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);

    let offset = 0;
    const pendingOut: Buffer[] = [];
    const flushOut = () => {
      if (pendingOut.length === 1) {
        this.cb.onForward(pendingOut[0]!);
      } else if (pendingOut.length > 1) {
        this.cb.onForward(Buffer.concat(pendingOut));
      }
      pendingOut.length = 0;
    };

    try {
      while (offset < this.buf.length) {
        if (this.remainingRects > 0) {
          const parsed = parseRect(this.buf, offset, this.pf);
          if (!parsed) {
            this.trim(offset);
            flushOut();
            return;
          }
          pendingOut.push(Buffer.from(this.buf.subarray(offset, parsed.next)));
          offset = parsed.next;
          this.remainingRects = parsed.isLastRect ? 0 : this.remainingRects - 1;
          continue;
        }

        const opcode = this.buf[offset]!;
        const avail = this.buf.length - offset;

        switch (opcode) {
          // 0: FramebufferUpdate (4-byte header + numRects rectangles)
          case 0: {
            if (avail < 4) {
              this.trim(offset);
              flushOut();
              return;
            }
            const numRects = this.buf.readUInt16BE(offset + 2);
            pendingOut.push(Buffer.from(this.buf.subarray(offset, offset + 4)));
            offset += 4;
            this.remainingRects = numRects;
            break;
          }

          // 1: SetColourMapEntries (6 + numColours * 6 bytes)
          case 1: {
            if (avail < 6) {
              this.trim(offset);
              flushOut();
              return;
            }
            const numColours = this.buf.readUInt16BE(offset + 4);
            const total = 6 + numColours * 6;
            if (avail < total) {
              this.trim(offset);
              flushOut();
              return;
            }
            pendingOut.push(Buffer.from(this.buf.subarray(offset, offset + total)));
            offset += total;
            break;
          }

          // 2: Bell (1 byte)
          case 2: {
            pendingOut.push(Buffer.from(this.buf.subarray(offset, offset + 1)));
            offset += 1;
            break;
          }

          // 3: ServerCutText (8 + |i32 length| bytes, including Extended Clipboard negative length)
          case 3: {
            if (avail < 8) {
              this.trim(offset);
              flushOut();
              return;
            }
            const rawLen = this.buf.readInt32BE(offset + 4);
            const payloadLen = parseCutTextPayloadLength(rawLen, "Server");
            const total = 8 + payloadLen;
            if (avail < total) {
              this.trim(offset);
              flushOut();
              return;
            }
            if (this.cb.getPolicy().canReadClipboard(this.cb.getSession())) {
              pendingOut.push(Buffer.from(this.buf.subarray(offset, offset + total)));
            } else {
              this.cb.onStripClipboard?.();
            }
            offset += total;
            break;
          }

          // 150: EndOfContinuousUpdates (1 byte)
          case 150: {
            pendingOut.push(Buffer.from(this.buf.subarray(offset, offset + 1)));
            offset += 1;
            break;
          }

          // 248: ServerFence (9 + length bytes)
          case 248: {
            if (avail < 9) {
              this.trim(offset);
              flushOut();
              return;
            }
            const len = this.buf[offset + 8]!;
            const total = 9 + len;
            if (avail < total) {
              this.trim(offset);
              flushOut();
              return;
            }
            pendingOut.push(Buffer.from(this.buf.subarray(offset, offset + total)));
            offset += total;
            break;
          }

          default:
            throw new RfbProtocolError(`unknown RFB server opcode: ${opcode}`);
        }
      }

      this.buf = Buffer.alloc(0);
      flushOut();
    } catch (e) {
      flushOut();
      throw e;
    }
  }

  private trim(offset: number): void {
    if (offset > 0) {
      this.buf = Buffer.from(this.buf.subarray(offset));
    }
  }
}
