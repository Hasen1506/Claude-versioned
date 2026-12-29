// The inventory policy table and what changes it (port of scp/inventory/policy.py): each product at a place with its
// ABC-XYZ class, its rule, its service target, the safety stock it holds and the service it achieved. The numbers come
// from the functions the plan uses, so the table never shows a safety stock the plan does not hold.
import { Refused } from "../refused.ts";
import { arrivals, reversedMoves } from "./execution.ts";
import { reversalTarget } from "./reversals.ts";
import { memoizeEngine } from "./cache.ts";
import { rollUp } from "./plan/costing.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { leadTimeStdDays, nominalLeadTimeDays } from "./plan/leadtime.ts";
import { nodeKey, type Node } from "./plan/model.ts";
import { REVIEW_ANCHOR } from "./plan/mrp.ts";
import { buildGraph } from "./plan/network.ts";
import { bucketDays, horizonFlows, nodeRole, policySafetyStock, typicalLotQty } from "./plan/rates.ts";
import { sigmaLt, statisticalSs } from "./plan/safety.ts";
import { Buckets, toIso, toDay } from "./plan/time.ts";
import { validateDataset } from "./validate.ts";
import type { Dataset, PolicyView, S } from "../types.ts";

type Row = PolicyView["rows"][number];
type LP = NonNullable<Dataset["location_products"]>[number];
type Closed = NonNullable<Dataset["closed_orders"]>[number];
const EPS = 1e-9;
const LUMPY = 0.5; // variation over the lead time above which a normal spread fits poorly (Silver, Pyke & Thomas §6.10)
const RULES: Record<string, string> = {
  sQ: "Order a set quantity at the reorder point", sS: "At the reorder point, fill up", RsQ: "Checked on set days, a set quantity",
  RsS: "Checked on set days, fill up", mrp: "From the plan", ddmrp: "Buffer (DDMRP)", none: "Not replenished",
};
const CV_FROM: Record<string, string> = { policy: "set on the product", pooled: "from the demand it feeds", default: "company default", none: "no demand" };
const LEVELS: Record<string, number> = { AX: 0.98, AY: 0.97, AZ: 0.95, BX: 0.96, BY: 0.95, BZ: 0.93, CX: 0.93, CY: 0.92, CZ: 0.9 };

/** The service level suggested for an ABC-XYZ class: the company's own table, else the default the settings show. */
export const suggestedService = (ds: Dataset, abc: string, xyz: string): number => ds.forecasting?.service_levels?.[abc + xyz] ?? LEVELS[abc + xyz];

const byTarget = (method: string | null | undefined) => method === "service_level" || method === "fill_rate";

export function runInventoryPolicy(ds: Dataset): PolicyView {
  return memoizeEngine("inventory-policy", ds, "", () => view(ds));
}

