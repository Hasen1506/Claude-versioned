/**
 * Passwords and keys this server sends to other systems, kept so that a copy of the stored data does not give them away.
 * They are locked with SCP_STORE_PASSWORD, which the host keeps apart from the data. A server without it keeps them as
 * they are.
 */
import crypto from "node:crypto";
import { Refused } from "./refused.ts";

const MARK = "sealed:1:";
let known: { password: string; key: Buffer } | null = null;
function keyOf(): Buffer | null {
  const password = process.env.SCP_STORE_PASSWORD?.trim() ?? "";
  if (password.length < 20) return null;
  if (known?.password !== password) known = { password, key: crypto.scryptSync(password, "sapinaxis imports", 32) };
  return known!.key;
}

export function seal(text: string): string {
  const key = keyOf();
  if (!key || text.startsWith(MARK)) return text;
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key, iv), body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return MARK + Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
export function unseal(text: string): string {
  if (!text.startsWith(MARK)) return text;
  const raw = Buffer.from(text.slice(MARK.length), "base64"), key = keyOf();
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", key!, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
  } catch { throw new Refused("The saved header can't be read any more, because this server's password was changed. Enter the header again.", 422); }
}
const each = (h: Record<string, string>, f: (v: string) => string) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k, f(v)]));
export const sealAll = (h: Record<string, string>) => each(h, seal);
export const unsealAll = (h: Record<string, string>) => each(h, unseal);
