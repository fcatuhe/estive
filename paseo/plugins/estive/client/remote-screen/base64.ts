const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DECODE_TABLE = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i += 1) {
  DECODE_TABLE[ALPHABET.charCodeAt(i)] = i;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len === 0) return "";
  const parts: string[] = [];
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    parts.push(ALPHABET[(n >>> 18) & 63] + ALPHABET[(n >>> 12) & 63] + ALPHABET[(n >>> 6) & 63] + ALPHABET[n & 63]);
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i] << 16;
    parts.push(`${ALPHABET[(n >>> 18) & 63]}${ALPHABET[(n >>> 12) & 63]}==`);
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    parts.push(`${ALPHABET[(n >>> 18) & 63]}${ALPHABET[(n >>> 12) & 63]}${ALPHABET[(n >>> 6) & 63]}=`);
  }
  return parts.join("");
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[\r\n\s]/g, "");
  const len = clean.length;
  if (len === 0) return new Uint8Array(0);
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const outLen = Math.floor((len * 3) / 4) - padding;
  const out = new Uint8Array(outLen);
  let o = 0;
  for (let i = 0; i < len; i += 4) {
    const c0 = DECODE_TABLE[clean.charCodeAt(i)] ?? 0;
    const c1 = DECODE_TABLE[clean.charCodeAt(i + 1)] ?? 0;
    const c2 = i + 2 < len && clean.charCodeAt(i + 2) !== 61 ? (DECODE_TABLE[clean.charCodeAt(i + 2)] ?? 0) : 0;
    const c3 = i + 3 < len && clean.charCodeAt(i + 3) !== 61 ? (DECODE_TABLE[clean.charCodeAt(i + 3)] ?? 0) : 0;
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (o < outLen) out[o++] = (n >>> 16) & 255;
    if (o < outLen) out[o++] = (n >>> 8) & 255;
    if (o < outLen) out[o++] = n & 255;
  }
  return out;
}