function view(raw: Dataset): PolicyView {
  const ds = canonicalPlanInput(raw);
  const s = ds.settings;
  const windowDays = raw.tower?.kpi_window_days ?? 91;
  const { issues } = validateDataset(raw);
  const out: PolicyView = { ok: false, currency: s.currency, window_days: windowDays, issues: [...issues], rows: [], cells: [],
    safety_stock_value: 0, below_suggestion: 0, reorder_off: 0, short_of_target: 0, not_measured: 0 };
  if (issues.some((i) => i.severity === "error")) return out;
  const g = buildGraph(ds);
  const value = rollUp(ds, g).unitValue;
  const flow = horizonFlows(ds, g);
  const daysPerBucket = bucketDays(ds, new Buckets(s).items.length);

  // what customers got from each place, counted as the performance page counts it
  const asOf = toIso(s.planning_start);
  const since = toIso(s.planning_start - windowDays);
  const isStocking = (loc: string) => {
    const t = ds.locationById.get(loc)?.type;
    return !!t && t !== "customer" && t !== "supplier";
  };
  const back = reversedMoves(raw);
  const saleFrom = new Map<string, string>();
  for (const m of raw.movements ?? []) {
    if (m.type === "sale" && m.reference && !reversalTarget(m) && !back.has(m.id) && isStocking(m.location)) {
      saleFrom.set(m.reference, m.location);
    }
  }
  const shipFromOf = (c: Closed): string | null => {
    const sf = (c as Closed & { ship_from?: string | null }).ship_from;
    if (sf) return sf;
    if (c.counterparty && isStocking(c.counterparty)) return c.counterparty;
    return saleFrom.get(c.id) ?? null;
  };
  const sales = (raw.closed_orders ?? []).flatMap((c) => {
    if (c.kind !== "sales" || c.closed_on < since || c.closed_on > asOf || (c.cancelled && c.delivered_qty <= EPS)) return [];
    const from = shipFromOf(c);
    return from ? [{ c, from }] : [];
  });
  const tolerance = raw.execution?.delivery_tolerance ?? 0;
  const came = arrivals(raw), lastOf = (c: Closed): string | null => came.get(c.id)?.at(-1)?.on ?? c.last_delivery ?? null;
  const onTime = (c: Closed) => (c.cancelled || c.delivered_qty >= c.ordered_qty * (1 - tolerance) - EPS) && lastOf(c) !== null && lastOf(c)! <= c.due_date;
  const unitsInTime = (c: Closed) => Math.min(c.ordered_qty, came.get(c.id)?.reduce((t, x) => t + (x.on <= c.due_date ? x.qty : 0), 0) ?? (c.last_delivery && c.last_delivery <= c.due_date ? c.delivered_qty : 0));
  const shipped = new Map<Node, Closed[]>();
  for (const { c, from } of sales) {
    const n = nodeKey(from, c.product);
    if (shipped.has(n)) shipped.get(n)!.push(c);
    else shipped.set(n, [c]);
  }
  const receipts = new Map<Node, Set<string>>();
  for (const m of raw.movements ?? []) {
    if (m.type !== "receipt" || m.date < since || m.date > asOf) continue;
    const n = nodeKey(m.location, m.product);
    if (receipts.has(n)) receipts.get(n)!.add(m.date);
    else receipts.set(n, new Set([m.date]));
  }
  /** The service achieved, measured as the target is set: [what is counted, how many, how many met it]. */
  const achieved = (kind: string, n: Node, orders: Closed[]): [string, number, number] => {
    if (kind === "fill") return ["units", orders.reduce((t, c) => t + c.ordered_qty, 0), orders.reduce((t, c) => t + unitsInTime(c), 0)];
    if (kind !== "cycle") return ["orders", orders.length, orders.filter(onTime).length];
    // a cycle runs from one receipt at the place to the next; with none, the cycles cannot be told apart
    const cuts = [...(receipts.get(n) ?? [])];
    if (!cuts.length) return ["cycles", 0, 0];
    const cycles = new Map<number, boolean>();
    for (const c of orders) {
      const i = cuts.filter((d) => d <= c.due_date).length;
      cycles.set(i, (cycles.get(i) ?? true) && onTime(c));
    }
    return ["cycles", cycles.size, [...cycles.values()].filter(Boolean).length];
  };

  const kept = (raw.location_products ?? []).filter((lp) => nodeRole(ds, nodeKey(lp.location, lp.product)) === "stocking");
  const usage = new Map(kept.map((lp) => {
    const n = nodeKey(lp.location, lp.product);
    return [n, (flow.mean.get(n) ?? 0) * 365 * (value.get(n) ?? 0)];
  }));
  const total = [...usage.values()].reduce((a, b) => a + b, 0);
  const abc = new Map<Node, string>();
  let before = 0;
  for (const [n, v] of [...usage].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    const share = total > EPS ? before / total : 1;
    abc.set(n, share < (raw.forecasting?.abc_a ?? 0.8) ? "A" : share < (raw.forecasting?.abc_b ?? 0.95) ? "B" : "C");
    before += v;
  }

  for (const lp of kept) {
    const n = nodeKey(lp.location, lp.product);
    const plan = ds.planningLp(n);
    const own = plan.safety_stock;
    const opt = g.options.get(n)?.[0];
    const lt = (opt && nominalLeadTimeDays(ds, opt)) || 0;
    const ltStd = opt ? leadTimeStdDays(ds, opt) : 0;
    const mean = flow.mean.get(n) ?? 0;
    const unitValue = value.get(n) ?? 0;
    const cv = mean > EPS ? Math.sqrt((flow.var.get(n) ?? 0) * 7) / (mean * 7) : null;
    const xyz = cv === null ? null : cv < (raw.forecasting?.xyz_x ?? 0.5) ? "X" : cv < (raw.forecasting?.xyz_y ?? 1) ? "Y" : "Z";
    const holds = policySafetyStock(ds, g, n, { meanDaily: mean, leadTime: lt, leadTimeStd: ltStd, unitValue, daysPerBucket });
    const statistical = byTarget(own.method);
    const target = statistical ? own.service_level || s.default_service_level : null;
    const review = own.review_period_days;
    const minMax = plan.lot_sizing.policy === "MIN_MAX";
    const point = lp.reorder_point ?? null;
    const rule = plan.mrp_type === "none" || plan.mrp_type === "ddmrp" ? plan.mrp_type
      : plan.mrp_type === "reorder_point" ? (point !== null && review >= 0.5 ? "R" : "") + (minMax ? "sS" : "sQ") : "mrp";
    const q = mean > EPS ? typicalLotQty(ds, g, n, mean, unitValue, daysPerBucket) : null;
    const notes: string[] = [];
    const byPoint = plan.mrp_type === "reorder_point";
    const suggestedPoint = byPoint && mean > EPS ? mean * (lt + review) + holds.qty : null;
    if (suggestedPoint !== null && point !== null && Math.abs(point - suggestedPoint) > 0.1 * suggestedPoint) {
      notes.push("The reorder point is more than 10% from what the demand, lead time and safety stock suggest.");
    }
    if (own.method === "none" && rule !== "none" && mean > EPS) notes.push("No safety stock: any late delivery or demand above the forecast is a shortage.");
    let exposureCv: number | null = null;
    if (target !== null && mean > EPS) {
      const x = { mean_daily: mean, lead_time_days: lt, lead_time_std_days: ltStd, service_level: target, order_qty: q ?? 0 };
      const over = mean * Math.max(0, lt + review);
      exposureCv = over > EPS ? sigmaLt(own, x) / over : null;
      if (own.distribution === "normal" && exposureCv !== null && exposureCv > LUMPY) {
        const gamma = statisticalSs({ ...own, distribution: "gamma" }, x).qty;
        notes.push(`Its demand over the lead time varies widely (by ${Math.round(exposureCv * 100)}% of the average), which a normal spread fits poorly. ` +
          `With a gamma spread the target needs ${Math.round(gamma).toLocaleString("en-US")} instead of ${Math.round(holds.qty).toLocaleString("en-US")}.`);
      }
    }
    if (flow.cvSource.get(n) === "default" && statistical) notes.push("How much its demand varies is the company default, not measured.");
    const orders = shipped.get(n) ?? [];
    const served = orders.filter(onTime).length;
    const kind = own.method === "fill_rate" ? "fill" : statistical ? "cycle" : "";
    const [countedIn, of, met] = achieved(kind, n, orders);
    if (countedIn === "cycles" && !of && orders.length) {
      notes.push("Nothing was received here in the window, so one replenishment cycle cannot be told from the next and its service is not measured.");
    }
    const every = Math.max(1, Math.round(review));
    const anchor = own.review_from ?? REVIEW_ANCHOR;
    out.rows.push({
      location: lp.location, product: lp.product, abc: abc.get(n)!, xyz, cv, cv_from: CV_FROM[flow.cvSource.get(n) ?? "none"], usage_value: usage.get(n)!,
      rule, rule_label: RULES[rule], lot: plan.lot_sizing.policy ?? "", order_qty: q, order_up_to: minMax ? (lp.max_stock ?? null) : null,
      review_days: review, next_review: rule[0] === "R" ? toIso(s.planning_start + ((((anchor - s.planning_start) % every) + every) % every)) : null,
      method: own.method, distribution: own.distribution, exposure_cv: exposureCv, target, target_kind: kind,
      target_from: !statistical ? "" : own.service_level ? "product" : "company", suggested: xyz ? suggestedService(raw, abc.get(n)!, xyz) : null,
      mean_daily: mean, lead_time_days: lt, lead_time_std_days: ltStd, safety_stock: holds.qty, safety_stock_value: holds.qty * unitValue,
      reorder_point: point, suggested_reorder_point: suggestedPoint, on_hand: lp.on_hand ?? 0, cover_days: mean > EPS ? (lp.on_hand ?? 0) / mean : null,
      orders: orders.length, served, achieved: of > EPS ? met / of : null, achieved_in: countedIn, achieved_of: of, achieved_ok: met, notes,
    });
  }

  const cells = new Map<string, Row[]>(["A", "B", "C"].flatMap((a) => ["X", "Y", "Z"].map((x) => [a + x, []] as [string, Row[]])));
  for (const r of out.rows) {
    const c = r.abc + (r.xyz ?? "–");
    if (cells.has(c)) cells.get(c)!.push(r);
    else cells.set(c, [r]);
  }
  out.cells = [...cells].sort(([a], [b]) => (a < b ? -1 : 1)).map(([cell, rows]) => {
    const orders = rows.reduce((t, r) => t + r.orders, 0);
    const served = rows.reduce((t, r) => t + r.served, 0);
    return { cell, rows: rows.length, safety_stock_value: rows.reduce((t, r) => t + r.safety_stock_value, 0), suggested: cell.endsWith("–") ? null : suggestedService(raw, cell[0], cell[1]),
      targets: [...new Set(rows.flatMap((r) => (r.target === null ? [] : [r.target])))].sort((a, b) => a - b), orders, served,
      achieved: orders ? served / orders : null };
  });
  out.rows.sort((a, b) => a.abc.localeCompare(b.abc) || (a.xyz ?? "~").localeCompare(b.xyz ?? "~") || b.usage_value - a.usage_value
    || a.location.localeCompare(b.location) || a.product.localeCompare(b.product));
  const count = (f: (r: Row) => boolean) => out.rows.filter(f).length;
  out.safety_stock_value = out.rows.reduce((t, r) => t + r.safety_stock_value, 0);
  out.below_suggestion = count((r) => r.target_kind === "cycle" && r.suggested !== null && r.target !== null && r.target < r.suggested - EPS);
  out.reorder_off = count((r) => r.reorder_point !== null && r.suggested_reorder_point !== null
    && Math.abs(r.reorder_point - r.suggested_reorder_point) > 0.1 * r.suggested_reorder_point);
  out.short_of_target = count((r) => r.achieved !== null && r.target !== null && r.achieved < r.target - EPS);
  out.not_measured = count((r) => r.target !== null && r.orders > 0 && r.achieved === null);
  out.ok = true;
  return out;
}

