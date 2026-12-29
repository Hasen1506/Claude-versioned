/** Small helpers shared by the buying and selling rules: refusing, naming, numbering and saying amounts. */
import { Refused } from "../refused.ts";
import type { Dataset } from "../types.ts";
import { currencyDigits } from "./money.ts";

export const EPS = 1e-6;
export const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
export const sum = <T>(v: T[], f: (x: T) => number) => v.reduce((s, x) => s + f(x), 0);
/** The request will not be carried out: nothing of it is kept. */
export const no = (message: string): never => { throw new Refused(message, 422); };
export const count = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
/** Strict YYYY-MM-DD calendar date check rejecting rolled-over dates like "2026-02-30". */
export function isDay(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s;
}
export const nameOf = (ds: Dataset, id: string) => ds.locations?.find((l) => l.id === id)?.name || ds.products?.find((p) => p.id === id)?.name || id;
export const today = (ds: Dataset) => ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
export const currencyOf = (ds: Dataset) => ds.settings?.currency ?? "INR";
/** An amount as the screens write it: ₹2,299.00, ¥1,234, KD 1.234, and in lakhs for rupees. */
export function money(v: number, currency: string): string {
  const n = currencyDigits(currency);
  const digits = { minimumFractionDigits: n, maximumFractionDigits: n };
  try {
    return v.toLocaleString(currency.toUpperCase() === "INR" ? "en-IN" : "en-US", { style: "currency", currency, currencyDisplay: "narrowSymbol", ...digits }).replace(/\u00a0/g, " ");
  } catch {
    return `${currency} ${v.toLocaleString("en-US", digits)}`;
  }
}
export const says = (ds: Dataset, v: number) => money(v, currencyOf(ds));
export const swap = <T>(items: T[] | undefined, old: T, next: T): T[] => (items ?? []).map((x) => (x === old ? next : x));
/** The next number of a series (QT-00007), as wide as the last one was. */
export function numbered(ids: Iterable<string>, prefix: string): string {
  let last = 0, width = 5;
  for (const id of ids) {
    const n = new RegExp(`^${prefix}-(\\d+)$`).exec(id)?.[1];
    if (n && Number(n) >= last) { last = Number(n); width = n.length; }
  }
  return `${prefix}-${String(last + 1).padStart(width, "0")}`;
}
