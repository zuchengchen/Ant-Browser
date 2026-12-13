// RFC 6238 TOTP (HMAC-SHA1, 6 digits, 30 s), computed locally with WebCrypto.

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** A 160-bit secret: each of the 32 independent Base32 symbols carries five bits. */
export function newTOTPSecret(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => ALPHABET[byte & 31]).join("");
}

export function base32Decode(input: string): Uint8Array | null {
  const s = input.replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase();
  if (!s) return null;
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of s) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

const keyCache = new Map<string, Promise<CryptoKey>>();

export function clearTotpKeys() { keyCache.clear(); }

function importKey(secret: string, raw: Uint8Array): Promise<CryptoKey> {
  let k = keyCache.get(secret);
  if (!k) {
    k = crypto.subtle.importKey("raw", raw as BufferSource, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
    keyCache.set(secret, k);
  }
  return k;
}

/** Returns the code for the given unix time (seconds), or null for an invalid secret. */
export async function totpCode(secret: string, unixSeconds: number): Promise<string | null> {
  const raw = base32Decode(secret);
  if (!raw || raw.length === 0) return null;
  const key = await importKey(secret, raw);
  const step = Math.floor(unixSeconds / 30);
  const msg = new ArrayBuffer(8);
  const view = new DataView(msg);
  view.setUint32(0, Math.floor(step / 2 ** 32));
  view.setUint32(4, step >>> 0);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const off = sig[sig.length - 1] & 0x0f;
  const bin =
    ((sig[off] & 0x7f) << 24) | (sig[off + 1] << 16) | (sig[off + 2] << 8) | sig[off + 3];
  return String(bin % 1_000_000).padStart(6, "0");
}
