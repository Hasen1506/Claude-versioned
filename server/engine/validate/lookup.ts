// Small helpers, and a company's records looked up by id.
import { isDate, isRecord } from "../../checkShape.ts";
import type { ValidationResult } from "../../types.ts";

export { isDate };
export type Rec = Record<string, any>;
export type SetAside = ValidationResult["set_aside"][number];

export const STOCKING = ["plant", "dc", "warehouse", "store"];
export const EPS = 1e-6;

// ---------------- small helpers -------------------------------------------------------------------------------------
export const DAY = 86_400_000;
export const at = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
export const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
export const plus = (d: string, days: number) => iso(at(d) + Math.round(days) * DAY);
export const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(isRecord) : []);
export const tupleKey = (...parts: unknown[]) => JSON.stringify(parts.map((p) => (p === undefined ? null : p)));
export const key = (a: unknown, b: unknown) => tupleKey(a, b);
export const unkey = (k: string): string[] => JSON.parse(k).map((p: unknown) => String(p ?? ""));
export const num = (v: number) => String(Math.round(v * 1e6) / 1e6);
export const counts = <T>(xs: T[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<T, number>());
export const first = <T extends Rec>(xs: T[], k: (x: T) => string) => {
  const m = new Map<string, T>();
  for (const x of xs) if (!m.has(k(x))) m.set(k(x), x);
  return m;
};
export const push = <T>(m: Map<string, T[]>, k: string, v: T) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);
export const compQty = (c: Rec) => c.qty ?? c.qty_per;
export const words = (s: unknown) => String(s).replace(/_/g, " ");

/** The dataset's lists and settings with the defaults planning uses, and its lookups. */
export function index(ds: Rec) {
  const l = (k: string) => list(ds[k]);
  const settings: Rec = {
    company_name: "My Company", currency: "INR", planning_start: iso(Date.now()), horizon_days: 84, bucket: "week",
    fx_rates: {}, default_lot_policy: "POQ", default_lot_periods: 1, ...(isRecord(ds.settings) ? ds.settings : {}),
  };
  const locations = first(l("locations"), (x) => String(x.id));
  const products = first(l("products"), (x) => String(x.id));
  const lps = first(l("location_products"), (x) => key(x.location, x.product));
  const vendors = first(l("vendors"), (x) => String(x.supplier));
  const mrpGroups = first(l("mrp_groups"), (x) => String(x.id));
  const resources = first(l("resources"), (x) => String(x.id));
  const sources = first(l("production_sources"), (x) => String(x.id));
  const buys = first(l("purchasing_sources"), (x) => String(x.id));
  const lanes = first(l("lanes"), (x) => String(x.id));
  const lanesInto = new Map<string, Rec[]>();
  for (const ln of l("lanes")) push(lanesInto, String(ln.destination), ln);
  const makesAt = new Map<string, Rec[]>();
  for (const ps of l("production_sources")) push(makesAt, key(ps.location, ps.product), ps);
  const buysAt = new Map<string, Rec[]>();
  for (const pu of l("purchasing_sources")) push(buysAt, key(pu.location, pu.product), pu);
  const type = (id: unknown): string | undefined => locations.get(String(id))?.type;
  const blocked = (pu: Rec) => !!(pu.blocked || vendors.get(String(pu.supplier))?.blocked);

  const lpMemo = new Map<string, Rec>();
  /** The planning policy of a node: its record or the defaults, with its MRP group's values. */
  const planningLp = (loc: string, prod: string): Rec => {
    const own = lps.get(key(loc, prod)) ?? {};
    const group = own.mrp_group ? mrpGroups.get(own.mrp_group) : undefined;
    const lp: Rec = { ...own };
    for (const f of ["strategy", "consumption_backward_days", "consumption_forward_days", "demand_time_fence_days"]) {
      if (group?.[f] != null) lp[f] = group[f];
    }
    lp.strategy ??= "MTS_CONSUME";
    lp.consumption_backward_days ??= 7;
    lp.consumption_forward_days ??= 7;
    return lp;
  };
  /** The policy that decides how demand at a node is planned: a customer channel without a record follows the
   *  nearest place upstream that has one. */
  const demandLp = (loc: string, prod: string): Rec => {
    const k = key(loc, prod);
    let hit = lpMemo.get(k);
    if (hit) return hit;
    hit = planningLp(loc, prod);
    if (!lps.has(k) && type(loc) === "customer") {
      const seen = new Set([loc]);
      let level = [loc], up: string | null = null;
      while (level.length && up === null) {
        const next: string[] = [];
        for (const dest of level) {
          for (const ln of lanesInto.get(dest) ?? []) {
            if (seen.has(ln.origin) || (ln.products?.length && !ln.products.includes(prod))) continue;
            if (lps.has(key(ln.origin, prod))) { up = ln.origin; break; }
            seen.add(ln.origin);
            next.push(ln.origin);
          }
          if (up !== null) break;
        }
        level = next;
      }
      if (up !== null) hit = planningLp(up, prod);
    }
    lpMemo.set(k, hit);
    return hit;
  };
  /** Variant → the planning material it is forecast through. */
  const base = new Map<string, string>();
  for (const p of products.values()) {
    const b = p.planning_material ? products.get(p.planning_material) : undefined;
    if (b && b.id !== p.id && b.planning_material == null) base.set(String(p.id), String(b.id));
  }
  return {
    ds, l, settings, locations, products, lps, vendors, mrpGroups, resources, sources, buys, lanes, lanesInto, makesAt, buysAt,
    type, blocked, demandLp, base,
  };
}
export type Index = ReturnType<typeof index>;
