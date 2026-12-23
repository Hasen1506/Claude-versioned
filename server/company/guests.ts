/**
 * What one address may keep here without an account: anybody can make up browser keys, so the limit is on the address.
 * Counted in memory, for a day at a time; a restart starts the count again.
 */
import { isIPv6 } from "node:net";
import { Refused } from "../refused.ts";

const DAY = 86_400_000, HOUR = 3_600_000;
/** A small file costs a write too, and the free database allows 40,000 a day. */
const LEAST = 32 * 1024;
const MOST_KEYS = 300;

/** `SCP_GUEST_MB`: 100 unless set; 0 keeps nothing for anybody signed out. */
export function guestBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SCP_GUEST_MB?.trim(), n = Number(raw);
  return (raw && Number.isFinite(n) && n >= 0 ? n : 100) * 1024 * 1024;
}

/** One home or office has a whole IPv6 block (/64) to choose addresses from: the block counts as one. */
export function household(ip: string): string {
  if (!isIPv6(ip) || /^::ffff:[\d.]+$/i.test(ip)) return ip.replace(/^::ffff:/i, "");
  const [head, tail] = ip.split("%")[0].split("::"), first = head ? head.split(":") : [], last = tail ? tail.split(":") : [];
  const all = tail === undefined ? first : [...first, ...Array(Math.max(0, 8 - first.length - last.length)).fill("0"), ...last];
  return `${all.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(":")}::/64`;
}

interface Count { since: number; bytes: number }
const kept = new Map<string, Count>();
const keys = new Map<string, { since: number; seen: Set<string> }>();
setInterval(() => {
  const now = Date.now();
  for (const [k, c] of kept) if (now - c.since > DAY) kept.delete(k);
  for (const [k, c] of keys) if (now - c.since > HOUR) keys.delete(k);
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
  const at = household(address), used = usedBy(at);
  kept.set(at, { since: used ? kept.get(at)!.since : Date.now(), bytes: used + Math.max(LEAST, bytes) });
}

/** Looking a browser's key up costs a read of the database, so one address can't try new ones all day. */
export function guestKey(address: string, key: string): void {
  const at = household(address), now = Date.now();
  let c = keys.get(at);
  if (!c || now - c.since > HOUR) keys.set(at, (c = { since: now, seen: new Set() }));
  if (c.seen.has(key)) return;
  if (c.seen.size >= MOST_KEYS) throw new Refused("Too many browsers from this connection without an account. Sign in, or try again in an hour.", 429);
  c.seen.add(key);
}
