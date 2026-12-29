/**
 * What one address may keep here without an account: anybody can make up browser keys, so the limit is on the address.
 * Counted in memory, for a day at a time; a restart starts the count again.
 */
import fs from "node:fs";
import path from "node:path";
import { isIPv6 } from "node:net";
import { Refused } from "../refused.ts";

const DAY = 86_400_000, HOUR = 3_600_000;
/** A small file costs a write too, and the free database allows 40,000 a day. */
const LEAST = 32 * 1024;
const MOST_KEYS = 300;
const MAX_ADDRESSES = 10_000;
const DEFAULT_GUEST_TTL_DAYS = 30;

/** `SCP_GUEST_MB`: 100 unless set; 0 keeps nothing for anybody signed out. */
export function guestBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SCP_GUEST_MB?.trim(), n = Number(raw);
  return (raw && Number.isFinite(n) && n >= 0 ? n : 100) * 1024 * 1024;
}

/** One home or office has a whole IPv6 block (/64) to choose addresses from: the block counts as one. */
export function household(ip: string): string {
  const clean = ip.trim().split("%")[0];
  if (!isIPv6(clean)) return clean;
  const dotted = /^(?:(?:0{1,4}:){5}|::)ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(clean);
  if (dotted) return dotted[1];
  const [head, tail] = clean.split("::");
  const first = head ? head.split(":") : [];
  const last = tail !== undefined && tail ? tail.split(":") : [];
  // Handle mixed dotted IPv4-mapped forms such as 0:0::ffff:127.0.0.1
  if (last.length && last.at(-1)!.includes(".")) {
    const v4 = last.pop()!;
    const words = [...first, ...Array(Math.max(0, 6 - first.length - last.length)).fill("0"), ...last].map((x) => parseInt(x, 16));
    if (words.length === 6 && words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff) return v4;
    return clean;
  }
  const all = (tail === undefined ? first : [...first, ...Array(Math.max(0, 8 - first.length - last.length)).fill("0"), ...last]).map((x) => parseInt(x, 16));
  if (all.length === 8 && all.slice(0, 5).every((w) => w === 0) && all[5] === 0xffff) {
    const hi = all[6], lo = all[7];
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return `${all.slice(0, 4).map((w) => w.toString(16)).join(":")}::/64`;
}

interface Count { since: number; bytes: number }
interface KeyTrack { since: number; seen: Set<string> }
const kept = new Map<string, Count>();
const keys = new Map<string, KeyTrack>();

function sweepMaps(now = Date.now()): void {
  for (const [k, c] of kept) if (now - c.since > DAY) kept.delete(k);
  for (const [k, c] of keys) if (now - c.since > HOUR) keys.delete(k);
}
function setBounded<V extends { since: number }>(map: Map<string, V>, key: string, value: V, ttl: number, now: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_ADDRESSES) {
    for (const [k, v] of map) if (now - v.since > ttl) map.delete(k);
    while (map.size >= MAX_ADDRESSES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

function newestMtime(dir: string): number {
  let latest = fs.statSync(dir).mtimeMs;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const st = fs.lstatSync(full);
    if (st.mtimeMs > latest) latest = st.mtimeMs;
    if (entry.isDirectory()) {
      const sub = newestMtime(full);
      if (sub > latest) latest = sub;
    }
  }
  return latest;
}

/** Remove idle guest `browsers/<sha256>` directories in file mode past TTL. */
export function pruneGuestDirs(
  root = path.resolve(process.env.SCP_DATA_DIR || ".scp-data"),
  ttlMs = (Number(process.env.SCP_GUEST_TTL_DAYS) > 0 ? Number(process.env.SCP_GUEST_TTL_DAYS) : DEFAULT_GUEST_TTL_DAYS) * DAY,
  now = Date.now(),
): number {
  const browsersDir = path.join(root, "browsers");
  if (!fs.existsSync(browsersDir)) return 0;
  let removed = 0;
  for (const entry of fs.readdirSync(browsersDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
    const full = path.join(browsersDir, entry.name);
    try {
      if (now - newestMtime(full) > ttlMs) {
        fs.rmSync(full, { recursive: true, force: true });
        removed++;
      }
    } catch {
      // Ignore concurrent removal or transient filesystem error on individual guest folder.
    }
  }
  return removed;
}

function isFileMode(): boolean {
  if (process.env.SCP_DISABLE_PERSIST === "1") return false;
  if (process.env.SCP_STORE === "firestore") return false;
  return !process.env.K_SERVICE || process.env.SCP_STORE === "file";
}

setInterval(() => {
  sweepMaps();
  if (isFileMode()) {
    try { pruneGuestDirs(); } catch { /* best-effort background cleanup */ }
  }
}, HOUR).unref();

const usedBy = (address: string) => {
  const c = kept.get(address);
  return c && Date.now() - c.since <= DAY ? c.bytes : 0;
};
export const guestIsFull = (address: string): boolean => usedBy(household(address)) >= guestBytes();
/** Before anything is written, so a refused save leaves nothing half done. */
export function guestMayKeep(address: string): void {
  if (!guestIsFull(address)) return;
  throw new Refused(guestBytes() === 0 ? "Sign in to save your work here." : "This connection has saved as much as it can today without an account. Sign in, or try again tomorrow.", 429);
}
export function guestKept(address: string, bytes: number): void {
  const at = household(address), now = Date.now(), used = usedBy(at);
  setBounded(kept, at, { since: used ? kept.get(at)!.since : now, bytes: used + Math.max(LEAST, bytes) }, DAY, now);
}

/** Looking a browser's key up costs a read of the database, so one address can't try new ones all day. */
export function guestKey(address: string, key: string): void {
  const at = household(address), now = Date.now();
  let c = keys.get(at);
  if (!c || now - c.since > HOUR) {
    c = { since: now, seen: new Set() };
  }
  setBounded(keys, at, c, HOUR, now);
  if (c.seen.has(key)) return;
  if (c.seen.size >= MOST_KEYS) throw new Refused("Too many browsers from this connection without an account. Sign in, or try again in an hour.", 429);
  c.seen.add(key);
}