const few = (names: string[]) => names.slice(0, 5).join(", ") + (names.length > 5 ? ` and ${names.length - 5} more` : "");

/** Give the chosen products one policy. Only what is given changes. A suggested reorder point is worked out after the
 *  other changes, because a new target or review period moves it. */
export function applyInventoryPolicy(ds: Dataset, req: Omit<S["PolicyApplyRequest"], "dataset">): { dataset: Dataset; message: string } {
  const chosen = [...new Set(req.keys ?? [])];
  if (!chosen.length) throw new Refused("Choose the products to change.");
  const next = structuredClone(ds);
  const by = new Map((next.location_products ?? []).map((lp) => [`${lp.location}|${lp.product}`, lp]));
  const missing = chosen.find((k) => !by.has(k));
  if (missing) throw new Refused(`${missing.replace("|", " · ")} is not kept in stock. Nothing was changed.`);
  const level = req.service_level ?? null;
  if (typeof level === "number" && !(level >= 0.5 && level < 1)) throw new Refused("A service target is from 50% to below 100%.");
  if (req.method === "fixed" && !(req.qty != null && req.qty >= 0)) throw new Refused("A fixed safety stock needs its quantity.");
  if (req.method === "days_of_supply" && !(req.days != null && req.days > 0)) throw new Refused("Safety stock in days of cover needs the number of days.");
  if (req.review_period_days != null && !(req.review_period_days >= 0)) throw new Refused("The review period can't be below zero.");
  const table = (of: Dataset) => {
    const v = runInventoryPolicy(of);
    if (!v.ok) throw new Refused("The data has problems that stop planning. Put them right first.");
    return new Map(v.rows.map((r) => [`${r.location}|${r.product}`, r]));
  };
  const rows = level === "suggested" || byTarget(req.method) ? table(ds) : new Map<string, Row>();
  const did = new Map<string, number>();
  const count = (what: string) => did.set(what, (did.get(what) ?? 0) + 1);
  const left = new Map<string, string[]>();
  const leave = (why: string, k: string) => left.set(why, [...(left.get(why) ?? []), k.split("|").reverse().join(" at ")]);
  const borrowed: string[] = [];
  const wasPoint = new Set(chosen.filter((k) => by.get(k)!.mrp_type === "reorder_point"));

  for (const k of chosen) {
    const lp = by.get(k)!;
    const ss = { method: "none", ...lp.safety_stock } as NonNullable<LP["safety_stock"]>;
    let blind = false;
    if (byTarget(req.method) && ss.demand_cv == null) {
      // a target needs to know how demand varies: from the demand the place feeds, else the product is left alone
      const r = rows.get(k);
      if (r?.cv != null && r.cv_from === CV_FROM.pooled) {
        ss.demand_cv = Math.round(r.cv * 1000) / 1000;
        borrowed.push(k.split("|").reverse().join(" at "));
      } else {
        blind = true;
        leave("how much their demand varies is not known, and a service target needs it", k);
      }
    }
    if (req.method && !blind) {
      ss.method = req.method;
      if (req.method === "fixed") ss.qty = req.qty;
      if (req.method === "days_of_supply") ss.days = req.days;
      count("safety stock method");
    }
    if (!blind && level !== null) {
      const want = level === "suggested" ? rows.get(k)?.suggested : level;
      if (!byTarget(ss.method)) leave("their safety stock is not set by a service target", k);
      else if (want == null) leave("they have no demand to class them by", k);
      else {
        ss.service_level = want;
        count("service target");
      }
    }
    if (!blind && req.distribution) {
      if (byTarget(ss.method)) {
        ss.distribution = req.distribution;
        count("demand spread");
      } else if (level === null) leave("their safety stock is not set by a service target", k);
    }
    if (req.review_period_days != null) ss.review_period_days = req.review_period_days;
    if (req.review_from) ss.review_from = toIso(toDay(req.review_from));
    if (req.review_period_days != null || req.review_from) count("review period");
    if (req.rule === "mrp" && (lp.mrp_type ?? "deterministic") !== "deterministic") {
      lp.mrp_type = "deterministic";
      count("rule");
    }
    lp.safety_stock = ss;
  }

  const toPoint = chosen.filter((k) => (req.rule === "reorder_point" && !wasPoint.has(k)) || (req.reorder_point === "suggested" && by.get(k)!.mrp_type === "reorder_point"));
  if (toPoint.length) {
    const now = table(next);
    for (const k of toPoint) {
      const r = now.get(k);
      const lp = by.get(k)!;
      if (!r || r.mean_daily <= EPS) {
        leave("they have no demand to set a reorder point from", k);
        continue;
      }
      if (!wasPoint.has(k)) count("rule");
      lp.reorder_point = Math.round((r.mean_daily * (r.lead_time_days + r.review_days) + r.safety_stock) * 100) / 100;
      lp.mrp_type = "reorder_point";
      count("reorder point");
    }
  }
  if (req.reorder_point === "suggested") {
    for (const k of chosen) if (by.get(k)!.mrp_type !== "reorder_point" && !toPoint.includes(k)) leave("they are not planned by reorder point", k);
  }
  const skipped = [...left].map(([why, names]) => `Left as they were because ${why}: ${few(names)}.`).join(" ");
  if (!did.size) throw new Refused(skipped ? `Nothing was changed. ${skipped}` : "Say what to change.");
  const parts = [...did].map(([what, n]) => `${what} on ${n} product${n === 1 ? "" : "s"}`);
  const message = [`Set ${parts.join(", ")}.`, borrowed.length ? `How demand varies was taken from the demand they feed for ${few(borrowed)}.` : "", skipped]
    .filter(Boolean).join(" ");
  return { dataset: next, message };
}
