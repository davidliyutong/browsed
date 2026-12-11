// Classic RFB 3.8 VncAuth (SecurityType = 2) DES challenge-response per RFC 6143 Section 7.2.2.
// Uses standard Node OpenSSL `des-ede3-ecb` with K||K||K (mathematically identical to single DES-ECB:
// E_K(D_K(E_K(P))) === E_K(P)), avoiding OpenSSL 3's disabled legacy `des-ecb` provider requirement.
import { createCipheriv, timingSafeEqual } from "node:crypto";

/** Reverses the 8 bits of a single byte (RFC 6143 / d3des key quirk). */
export function reverseByte(b: number): number {
  let r = 0;
  for (let i = 0; i < 8; i++) {
    r = (r << 1) | ((b >> i) & 1);
  }
  return r;
}

/** Converts an up-to-8-char VNC password into the 8-byte bit-reversed DES key. */
export function vncDesKey(password: string): Buffer {
  const raw = Buffer.from(password, "latin1");
  const key = Buffer.alloc(8, 0);
  const len = Math.min(raw.length, 8);
  for (let i = 0; i < len; i++) {
    key[i] = reverseByte(raw[i]!);
  }
  return key;
}

/** Encrypts a 16-byte RFB VncAuth challenge using the bit-reversed DES key in ECB mode. */
export function vncAuthResponse(password: string, challenge: Uint8Array): Buffer {
  if (challenge.byteLength !== 16) {
    throw new Error(`VncAuth challenge must be 16 bytes, got ${challenge.byteLength}`);
  }
  const key8 = vncDesKey(password);
  const key24 = Buffer.concat([key8, key8, key8]);
  const cipher = createCipheriv("des-ede3-ecb", key24, null);
  cipher.setAutoPadding(false);
  const out = Buffer.concat([cipher.update(challenge), cipher.final()]);
  if (out.length !== 16) {
    throw new Error(`unexpected VncAuth output length: ${out.length}`);
  }
  return out;
}

/** Constant-time verification of a 16-byte VncAuth response against a password & challenge. */
export function verifyVncAuthResponse(password: string, challenge: Uint8Array, response: Uint8Array): boolean {
  if (challenge.byteLength !== 16 || response.byteLength !== 16) return false;
  const expected = vncAuthResponse(password, challenge);
  return timingSafeEqual(expected, Buffer.from(response.buffer, response.byteOffset, response.byteLength));
}
