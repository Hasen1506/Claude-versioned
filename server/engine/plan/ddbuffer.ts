// DDMRP buffer sizing over the network (port of scp/plan/ddbuffer.py and scp/inventory/ddmrp.py).
//   yellow = ADU·DLT; red = ADU·DLT·LTF·(1 + VF); green = max(ADU·cycle, ADU·DLT·LTF, minimum order)
import { nodeKey, type Data, type InventorySettings, type Node } from "./model.ts";
import type { NetworkGraph } from "./network.ts";
import { nominalLeadTimeDays } from "./leadtime.ts";
import { demandFlows, nodeRole, upstreamMix, type Flow } from "./rates.ts";

export interface Buffer {
  adu: number; dlt: number; ltf: number; lt_band: "short" | "medium" | "long"; vf: number; var_band: "low" | "medium" | "high";
  red_base: number; red_safety: number; red: number; yellow: number; green: number; tor: number; toy: number; tog: number;
}

export function size(adu: number, dlt: number, cv: number, moq: number, s: InventorySettings): Buffer {
  const e = 1e-9;
  const [ltf, lt_band] = dlt <= s.lt_short_days + e ? [s.ltf_short, "short"] as const
    : dlt <= s.lt_long_days + e ? [s.ltf_medium, "medium"] as const : [s.ltf_long, "long"] as const;
  const [vf, var_band] = cv <= s.cv_low + e ? [s.vf_low, "low"] as const
    : cv <= s.cv_high + e ? [s.vf_medium, "medium"] as const : [s.vf_high, "high"] as const;
  const red_base = adu * dlt * ltf;
  const red_safety = red_base * vf;
  const red = red_base + red_safety;
  const yellow = adu * dlt;
  const green = Math.max(adu * s.order_cycle_days, red_base, moq);
  return { adu, dlt, ltf, lt_band, vf, var_band, red_base, red_safety, red, yellow, green, tor: red, toy: red + yellow, tog: red + yellow + green };
}

export const positioned = (ds: Data): Set<Node> => new Set(ds.location_products
  .filter((lp) => lp.ddmrp_buffer || lp.mrp_type === "ddmrp").map((lp) => nodeKey(lp.location, lp.product)));

/** The buffer every stocking node of `only` would carry. */
export function sizeAll(ds: Data, g: NetworkGraph, horizon: Flow, only: Set<Node>): Map<Node, Buffer> {
  const inv = ds.inventory;
  const start = ds.settings.planning_start;
  const role = new Map(g.order.map((n) => [n, nodeRole(ds, n)]));
  const adu = demandFlows(ds, g, start, start + inv.adu_window_days);
  const pos = positioned(ds);
  const dlt = new Map<Node, number>();
  for (let i = g.order.length - 1; i >= 0; i--) {
    const n = g.order[i];
    if (role.get(n) === "customer") continue;
    const opt = g.options.get(n)?.[0];
    let back = 0;
    for (const [u] of upstreamMix(ds, g, n)) {
      if (role.has(u) && role.get(u) !== "customer" && !pos.has(u)) back = Math.max(back, dlt.get(u) ?? 0);
    }
    dlt.set(n, (opt ? nominalLeadTimeDays(ds, opt) || 0 : 0) + back);
  }
  const out = new Map<Node, Buffer>();
  for (const n of g.order) {
    if (role.get(n) !== "stocking" || !only.has(n)) continue;
    const ls = ds.locationProductByKey.get(n)?.lot_sizing;
    const mean = horizon.mean.get(n)!;
    const cv = mean > 0 ? Math.sqrt(horizon.var.get(n)!) / (mean * Math.sqrt(7)) : 0;
    out.set(n, size(adu.mean.get(n)!, dlt.get(n)!, cv, ls ? (ls.policy === "FIXED" && ls.fixed_qty ? ls.fixed_qty : ls.min_qty) : 0, inv));
  }
  return out;
}
