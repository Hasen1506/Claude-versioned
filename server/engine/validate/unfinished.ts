// Records somebody is still filling in: named, and left out of the plan.
import { fieldWords } from "../../checkShape.ts";
import { type Rec, list, compQty, words } from "./lookup.ts";

// ---------------- unfinished records ----------------------------------------------------------------------------------
// A company is built one record at a time. A transactional or sourcing record that cannot be planned yet (a lane with
// no transport mode, a demand row with no location) is left out, with the reason, and everything else keeps working.
// Places, products, calendars and settings are what everything points at: a broken one is not left out.

/** collection → [object type, how a person names it]. */
export const LEFT_OUT: Record<string, [string, string]> = {
  location_products: ["location_product", "Planning policy"], resources: ["resource", "Resource"],
  production_sources: ["production_source", "Production source"], purchasing_sources: ["purchasing_source", "Purchasing source"],
  lanes: ["lane", "Lane"], demand: ["demand", "Demand"], receipts: ["receipt", "Scheduled receipt"],
  history: ["history", "Sales history"], events: ["event", "Event"], npi: ["npi", "New-product rule"],
  overrides: ["override", "Forecast override"], forecast_snapshots: ["forecast_snapshot", "Kept forecast"],
  allocations: ["allocation", "Allocation"], substitutions: ["substitution", "Substitution"], variant_options: ["variant_option", "Variant option"], budgets: ["budget", "Budget"],
  confirmations: ["confirmation", "Confirmation"], changeovers: ["changeover", "Changeover"], movements: ["movement", "Goods movement"],
  closed_orders: ["closed_order", "Closed order"], accuracy: ["accuracy", "Accuracy record"], rolled_weeks: ["rolled_week", "Rolled week"],
  stock_targets: ["stock_target", "Stock target"], vendors: ["vendor", "Supplier purchasing data"], purchase_orders: ["purchase_order", "Purchase order"],
  customer_prices: ["customer_price", "Customer price"], batches: ["batch", "Batch"], inventory_docs: ["inventory_doc", "Physical inventory document"],
  customers: ["customer", "Customer sales data"], payment_terms: ["payment_terms", "Payment terms"], sales_orders: ["sales_order", "Sales order"],
  quotations: ["quotation", "Quotation"], deliveries: ["delivery", "Delivery"], invoices: ["invoice", "Invoice"], returns: ["return", "Return"],
  contracts: ["contract", "Contract"], supplier_invoices: ["supplier_invoice", "Supplier invoice"], supplier_returns: ["supplier_return", "Return to supplier"],
  storage_types: ["storage_type", "Storage type"], bins: ["bin", "Storage bin"], putaway_rules: ["putaway_rule", "Put-away rule"],
  warehouse_tasks: ["warehouse_task", "Warehouse task"], waves: ["wave", "Wave"],
};

const OFF_BOOK = ["adjustment", "status"];

/** A planning rule that lacks its number, or can't be: which field says so, why, and the policy without that rule. */
const RULES: [string, string, (r: Rec, ss: Rec, lot: Rec) => boolean, (r: Rec) => Rec][] = [
  ["follow_up", "a product cannot be its own follow-up", (r) => !!r.follow_up && r.follow_up === r.product, (r) => ({ ...r, follow_up: null })],
  ["discontinued_on", "a follow-up product needs the day the product is discontinued", (r) => !!r.follow_up && !r.discontinued_on, (r) => ({ ...r, follow_up: null })],
  ["withdraw_from", "withdrawal from another plant names another place", (r) => !!r.withdraw_from && r.withdraw_from === r.location, (r) => ({ ...r, withdraw_from: null })],
  ["reorder_point", "reorder-point planning needs the reorder point", (r) => r.mrp_type === "reorder_point" && r.reorder_point == null, (r) => ({ ...r, mrp_type: "deterministic" })],
  ["max_stock", "min–max ordering needs the maximum stock", (r, _, lot) => lot.policy === "MIN_MAX" && r.max_stock == null, (r) => noPolicy(r)],
  ["safety_stock.qty", "a fixed safety stock needs its quantity", (_, ss) => ss.method === "fixed" && ss.qty == null, (r) => ({ ...r, safety_stock: { ...r.safety_stock, method: "none" } })],
  ["safety_stock.days", "safety stock in days of cover needs the number of days", (_, ss) => ss.method === "days_of_supply" && !ss.days, (r) => ({ ...r, safety_stock: { ...r.safety_stock, method: "none" } })],
  ["lot_sizing.fixed_qty", "fixed batches need a batch size (fixed qty) above 0", (_, __, lot) => lot.policy === "FIXED" && (lot.fixed_qty == null || lot.fixed_qty <= 0), (r) => ({ ...noPolicy(r), lot_sizing: { ...r.lot_sizing, policy: null, fixed_qty: null } })],
  ["lot_sizing.fixed_qty", "the fixed batch size must be more than 0", (_, __, lot) => lot.fixed_qty != null && lot.fixed_qty <= 0, (r) => ({ ...r, lot_sizing: { ...r.lot_sizing, fixed_qty: null } })],
  ["lot_sizing.periods", "periodic ordering needs the number of periods each order covers", (_, __, lot) => lot.policy === "POQ" && lot.periods == null, (r) => noPolicy(r)],
  ["lot_sizing.max_qty", "the maximum lot must be more than 0", (_, __, lot) => lot.max_qty != null && lot.max_qty <= 0, (r) => ({ ...r, lot_sizing: { ...r.lot_sizing, max_qty: null } })],
  ["lot_sizing.max_qty", "the maximum lot must be at least the minimum lot", (_, __, lot) => lot.max_qty != null && lot.max_qty < (lot.min_qty ?? 0), (r) => ({ ...r, lot_sizing: { ...r.lot_sizing, max_qty: null } })],
  ["lot_sizing.rounding_qty", "the order multiple must be more than 0", (_, __, lot) => lot.rounding_qty != null && lot.rounding_qty <= 0, (r) => ({ ...r, lot_sizing: { ...r.lot_sizing, rounding_qty: null } })],
];
const noPolicy = (r: Rec): Rec => ({ ...r, lot_sizing: { ...r.lot_sizing, policy: null } });

