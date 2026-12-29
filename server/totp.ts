/** The six-digit codes of an authenticator app (RFC 6238: HMAC-SHA1, 30 seconds). */
import crypto from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const newTotpSecret = () => Array.from(crypto.randomBytes(32), (b) => ALPHABET[b & 31]).join("");

export function totpCode(secret: string, step: number): string {
  let bits = 0, held = 0;
  const key: number[] = [];
  for (const ch of secret) {
    bits = (bits << 5) | ALPHABET.indexOf(ch);
    held += 5;
    if (held >= 8) { held -= 8; key.push((bits >> held) & 255); bits &= (1 << held) - 1; }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac("sha1", Buffer.from(key)).update(counter).digest();
  const at = mac[19] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
export const totpStep = (now = Date.now()) => Math.floor(now / 30_000);

/** The time step a code belongs to (one either side of now is accepted), or null. Used steps are refused by `after`. */
export function totpMatch(secret: string, code: string, after: number, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const given = Buffer.from(code);
  for (const step of [totpStep(now) - 1, totpStep(now), totpStep(now) + 1]) {
    if (step > after && crypto.timingSafeEqual(Buffer.from(totpCode(secret, step)), given)) return step;
  }
  return null;
}
