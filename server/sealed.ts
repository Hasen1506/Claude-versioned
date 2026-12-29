/**
 * Passwords and keys this server sends to other systems, kept so that a copy of the stored data does not give them away.
 * They are locked with SCP_SECRET_KEY (preferred) or SCP_STORE_PASSWORD (20+ chars), which the host keeps apart from the
 * data. New values use `sealed:2:` (AES-256-GCM with random 16-byte salt and optional AAD); legacy `sealed:1:` values
 * remain readable. A server without a key logs a one-time warning in file mode and keeps them as they are.
 */
import crypto from "node:crypto";
import { Refused } from "./refused.ts";

const MARK_V1 = "sealed:1:";
const MARK_V2 = "sealed:2:";
const LEGACY_SALT = "sapinaxis imports";
const MIN_KEY_LEN = 20;
const MAX_KEY_CACHE = 64;

const keyCache = new Map<string, Buffer>();
let warnedPlaintext = false;

function secretOf(): string | null {
  const dedicated = process.env.SCP_SECRET_KEY?.trim() ?? "";
  if (dedicated) return dedicated.length >= MIN_KEY_LEN ? dedicated : null;
  const password = process.env.SCP_STORE_PASSWORD?.trim() ?? "";
  return password.length >= MIN_KEY_LEN ? password : null;
}

function warnPlaintextOnce(): void {
  if (warnedPlaintext) return;
  const isMemory = process.env.SCP_DISABLE_PERSIST === "1";
  const isFileMode = !isMemory && process.env.SCP_STORE !== "firestore" && (!process.env.K_SERVICE || process.env.SCP_STORE === "file");
  if (!isFileMode) return;
  warnedPlaintext = true;
  console.warn("[sealed] Storing integration headers unencrypted because neither SCP_SECRET_KEY nor SCP_STORE_PASSWORD (20+ characters) is configured.");
}

function deriveKey(secret: string, salt: Buffer | string): Buffer {
  const secretHash = crypto.createHash("sha256").update(secret).digest("hex");
  const saltTag = typeof salt === "string" ? `v1:${salt}` : `v2:${salt.toString("hex")}`;
  const cacheKey = `${secretHash}:${saltTag}`;
  const cached = keyCache.get(cacheKey);
  if (cached) {
    keyCache.delete(cacheKey);
    keyCache.set(cacheKey, cached);
    return cached;
  }
  const key = crypto.scryptSync(secret, salt, 32);
  if (keyCache.size >= MAX_KEY_CACHE) {
    const oldest = keyCache.keys().next().value;
    if (oldest !== undefined) keyCache.delete(oldest);
  }
  keyCache.set(cacheKey, key);
  return key;
}

export const isSealed = (text: string): boolean => text.startsWith(MARK_V1) || text.startsWith(MARK_V2);

export function seal(text: string, aad = ""): string {
  if (isSealed(text)) return text;
  const secret = secretOf();
  if (!secret) {
    warnPlaintextOnce();
    return text;
  }
  const salt = crypto.randomBytes(16);
  const key = deriveKey(secret, salt);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  if (aad) c.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return MARK_V2 + Buffer.concat([salt, iv, c.getAuthTag(), body]).toString("base64");
}

export function unseal(text: string, aad = ""): string {
  const isV2 = text.startsWith(MARK_V2);
  const isV1 = text.startsWith(MARK_V1);
  if (!isV1 && !isV2) return text;
  const secret = secretOf();
  if (!secret) {
    throw new Refused("The saved header can't be read because SCP_SECRET_KEY / SCP_STORE_PASSWORD is missing or shorter than 20 characters.", 422);
  }
  const raw = Buffer.from(text.slice((isV2 ? MARK_V2 : MARK_V1).length), "base64");
  const minLen = isV2 ? 16 + 12 + 16 : 12 + 16;
  if (raw.length < minLen) {
    throw new Refused("The saved header is damaged and can't be read. Enter the header again.", 422);
  }
  try {
    const salt = isV2 ? raw.subarray(0, 16) : LEGACY_SALT;
    const offset = isV2 ? 16 : 0;
    const key = deriveKey(secret, salt);
    const d = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(offset, offset + 12));
    d.setAuthTag(raw.subarray(offset + 12, offset + 28));
    if (aad) d.setAAD(Buffer.from(aad, "utf8"));
    return Buffer.concat([d.update(raw.subarray(offset + 28)), d.final()]).toString("utf8");
  } catch {
    throw new Refused("The saved header can't be read any more, because this server's key or password was changed. Enter the header again.", 422);
  }
}

const each = (h: Record<string, string>, f: (k: string, v: string) => string) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k, f(k, v)]));
export const sealAll = (h: Record<string, string>, scope = "") => each(h, (k, v) => seal(v, scope ? `${scope}:${k}` : ""));
export const unsealAll = (h: Record<string, string>, scope = "") => each(h, (k, v) => unseal(v, scope ? `${scope}:${k}` : ""));
