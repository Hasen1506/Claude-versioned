// Finds master data that is missing or contradicts itself. A repair is offered only where there is one right answer
// (stock can't be below zero, a product can't be a part of itself). A missing price, cost, lead time or quantity is for
// the planner to enter: a figure guessed here would flow into orders and money as if someone had checked it.
import type { Dataset } from "../api/types";
import { auditHistoryQuality } from "./dataClean";

export type HygieneCategory = "stock" | "valuation" | "lead_times" | "bom_routing" | "lot_sizing" | "orphans" | "network_gaps" | "history";
export type HygieneSeverity = "critical" | "warning";

export interface HygieneFinding {
  id: string;
  category: HygieneCategory;
  severity: HygieneSeverity;
  title: string;
  why: string;
  /** What a repair does, in words; absent when the planner has to enter something. */
  repair?: string;
  apply?: (ds: Dataset) => void;
  /** Where to enter it. */
  route: string[];
}

export const CATEGORY_LABELS: Record<HygieneCategory, string> = {
  stock: "Stock", valuation: "Prices and costs", lead_times: "Lead times", bom_routing: "Parts lists", lot_sizing: "Order sizes",
  orphans: "Missing records", network_gaps: "No way to supply", history: "Sales history",
};

export function auditMasterData(ds: Dataset): HygieneFinding[] {
  const out: HygieneFinding[] = [];
  const prods = new Map((ds.products ?? []).map((p) => [p.id, p])), locs = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const pn = (id: string) => prods.get(id)?.name || id, ln = (id: string) => locs.get(id)?.name || id;

  for (const lp of ds.location_products ?? []) {
    const { location, product } = lp, key = `${location}|${product}`;
    if (lp.on_hand != null && !(lp.on_hand >= 0)) out.push({
      id: `stock::${key}`, category: "stock", severity: "critical", title: `${pn(product)} at ${ln(location)} has ${lp.on_hand} in stock`,
      why: "More was booked out than was there. Planned as 0 until it is counted.", repair: "Set to 0", route: ["data", "location_products", key],
      apply: (d) => { for (const x of d.location_products ?? []) if (x.location === location && x.product === product) x.on_hand = 0; },
    });
    const ls = lp.lot_sizing;
    if (ls && ((ls.min_qty ?? 0) < 0 || (ls.rounding_qty != null && ls.rounding_qty <= 0) || ((ls.max_qty ?? 0) > 0 && (ls.min_qty ?? 0) > ls.max_qty!))) out.push({
      id: `lot::${key}`, category: "lot_sizing", severity: "warning", title: `${pn(product)} at ${ln(location)}: order sizes contradict each other`,
      why: `Smallest ${ls.min_qty ?? "none"}, largest ${ls.max_qty ?? "none"}, in steps of ${ls.rounding_qty ?? "any"}.`, route: ["data", "location_products", key],
    });
  }

  for (const p of ds.products ?? []) {
    if (p.type === "FG" && !((p.price ?? 0) > 0)) out.push({
      id: `price::${p.id}`, category: "valuation", severity: "warning", title: `${pn(p.id)} has no selling price`, why: "Its revenue and margin count as nothing, and late orders for it look free.", route: ["data", "products", p.id],
    });
    const bought = (ds.purchasing_sources ?? []).some((s) => s.product === p.id && (s.price ?? 0) > 0);
    const made = (ds.production_sources ?? []).some((s) => s.product === p.id);
    if (!((p.standard_cost ?? 0) > 0) && !bought && !made) out.push({
      id: `cost::${p.id}`, category: "valuation", severity: "warning", title: `${pn(p.id)} has no cost or purchase price`, why: "Its stock and its orders are valued at nothing.", route: ["data", "products", p.id],
    });
  }

  for (const s of ds.purchasing_sources ?? []) if (!(s.lead_time_days > 0) || s.lead_time_days > 365) out.push({
    id: `lt::${s.id}`, category: "lead_times", severity: s.lead_time_days > 0 ? "warning" : "critical", title: `${ln(s.supplier)} takes ${s.lead_time_days ?? "?"} days to deliver ${pn(s.product)}`,
    why: s.lead_time_days > 365 ? "More than a year is usually a typing slip." : "Orders would be planned to arrive the day they are placed.", route: ["data", "purchasing_sources", s.id],
  });
  for (const l of ds.lanes ?? []) {
    const m = l.modes?.find((x) => x.default) ?? l.modes?.[0];
    if (m && (!(m.transit_days >= 0) || m.transit_days > 120)) out.push({
      id: `lane::${l.id}`, category: "lead_times", severity: "critical", title: `${ln(l.origin)} to ${ln(l.destination)} takes ${m.transit_days} days`, why: "That can't be right for a route.", route: ["data", "lanes", l.id],
    });
  }

  for (const s of ds.production_sources ?? []) for (const c of s.components ?? []) {
    if (c.product === s.product) out.push({
      id: `self::${s.id}`, category: "bom_routing", severity: "critical", title: `${pn(s.product)} is listed as a part of itself`, why: "Nothing that needs it can be planned.", repair: "Take it off its own parts list", route: ["data", "production_sources", s.id],
      apply: (d) => { for (const x of d.production_sources ?? []) if (x.id === s.id) x.components = (x.components ?? []).filter((y) => y.product !== x.product); },
    });
    else if (!(c.qty > 0)) out.push({
      id: `bom::${s.id}:${c.product}`, category: "bom_routing", severity: "critical", title: `${pn(s.product)} needs ${c.qty ?? "no quantity"} of ${pn(c.product)}`, why: "The plan won't order this part.", route: ["data", "production_sources", s.id],
    });
  }

  const noLoc = new Set<string>(), noProd = new Set<string>();
  for (const r of [...(ds.demand ?? []), ...(ds.history ?? []), ...(ds.location_products ?? [])]) {
    if (r.location && !locs.has(r.location)) noLoc.add(r.location);
    if (r.product && !prods.has(r.product)) noProd.add(r.product);
  }
  for (const id of noLoc) out.push({
    id: `place::${id}`, category: "orphans", severity: "critical", title: `${id} is used but is not in the list of places`, why: "Stock, sales or demand name it.", repair: "Add it as a warehouse", route: ["data", "locations"],
    apply: (d) => { (d.locations ??= []).push({ id, name: id, type: "dc", region: "" } as NonNullable<Dataset["locations"]>[number]); },
  });
  for (const id of noProd) out.push({
    id: `product::${id}`, category: "orphans", severity: "critical", title: `${id} is used but is not in the list of products`, why: "Stock, sales or demand name it.", repair: "Add it, without a price", route: ["data", "products"],
    apply: (d) => { (d.products ??= []).push({ id, name: id, type: "FG", base_uom: "EA" } as NonNullable<Dataset["products"]>[number]); },
  });

  for (const key of new Set((ds.demand ?? []).map((d) => `${d.location}|${d.product}`))) {
    const [loc, prod] = key.split("|");
    if (!locs.has(loc) || !prods.has(prod)) continue;
    const fed = (ds.production_sources ?? []).some((s) => s.location === loc && s.product === prod) || (ds.purchasing_sources ?? []).some((s) => s.location === loc && s.product === prod && !s.blocked)
      || (ds.lanes ?? []).some((l) => l.destination === loc && (!l.products?.length || l.products.includes(prod)));
    if (!fed) out.push({ id: `gap::${key}`, category: "network_gaps", severity: "critical", title: `${pn(prod)} has no way to reach ${ln(loc)}`, why: "It is wanted there, but not made, bought or shipped there.", route: ["setup", "product", prod, loc] });
  }

  const h = auditHistoryQuality(ds), odd = [[h.duplicateCount, "duplicate rows"], [h.negativeCount, "negative rows"], [h.missingCount, "gaps"], [h.outlierCount, "unusual peaks"]].filter(([n]) => n);
  if (odd.length) out.push({ id: "history", category: "history", severity: "warning", title: `Past sales have ${odd.map(([n, w]) => `${n} ${w}`).join(", ")}`, why: "The forecast already allows for peaks and gaps. Look before you change any of them.", route: ["demand", "history"] });

  return out.sort((a, b) => Number(b.severity === "critical") - Number(a.severity === "critical"));
}

/** The company with the chosen repairs made; without a choice, every repair there is. Nothing else is touched. */
export function applyMasterRepairs(ds: Dataset, ids?: string[]): { dataset: Dataset; applied: string[] } {
  const dataset = JSON.parse(JSON.stringify(ds)) as Dataset, applied: string[] = [];
  for (const f of auditMasterData(ds)) {
    if (!f.apply || (ids && !ids.includes(f.id))) continue;
    f.apply(dataset);
    applied.push(`${f.title}: ${f.repair!.toLowerCase()}`);
  }
  return { dataset, applied };
}