/** A planning policy without the rules somebody is still filling in. Its stock and everything else on it stay. */
export function finishedRules(r: Rec): { policy: Rec; dropped: [field: string, reason: string][] } {
  const dropped: [string, string][] = [];
  let policy = r;
  for (const [field, reason, wrong, without] of RULES) {
    if (!wrong(policy, policy.safety_stock ?? {}, policy.lot_sizing ?? {})) continue;
    dropped.push([field, reason]);
    policy = without(policy);
  }
  return { policy, dropped };
}

function checkBomLines(parent: unknown, lines: Rec[], field: string): [string, string] | null {
  const seen: Rec[] = [];
  for (const c of lines) {
    if (c.product === parent) return [field, "a product cannot be its own component"];
    if (seen.some((x) => x.product === c.product && !((x.valid_to && c.valid_from > x.valid_to) || (c.valid_to && x.valid_from > c.valid_to)))) {
      return [field, `${c.product} appears twice in the BOM for the same days — merge the lines`];
    }
    seen.push(c);
    if (compQty(c) <= 0) return [field, "a part's quantity must be more than 0"];
  }
  return null;
}

/** What a record needs beyond its fields' own shape before it can be planned: [field, reason]. */
export const INCOMPLETE: Record<string, (r: Rec) => [string, string] | null> = {
  purchasing_sources: (r) => (r.price == null ? ["price", "price is not filled in"]
    : r.lead_time_days == null ? ["lead_time_days", "lead time is not filled in"] : null),
  lanes: (r) => {
    if (!list(r.modes).length) return ["modes", "transport modes — add at least one"];
    if (r.origin && r.origin === r.destination) return ["destination", "from and to are the same place"];
    return list(r.modes).filter((m) => m.default).length > 1 ? ["modes", "at most one default mode per lane"] : null;
  },
  production_sources: (r) => {
    const ops = list(r.operations);
    if (new Set(ops.map((o) => o.seq)).size !== ops.length) return ["operations", "two steps have the same operation number"];
    for (const o of ops) {
      if (!o.resource && !o.subcontract) return ["operations", `step ${o.seq} needs a machine, or a supplier who does it outside`];
    }
    const bad = checkBomLines(r.product, list(r.components), "components");
    if (bad) return bad;
    const altIds = new Set<string>();
    for (const a of list(r.bom_alternatives)) {
      if (a.id) {
        if (altIds.has(String(a.id))) return ["bom_alternatives", `alternative BOM '${a.id}' appears twice`];
        altIds.add(String(a.id));
      }
      if (a.to_qty != null && a.to_qty < (a.from_qty ?? 0)) return ["bom_alternatives", "alternative BOM to_qty must be at least from_qty"];
      const altBad = checkBomLines(r.product, list(a.components), "bom_alternatives");
      if (altBad) return altBad;
    }
    return null;
  },
  movements: (r) => (OFF_BOOK.includes(r.type) ? (r.qty === 0 ? ["qty", "a stock change of 0 changes nothing"] : null)
    : r.qty > 0 ? null : ["qty", `a ${words(r.type)} movement needs a positive quantity`]),
};

/** The key the web client's tables use for a record (model/collections.ts keyOf). */
export function clientKey(coll: string, r: Rec, i: number): string {
  if (coll === "location_products" || coll === "npi") return `${r.location}/${r.product}`;
  if (coll === "closed_orders") return `${r.kind}|${r.id}`;
  if (coll === "customer_prices") return `${r.customer}/${r.product}`;
  if (coll === "variant_options") return `${r.product}/${r.group}/${r.code}`;
  if (coll === "substitutions") return `${r.product}/${r.substitute}`;
  if (coll === "batches") return `${r.product}/${r.id}`;
  if (coll === "storage_types" || coll === "bins") return `${r.location}/${r.id}`;
  if (coll === "putaway_rules") return `${r.location}/${r.product || "*"}`;
  if (coll === "vendors") return String(r.supplier || `#${i}`);
  if (coll === "customers") return String(r.customer || `#${i}`);
  if (["history", "confirmations", "changeovers", "overrides", "forecast_snapshots", "accuracy", "rolled_weeks", "stock_targets"].includes(coll)) return `#${i}`;
  return String(r.id || `#${i}`);
}

/** The object id the rules report for this record. */
export function ruleId(coll: string, r: Rec, i: number): string {
  if (coll === "overrides") return `${r.location}/${r.product}@${r.date}`;
  if (coll === "budgets") return `${String(r.month).slice(0, 7)}/${r.product || r.family || "*"}`;
  if (["history", "confirmations", "changeovers"].includes(coll)) return `#${i}`;
  if (coll === "demand") return String(r.id || `#${i}`);
  return clientKey(coll, r, i);
}

export function recordName(coll: string, r: Rec, i: number): string {
  if (r.id) return String(r.id);
  if (coll === "vendors" && r.supplier) return String(r.supplier);
  if (coll === "customers" && r.customer) return String(r.customer);
  if (r.location || r.product) return `${r.location || "?"} / ${r.product || "?"}`;
  return `row ${i + 1}`;
}

export const REF_FIELDS = ["location", "product", "supplier", "origin", "destination", "resource"];
export const refWords = (field: string) => fieldWords(field.replace(/operations\[(\d+)\]/, (_m, n) => `operation ${n}`).split("."));
