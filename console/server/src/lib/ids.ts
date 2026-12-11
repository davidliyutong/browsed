const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
// Printable ASCII alphanumeric for RFB VncAuth (max 8 chars, no whitespace/control chars).
const VNC_PW_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** Uniform random string using rejection sampling to avoid modulo bias. */
export function randomString(length: number, alphabet = B62): string {
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < length) {
    for (const b of randomBytes(length * 2)) {
      if (b < limit) out += alphabet[b % alphabet.length];
      if (out.length === length) break;
    }
  }
  return out;
}

/** 16 lowercase base32 chars (80 bits of entropy) per docs/API.md. */
export const newId = () => randomString(16, B32);

/** Opaque session token handed to clients in browsed_session cookie (SHA-256 stored in DB). */
export const newToken = () => `browsed_${randomString(32)}`;

/** 8 printable ASCII chars for RFB VncAuth (classic DES 8-byte key). */
export const newVncPassword = () => randomString(8, VNC_PW_ALPHABET);
