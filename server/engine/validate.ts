// The data check: what in a dataset would make the plan wrong (issues), which unfinished records are left out until
// they are fixed (set_aside), and what is still missing before the company can be planned (setup).
// Every rule has a stable code and a severity; errors stop planning, warnings are planned around.
import { readDays } from "./money.ts";
import { DatasetRejected, fieldWords, isRecord, shapeErrors, type ShapeError } from "../checkShape.ts";
import type { Dataset, Issue, RuleInfo, SetupItem, ValidationResult } from "../types.ts";

type Rec = Record<string, any>;
type SetAside = ValidationResult["set_aside"][number];
type Severity = Issue["severity"];

const RULE_TABLE: Record<string, [Severity, string]> = {
  INVALID_VALUE: ["error", "A value that can't be read in the company, a place, a product or a calendar"],
  DUP_ID: ["error", "Duplicate id within an object type"],
  DUP_LOCATION_PRODUCT: ["error", "Location-product maintained twice"],
  REF_UNKNOWN: ["error", "Reference to an object that does not exist"],
  REF_WRONG_TYPE: ["error", "Reference to a location of the wrong type"],
  FX_MISSING: ["error", "Foreign currency without an exchange rate"],
  CALENDAR_NO_WORKDAY_IN_HORIZON: ["error", "Calendar has no working day in the horizon"],
  BOM_CYCLE: ["error", "Circular sourcing (BOM or transfer loop)"],
  NO_SOURCE: ["warning", "A node with requirements has no way to be replenished: the plan runs and shows what stays uncovered"],
  LANE_WEIGHT_MISSING: ["error", "Lane costed per kg/m³ but product weight/volume missing"],
  RESOURCE_WRONG_LOCATION: ["error", "Operation uses a resource at another location"],
  SS_NO_VARIABILITY: ["error", "Statistical safety stock without demand variability"],
  PO_LINE_MISMATCH: ["error", "Purchase order line that does not match its order"],
  SO_LINE_MISMATCH: ["error", "Sales order line for another customer than its order"],
  SA_NO_PRODUCT: ["error", "Scheduling agreement without a product"],
  SET_ASIDE: ["warning", "An unfinished record is left out of planning until it is fixed"],
  SOURCE_NOT_VALID_IN_HORIZON: ["warning", "Source validity does not cover the horizon"],
  PRODUCTION_NO_OPERATIONS: ["warning", "Production source without operations: no capacity load"],
  PRODUCTION_NO_LEAD_TIME: ["warning", "Production source with neither routing nor fixed lead time"],
  PURCHASE_ZERO_LEAD_TIME: ["warning", "Purchasing source with zero lead time"],
  SS_AND_SAFETY_TIME: ["warning", "Safety stock and safety time both set: double buffering"],
  HELD_FOR_UNKNOWN_ORDER: ["warning", "Stock or a firm order held for a sales order that is not open for that product"],
  DDMRP_NOT_A_BUFFER: ["warning", "MRP type ddmrp where no buffer can be held: planned by requirements"],
  DDMRP_SAFETY_STOCK: ["warning", "MRP type ddmrp with a safety stock: the red zone is the buffer"],
  QUOTA_SUM: ["warning", "Quotas for a node do not add up to 1"],
  DEMAND_OUTSIDE_HORIZON: ["warning", "Demand outside the planning horizon is ignored"],
  DEMAND_PAST_DUE: ["warning", "Demand before planning start is treated as backlog"],
  MTO_WITH_FORECAST: ["warning", "Forecast on an MTO product is ignored"],
  CONSUMPTION_GAP: ["warning", "Sales orders on some days can reach no forecast to consume"],
  FORECAST_TWICE: ["warning", "Forecast at a place and at a customer it supplies: both are planned"],
  STOCK_AT_CUSTOMER: ["warning", "Stock maintained at a customer location is not planned"],
  RESOURCE_UNUSED: ["warning", "Resource not used by any operation"],
  LOCATION_PRODUCT_DEFAULTED: ["warning", "Planning node without a location-product: defaults used"],
  SHELF_LIFE_VS_LEAD_TIME: ["warning", "Replenishment lead time exceeds shelf life"],
  HISTORY_AFTER_START: ["warning", "Sales history on or after planning start is not used"],
  NPI_LIKE_WITHOUT_HISTORY: ["warning", "NPI like product has no sales history at that location"],
  NPI_DUPLICATE: ["warning", "More than one NPI rule for the same location-product"],
  OVERRIDE_OUTSIDE_HORIZON: ["warning", "Consensus override outside the forecast horizon is ignored"],
  OVERRIDE_WITHOUT_FORECAST: ["warning", "Consensus override for a series with no history or NPI rule"],
  FAMILY_OVERRIDE_NO_FAMILY: ["warning", "Family override for a family no product belongs to"],
  CONFIRMATION_ORPHAN: ["warning", "Persisted confirmation for an order that no longer exists"],
  STOCK_NOT_SYNCED: ["warning", "On-hand differs from the goods-movement journal"],
  NEGATIVE_STOCK: ["warning", "The movement journal takes stock below zero"],
  STOCK_EXPIRED: ["warning", "Stock in batches past their expiry date"],
  BATCH_UNKNOWN: ["warning", "Goods movement in a batch with no batch record"],
  WH_MISFIT: ["warning", "Warehouse records that do not fit together (bins, storage types, rules, tasks)"],
  TM_MISFIT: ["warning", "Transport records that do not fit together (carriers, rates, freight orders)"],
  OUTSIDE_MISFIT: ["warning", "Third-party orders, job-work challans or shipping notices that do not fit the data"],
  INTERCOMPANY_MISFIT: ["warning", "Companies of the group, transfer prices or inter-company invoices that do not fit"],
  TRANSFER_PRICE_MISSING: ["warning", "Transfer between two companies of the group with no transfer price"],
  JOBWORK_DUE: ["warning", "Parts at a job worker past the GST limit"],
  REVERSAL_UNKNOWN: ["warning", "Reversal of a movement that is not in the journal"],
  SERIALS_COUNT: ["warning", "Serial numbers that do not match the quantity"],
  COLD_CHAIN_LANE: ["warning", "Chilled product on a route without refrigeration"],
  PRICE_CURRENCY: ["warning", "Customer prices marked in another currency"],
  TERMS_READ: ["warning", "Payment terms that are not on the list: the number of days in them is used"],
  MOVEMENT_REF_UNKNOWN: ["warning", "Goods movement references no open or closed order"],
  PHANTOM_NOT_MADE: ["warning", "Phantom assembly that is not made at that plant"],
  FIXED_SOURCE_TWICE: ["warning", "More than one fixed source for a product at a place"],
  OPEN_PO_BLOCKED_SUPPLIER: ["warning", "Open purchase order with a blocked supplier"],
  PLANNING_MATERIAL_CHAIN: ["warning", "A planning material that is itself a variant: nothing is planned through it"],
  VARIANT_FORECAST: ["warning", "Forecast on a variant forecast through its planning material: both are planned"],
};

export const RULES: RuleInfo[] = Object.entries(RULE_TABLE).map(([code, [severity, description]]) => ({ code, severity, description }));

const STOCKING = ["plant", "dc", "warehouse", "store"];
const EPS = 1e-6;
const OPTIONAL_REFS = new Set(["default_calendar", "calendar", "entity", "payment_terms", "mrp_group", "follow_up", "planning_material",
  "counterparty", "ship_from", "labor_resource"]);

// ---------------- small helpers -------------------------------------------------------------------------------------
const DAY = 86_400_000;
const at = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const plus = (d: string, days: number) => iso(at(d) + Math.round(days) * DAY);
const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const key = (a: unknown, b: unknown) => `${a}\u0000${b}`;
const num = (v: number) => String(Math.round(v * 1e6) / 1e6);
const counts = <T>(xs: T[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<T, number>());
const first = <T extends Rec>(xs: T[], k: (x: T) => string) => {
  const m = new Map<string, T>();
  for (const x of xs) if (!m.has(k(x))) m.set(k(x), x);
  return m;
};
const push = <T>(m: Map<string, T[]>, k: string, v: T) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);
const compQty = (c: Rec) => c.qty ?? c.qty_per;
const words = (s: unknown) => String(s).replace(/_/g, " ");

/** The dataset's lists and settings with the defaults planning uses, and its lookups. */
function index(ds: Rec) {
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
type Index = ReturnType<typeof index>;

// ---------------- the supply network --------------------------------------------------------------------------------
type Node = { loc: string; prod: string };
type Option = { kind: "make" | "buy" | "transfer"; source: Rec; ups: string[]; priority: number; quota?: number | null };

/** The parts a production source draws, phantoms passed through (every alternative's lines). */
function needs(ix: Index, ps: Rec, seen: string[] = []): { product: string; location?: string }[] {
  const lines = [...list(ps.components), ...list(ps.bom_alternatives).flatMap((a) => list(a.components))];
  return lines.flatMap((c) => {
    const lp = ix.lps.get(key(ps.location, c.product));
    const phantom = lp?.phantom && !seen.includes(c.product)
      ? [...(ix.makesAt.get(key(ps.location, c.product)) ?? [])].sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1))[0]
      : undefined;
    return phantom ? needs(ix, phantom, [...seen, c.product]) : [{ product: String(c.product), location: lp?.withdraw_from || undefined }];
  });
}

const KIND_RANK = { make: 0, transfer: 1, buy: 2 };
const carries = (ln: Rec, prod: string) => !ln.products?.length || ln.products.includes(prod);

function supplyOptions(ix: Index, loc: string, prod: string): Option[] {
  const proc = ix.lps.get(key(loc, prod))?.procurement ?? "any";
  const out: Option[] = [];
  const option = (kind: Option["kind"], source: Rec, ups: string[], quota: number | null | undefined) =>
    out.push({ kind, source, ups, priority: source.priority ?? 1, quota });
  if (proc !== "external") {
    for (const ps of ix.makesAt.get(key(loc, prod)) ?? []) {
      option("make", ps, needs(ix, ps).map((n) => key(n.location || loc, n.product)), ps.quota);
    }
  }
  if (proc !== "make") {
    for (const pu of ix.buysAt.get(key(loc, prod)) ?? []) {
      // a share of 1 is the form's "all of it", not a quota
      if (!ix.blocked(pu)) option("buy", pu, [], pu.quota ?? (pu.share < 1 ? pu.share : null));
    }
    for (const ln of ix.lanesInto.get(loc) ?? []) {
      const from = ix.type(ln.origin);
      if (carries(ln, prod) && from !== "supplier" && from !== "customer") option("transfer", ln, [key(ln.origin, prod)], ln.quota);
    }
  }
  return out.sort((a, b) => a.priority - b.priority || KIND_RANK[a.kind] - KIND_RANK[b.kind] || String(a.source.id).localeCompare(String(b.source.id)));
}

function buildGraph(ix: Index) {
  const nodes = new Map<string, Node>();
  const queue: string[] = [];
  const add = (loc: string, prod: string) => {
    const k = key(loc, prod);
    if (!nodes.has(k)) { nodes.set(k, { loc, prod }); queue.push(k); }
    return k;
  };
  const seed = (r: Rec, supplierOk = false) => {
    const t = ix.type(r.location);
    if (t && ix.products.has(String(r.product)) && (t !== "supplier" || supplierOk)) add(r.location, r.product);
  };
  ix.l("demand").forEach((d) => seed(d));
  ix.l("location_products").forEach((lp) => seed(lp));
  ix.l("receipts").forEach((r) => seed(r, true));

  const options = new Map<string, Option[]>();
  const consumers = new Set<string>();
  const needsFirst = new Map<string, Set<string>>();   // node → the nodes that must be planned after it
  const edge = (from: string, to: string) => (needsFirst.get(from) ?? needsFirst.set(from, new Set()).get(from)!).add(to);
  for (let i = 0; i < queue.length; i++) {
    const k = queue[i];
    const { loc, prod } = nodes.get(k)!;
    const opts = supplyOptions(ix, loc, prod);
    options.set(k, opts);
    const lp = ix.lps.get(k);
    if (lp?.follow_up && lp.discontinued_on && ix.products.has(lp.follow_up)) edge(add(loc, lp.follow_up), k);
    for (const o of opts) {
      if (o.kind === "buy") continue;
      if (o.kind === "make") {
        for (const co of list(o.source.co_products)) if (ix.products.has(co.product)) edge(add(loc, co.product), k);
      }
      for (const up of o.ups) {
        const [l, p] = up.split("\u0000");
        add(l, p);
        consumers.add(up);
        edge(k, up);
      }
    }
  }
  return { nodes, options, consumers, cycles: cycles(nodes, needsFirst) };
}

/** Loops in the network: strongly connected groups of more than one node, or a node that needs itself (Tarjan). */
function cycles(nodes: Map<string, Node>, next: Map<string, Set<string>>): Node[][] {
  const seen = new Map<string, number>(), low = new Map<string, number>(), on = new Set<string>(), stack: string[] = [];
  const out: Node[][] = [];
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  for (const start of [...nodes.keys()].sort(order)) {
    if (seen.has(start)) continue;
    const work: { v: string; ups: string[]; i: number }[] = [];
    const visit = (v: string) => {
      seen.set(v, seen.size);
      low.set(v, seen.get(v)!);
      stack.push(v);
      on.add(v);
      work.push({ v, ups: [...(next.get(v) ?? [])].sort(order), i: 0 });
    };
    visit(start);
    while (work.length) {
      const top = work[work.length - 1];
      if (top.i < top.ups.length) {
        const w = top.ups[top.i++];
        if (!seen.has(w)) visit(w);
        else if (on.has(w)) low.set(top.v, Math.min(low.get(top.v)!, seen.get(w)!));
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low.set(parent.v, Math.min(low.get(parent.v)!, low.get(top.v)!));
      if (low.get(top.v) === seen.get(top.v)) {
        const group = stack.splice(stack.indexOf(top.v));
        group.forEach((w) => on.delete(w));
        if (group.length > 1 || next.get(top.v)?.has(top.v)) out.push(group.sort(order).map((k) => nodes.get(k)!));
      }
    }
  }
  return out;
}

// ---------------- calendars and lead times (for the shelf-life check) -------------------------------------------------
function workdaysPerWeek(ix: Index, loc: string): number {
  const id = ix.locations.get(loc)?.calendar || ix.settings.default_calendar;
  const cal = ix.l("calendars").find((c) => c.id === id);
  return Math.max(1, cal?.workdays?.length ?? 7);
}

function leadTimeDays(ix: Index, loc: string, prod: string, o: Option): number {
  const gr = ix.lps.get(key(loc, prod))?.gr_processing_days ?? 0;
  const mode = (ln: Rec | undefined) => list(ln?.modes).find((m) => m.default) ?? list(ln?.modes)[0];
  const perWeek = (l: string, days: number) => (days * 7) / workdaysPerWeek(ix, l);
  if (o.kind === "buy") {
    const lane = ix.l("lanes").find((ln) => ln.origin === o.source.supplier && ln.destination === loc && carries(ln, prod));
    return perWeek(loc, ix.ds.purchasing?.processing_workdays ?? 0) + (o.source.lead_time_days ?? 0) + (mode(lane)?.transit_days ?? 0) + gr;
  }
  if (o.kind === "transfer") {
    const from = ix.locations.get(o.source.origin);
    const handling = (from?.loading_workdays ?? 0) + Math.max(from?.pick_pack_workdays ?? 0, o.source.transport_planning_workdays ?? 0);
    return perWeek(o.source.origin, handling) + (mode(o.source)?.transit_days ?? 0) + gr;
  }
  let days = o.source.fixed_lead_time_workdays ?? o.source.lead_time_days;
  if (days == null) {
    days = list(o.source.operations).reduce((sum, op) => {
      const r = ix.resources.get(String(op.resource));
      const perDay = (r?.hours_per_shift ?? 8) * (r?.shifts_per_day ?? 1);
      return sum + Math.ceil(((op.setup_hours ?? 0) + (op.run_hours_per_unit ?? 0)) / perDay - 1e-9) + (op.queue_workdays ?? 0);
    }, 0);
  }
  return perWeek(loc, days) + gr;
}

// ---------------- the rules -------------------------------------------------------------------------------------------
type Found = Issue & { missing?: string; refKind?: string };

function runRules(ds: Rec): { issues: Found[]; ix: Index; graph: ReturnType<typeof buildGraph> } {
  const ix = index(ds);
  const graph = buildGraph(ix);
  const issues: Found[] = [];
  const s = ix.settings;
  const start: string = s.planning_start;
  const end = plus(start, s.horizon_days);
  const add = (code: string, object_type: string, object_id: unknown, message: string, hint = "", field: string | null = null, extra: Partial<Found> = {}) =>
    issues.push({ code, severity: RULE_TABLE[code][0], object_type, object_id: String(object_id), message, hint, field, ...extra });

  const families = new Set(ix.l("products").map((p) => p.family).filter(Boolean));
  const has: Record<string, (v: string) => boolean> = {
    location: (v) => ix.locations.has(v), product: (v) => ix.products.has(v), resource: (v) => ix.resources.has(v),
    calendar: (v) => ix.l("calendars").some((c) => c.id === v), payment_terms: (v) => ix.l("payment_terms").some((c) => c.id === v),
    entity: (v) => ix.l("entities").some((c) => c.id === v), mrp_group: (v) => ix.mrpGroups.has(v), family: (v) => families.has(v),
  };
  /** Is `value` (when given) an existing `kind`? Reports it when not. */
  const ref = (kind: string, value: unknown, type: string, id: unknown, field: string): boolean => {
    // "" is how a form sends "none" for an optional reference; a required one left empty is still reported
    if (value === undefined || value === null || (value === "" && OPTIONAL_REFS.has(field))) return true;
    if (has[kind](String(value))) return true;
    if (kind === "payment_terms") {   // money, not planning: the plan runs, and invoices read the days out of the text
      add("TERMS_READ", type, id, `${field} '${value}' is not one of your payment terms: invoices will be due ${readDays(String(value))} days after their date`, `Create payment terms '${value}', or pick one from the list`, field, { missing: String(value), refKind: kind });
      return false;
    }
    add("REF_UNKNOWN", type, id, `${field} refers to unknown ${words(kind)} '${value}'`, `Create ${words(kind)} '${value}' or fix the reference`, field,
      { missing: String(value), refKind: kind });
    return false;
  };
  const locType = (loc: unknown, allowed: string[], type: string, id: unknown, field: string, what: string) => {
    const t = ix.type(loc);
    if (t && !allowed.includes(t)) add("REF_WRONG_TYPE", type, id, `${field} '${loc}' is a ${t}; ${what}`, "Pick a location of the right type", field);
  };
  const place = (v: unknown, allowed: string[], type: string, id: unknown, field: string, what: string) => {
    if (ref("location", v, type, id, field)) locType(v, allowed, type, id, field, what);
  };
  const prod = (v: unknown, type: string, id: unknown, field = "product") => ref("product", v, type, id, field);
  const SELL = [...STOCKING, "customer"];

  // ---- references ----
  ref("calendar", s.default_calendar === "CAL-5D" && !ix.l("calendars").length ? null : s.default_calendar, "settings", "settings", "default_calendar");
  for (const lo of ix.l("locations")) ref("calendar", lo.calendar, "location", lo.id, "calendar");
  for (const lp of ix.l("location_products")) {
    const id = `${lp.location}/${lp.product}`;
    ref("location", lp.location, "location_product", id, "location");
    prod(lp.product, "location_product", id);
    if (ix.type(lp.location) === "customer" && lp.on_hand > 0) {
      add("STOCK_AT_CUSTOMER", "location_product", id, "Customer locations do not hold planned stock", "Model consignment stock at a DC instead");
    }
    locType(lp.location, SELL, "location_product", id, "location", "suppliers are not planned");
    ref("mrp_group", lp.mrp_group, "location_product", id, "mrp_group");
    ref("product", lp.follow_up, "location_product", id, "follow_up");
    place(lp.withdraw_from, STOCKING, "location_product", id, "withdraw_from", "parts are withdrawn from a place that keeps stock");
  }
  for (const p of ix.l("products")) {
    if (ref("product", p.planning_material, "product", p.id, "planning_material") && p.planning_material) {
      const b = ix.products.get(p.planning_material)!;
      if (b.planning_material != null) {
        add("PLANNING_MATERIAL_CHAIN", "product", p.id, `${p.id}'s planning material ${b.id} is itself a variant of ${b.planning_material}: ${p.id} is forecast and planned on its own`,
          `Name ${b.planning_material} as ${p.id}'s planning material, or clear ${b.id}'s`, "planning_material");
      }
    }
  }
  for (const r of ix.l("resources")) {
    place(r.location, ["plant"], "resource", r.id, "location", "resources belong to plants");
    ref("calendar", r.calendar, "resource", r.id, "calendar");
  }
  for (const ps of ix.l("production_sources")) {
    const t = "production_source";
    place(ps.location, ["plant"], t, ps.id, "location", "production happens at plants");
    prod(ps.product, t, ps.id);
    for (const c of list(ps.components)) prod(c.product, t, ps.id, "components.product");
    for (const a of list(ps.bom_alternatives)) for (const c of list(a.components)) prod(c.product, t, ps.id, `bom_alternatives[${a.id}].components.product`);
    for (const c of list(ps.co_products)) prod(c.product, t, ps.id, "co_products.product");
    for (const op of list(ps.operations)) {
      const at_ = `operations[${op.seq}]`;
      ref("resource", op.resource, t, ps.id, `${at_}.resource`);
      ref("resource", op.labor_resource, t, ps.id, `${at_}.labor_resource`);
      for (const alt of op.alternatives ?? []) ref("resource", alt, t, ps.id, `${at_}.alternatives`);
      for (const tool of op.tools ?? []) ref("resource", tool, t, ps.id, `${at_}.tools`);
      if (op.subcontract) place(op.subcontract.supplier, ["supplier"], t, ps.id, `${at_}.subcontract.supplier`, "work done outside needs a supplier");
    }
  }
  for (const pu of ix.l("purchasing_sources")) {
    place(pu.supplier, ["supplier"], "purchasing_source", pu.id, "supplier", "a purchasing source must name a supplier location");
    place(pu.location, STOCKING, "purchasing_source", pu.id, "location", "goods must be received at a stocking location");
    prod(pu.product, "purchasing_source", pu.id);
  }
  for (const ln of ix.l("lanes")) {
    ref("location", ln.origin, "lane", ln.id, "origin");
    ref("location", ln.destination, "lane", ln.id, "destination");
    locType(ln.origin, [...STOCKING, "supplier"], "lane", ln.id, "origin", "lanes cannot start at a customer");
    locType(ln.destination, SELL, "lane", ln.id, "destination", "lanes cannot end at a supplier");
    for (const p of ln.products ?? []) prod(p, "lane", ln.id, "products");
  }
  ix.l("demand").forEach((d, i) => {
    const id = d.id || `#${i}`;
    place(d.location, SELL, "demand", id, "location", "demand cannot occur at a supplier");
    prod(d.product, "demand", id);
  });
  for (const cp of ix.l("customer_prices")) {
    const id = `${cp.customer}/${cp.product}`;
    place(cp.customer, SELL, "customer_price", id, "customer", "a selling price belongs to a customer (or a place that sells)");
    prod(cp.product, "customer_price", id);
    const theirs = (cp as { currency?: string }).currency;
    if (theirs && theirs !== (ix.ds.settings.currency ?? "INR")) add("PRICE_CURRENCY", "customer_price", id, `the price is marked ${theirs}, but it is read as ${ix.ds.settings.currency ?? "INR"}: prices to customers are in the company's currency`, `Enter the price in ${ix.ds.settings.currency ?? "INR"}`);
  }
  ix.l("history").forEach((h, i) => {
    place(h.location, SELL, "history", `#${i}`, "location", "sales history belongs to a customer or stocking location");
    prod(h.product, "history", `#${i}`);
  });
  for (const e of ix.l("events")) {
    for (const p of e.products ?? []) prod(p, "event", e.id, "products");
    for (const l of e.locations ?? []) ref("location", l, "event", e.id, "locations");
  }
  for (const n of ix.l("npi")) {
    for (const [f, kind] of [["location", "location"], ["product", "product"], ["like_product", "product"], ["like_location", "location"]]) {
      ref(kind, n[f], "npi", `${n.location}/${n.product}`, f);
    }
  }
  for (const o of ix.l("overrides")) {
    const id = `${o.location}/${o.product}@${o.date}`;
    ref("location", o.location, "override", id, "location");
    prod(o.product, "override", id);
  }
  const demand = ix.l("demand");
  const salesOrders = demand.filter((d) => d.kind === "sales_order" && d.id);
  const soIds = new Set(salesOrders.map((d) => d.id));
  for (const a of ix.l("allocations")) {
    prod(a.product, "allocation", a.id);
    ref("family", a.family, "allocation", a.id, "family");
    for (const c of a.customers ?? []) ref("location", c, "allocation", a.id, "customers");
  }
  for (const sb of ix.l("substitutions")) {
    const id = `${sb.product}/${sb.substitute}`;
    prod(sb.product, "substitution", id);
    prod(sb.substitute, "substitution", id, "substitute");
    for (const c of sb.customers ?? []) ref("location", c, "substitution", id, "customers");
  }
  for (const o of ix.l("variant_options")) {
    const id = `${o.product}/${o.group}/${o.code}`;
    prod(o.product, "variant_option", id);
    prod(o.add_product || null, "variant_option", id, "add_product");
  }
  for (const b of ix.l("budgets")) {
    const id = `${String(b.month).slice(0, 7)}/${b.product || b.family || "*"}`;
    prod(b.product || null, "budget", id);
    ref("family", b.family || null, "budget", id, "family");
  }
  ix.l("confirmations").forEach((c, i) => {
    ref("location", c.ship_from, "confirmation", `#${i}`, "ship_from");
    if (!soIds.has(c.order)) add("CONFIRMATION_ORPHAN", "confirmation", `#${i}`, `Confirmation for ${c.order}, which is not an open sales order`, "Remove it, or re-run promising and commit");
  });
  for (const sg of list(ds.promising?.bop_segments)) {
    for (const c of sg.customers ?? []) ref("location", c, "bop_segment", sg.name, "customers");
    for (const p of sg.products ?? []) prod(p, "bop_segment", sg.name, "products");
  }
  ix.l("changeovers").forEach((c, i) => ref("resource", c.resource || null, "changeover", `#${i}`, "resource"));
  for (const r of ix.l("receipts")) {
    place(r.location, STOCKING, "receipt", r.id, "location", "receipts land at stocking locations");
    prod(r.product, "receipt", r.id);
    for (const rv of list(r.reservations)) {
      ref("location", rv.location, "receipt", r.id, "reservations.location");
      prod(rv.product, "receipt", r.id, "reservations.product");
    }
  }
  for (const v of ix.l("vendors")) place(v.supplier, ["supplier"], "vendor", v.supplier, "supplier", "purchasing data belongs to a supplier location");
  for (const po of ix.l("purchase_orders")) {
    place(po.supplier, ["supplier"], "purchase_order", po.id, "supplier", "a purchase order goes to a supplier");
    place(po.location, STOCKING, "purchase_order", po.id, "location", "goods must be received at a stocking location");
  }
  const movements = ix.l("movements");
  for (const m of movements) {
    place(m.location, STOCKING, "movement", m.id, "location", "stock moves at stocking locations");
    prod(m.product, "movement", m.id);
    ref("location", m.counterparty || null, "movement", m.id, "counterparty");
  }
  for (const b of ix.l("batches")) prod(b.product, "batch", `${b.product}/${b.id}`);
  for (const d of ix.l("inventory_docs")) {
    for (const it of list(d.items)) {
      ref("location", it.location, "inventory_doc", d.id, "items");
      prod(it.product, "inventory_doc", d.id, "items");
    }
  }
  for (const c of list(ds.finance?.capacity_options)) ref("resource", c.resource, "capacity_option", c.id, "resource");
  list(ds.tower?.owners).forEach((rule, i) => {
    for (const l of rule.locations ?? []) ref("location", l, "owner_rule", `#${i + 1} ${rule.owner}`, "locations");
    for (const p of rule.products ?? []) prod(p, "owner_rule", `#${i + 1} ${rule.owner}`, "products");
  });
  for (const rid of Object.keys(ds.sop?.capacity_add_hours_per_week ?? {})) ref("resource", rid, "sop", "sop", "capacity_add_hours_per_week");

  // ---- currency ----
  for (const pu of ix.l("purchasing_sources")) {
    const cur = String(pu.currency || ix.vendors.get(pu.supplier)?.currency || "").toUpperCase();
    if (cur && cur !== s.currency && !(s.fx_rates?.[cur] > 0)) {
      add("FX_MISSING", "purchasing_source", pu.id, `No exchange rate for ${cur}`, `Enter what one ${cur} costs in ${s.currency} (company settings → exchange rates)`, "currency");
    }
  }

  // ---- calendars ----
  for (const cal of ix.l("calendars")) {
    const days = new Set(cal.workdays ?? [0, 1, 2, 3, 4]), holidays = new Set(cal.holidays ?? []);
    let working = false;
    for (let t = at(start), i = 0; i < s.horizon_days && !working; i++, t += DAY) {
      working = days.has((new Date(t).getUTCDay() + 6) % 7) && !holidays.has(iso(t));
    }
    if (!working) add("CALENDAR_NO_WORKDAY_IN_HORIZON", "calendar", cal.id, "No working day inside the plan's dates", "Check its working weekdays and holidays");
  }

  // ---- production ----
  const lastDay = plus(start, s.horizon_days - 1);
  const covers = (r: Rec) => (!r.valid_from || r.valid_from <= start) && (!r.valid_to || r.valid_to >= lastDay);
  const used = new Set<string>();
  for (const ps of ix.l("production_sources")) {
    const ops = list(ps.operations);
    if (!ops.length) {
      add("PRODUCTION_NO_OPERATIONS", "production_source", ps.id, `${ps.product} at ${ps.location} has no routing; it will not load any resource`, "Add operations with resource, setup and run hours");
      if (ps.fixed_lead_time_workdays == null && ps.lead_time_days == null) {
        add("PRODUCTION_NO_LEAD_TIME", "production_source", ps.id, "Production lead time will be 0 days", "Add operations or a lead time");
      }
    }
    for (const op of ops) {
      for (const rid of [op.resource, op.labor_resource, ...(op.alternatives ?? []), ...(op.tools ?? [])]) {
        if (!rid) continue;
        used.add(rid);
        const r = ix.resources.get(rid);
        if (r && r.location !== ps.location) {
          add("RESOURCE_WRONG_LOCATION", "production_source", ps.id, `Operation ${op.seq} uses ${rid} located at ${r.location}, not ${ps.location}`, "Use a resource of the producing plant", `operations[${op.seq}]`);
        }
      }
    }
    if (!covers(ps)) add("SOURCE_NOT_VALID_IN_HORIZON", "production_source", ps.id, "Its valid-from and valid-to dates don't cover the whole plan; outside them it is not used", "Extend valid_from/valid_to or add another source");
  }
  for (const lp of ix.l("location_products")) {
    if (lp.phantom && !ix.makesAt.has(key(lp.location, lp.product))) {
      add("PHANTOM_NOT_MADE", "location_product", `${lp.location}/${lp.product}`,
        "Marked as a phantom assembly, but it is not made here, so its parts can't be passed through; it is planned as an ordinary part",
        "Add how it is made here, or clear the phantom mark", "phantom");
    }
  }
  for (const r of ix.l("resources")) if (!used.has(r.id)) add("RESOURCE_UNUSED", "resource", r.id, "No operation uses this resource", "Reference it in a routing or remove it");

  // ---- purchasing ----
  const fixedAt = new Map<string, Rec[]>();
  for (const pu of ix.l("purchasing_sources")) {
    if (pu.lead_time_days === 0 && !ix.l("lanes").some((ln) => ln.origin === pu.supplier && ln.destination === pu.location && carries(ln, pu.product)
      && ((list(ln.modes).find((m) => m.default) ?? list(ln.modes)[0])?.transit_days ?? 0) > 0)) {
      add("PURCHASE_ZERO_LEAD_TIME", "purchasing_source", pu.id, "Supplier lead time is 0 and there is no transit lane", "Enter the planned delivery time");
    }
    if (!covers(pu)) add("SOURCE_NOT_VALID_IN_HORIZON", "purchasing_source", pu.id, "Its valid-from and valid-to dates don't cover the whole plan", "Extend the dates or add another source");
    if ((pu.fixed || pu.fixed_vendor) && !ix.blocked(pu)) push(fixedAt, key(pu.location, pu.product), pu);
  }
  for (const pus of fixedAt.values()) {
    pus.forEach((a, i) => pus.slice(i + 1).forEach((b) => {
      if ((a.valid_from ?? "") > (b.valid_to ?? "9999") || (b.valid_from ?? "") > (a.valid_to ?? "9999")) return;
      const used_ = [a, b].sort((x, y) => (x.priority ?? 1) - (y.priority ?? 1) || String(x.id).localeCompare(String(y.id)))[0];
      add("FIXED_SOURCE_TWICE", "purchasing_source", b.id, `${b.product} at ${b.location} has two fixed sources at the same time (${a.id} and ${b.id}); planning uses ${used_.id}`,
        "Keep one fixed source per period, or give them dates that do not overlap", "fixed");
    }));
  }
  const openOn = new Map<string, number>();
  const orders = first(ix.l("purchase_orders"), (x) => String(x.id));
  for (const r of ix.l("receipts")) {
    if (!r.po) continue;
    const po = orders.get(r.po);
    if (!po) { add("REF_UNKNOWN", "receipt", r.id, `po refers to unknown purchase order '${r.po}'`, `Create purchase order '${r.po}' or clear the reference`, "po"); continue; }
    const src = ix.buys.get(r.source);
    const why = r.kind !== "purchase" ? "it is not a purchase"
      : r.location !== po.location ? `it is received at ${r.location}, the order at ${po.location}`
        : src && src.supplier !== po.supplier ? `its source ${src.id} is bought from ${src.supplier}, the order goes to ${po.supplier}` : null;
    if (why) add("PO_LINE_MISMATCH", "receipt", r.id, `Line ${r.id} is on purchase order ${po.id} but ${why}`, "Move the line to a matching order, or fix it", "po");
    openOn.set(po.supplier, (openOn.get(po.supplier) ?? 0) + 1);
  }
  for (const [sup, n] of openOn) {
    const v = ix.vendors.get(sup);
    if (v?.blocked) {
      add("OPEN_PO_BLOCKED_SUPPLIER", "vendor", sup, `${n} open purchase order line${n !== 1 ? "s" : ""} with ${sup}, which is blocked for purchasing${v.block_reason ? ` (${v.block_reason})` : ""}`,
        "Receive or cancel them, or lift the block; planning still counts them");
    }
  }

  // ---- sales and procurement documents ----
  ref("payment_terms", ds.sales?.payment_terms, "settings", "sales", "payment_terms");
  for (const c of ix.l("customers")) {
    place(c.customer, SELL, "customer", c.customer, "customer", "a supplier is not a customer");
    ref("payment_terms", c.payment_terms, "customer", c.customer, "payment_terms");
  }
  for (const [coll, type] of [["sales_orders", "sales_order"], ["quotations", "quotation"], ["deliveries", "delivery"], ["invoices", "invoice"], ["returns", "return"]]) {
    for (const x of ix.l(coll)) {
      ref("location", x.customer, type, x.id, "customer");
      ref("payment_terms", x.payment_terms || null, type, x.id, "payment_terms");
    }
  }
  for (const q of ix.l("quotations")) for (const ln of list(q.lines)) prod(ln.product, "quotation", q.id, "lines.product");
  for (const d of ix.l("deliveries")) ref("location", d.ship_from, "delivery", d.id, "ship_from");
  for (const r of ix.l("returns")) { prod(r.product, "return", r.id); ref("location", r.location, "return", r.id, "location"); }
  const headers = first(ix.l("sales_orders"), (x) => String(x.id));
  demand.forEach((d, i) => {
    if (!d.order || d.kind !== "sales_order") return;
    const h = headers.get(d.order), id = d.id || `#${i}`;
    if (!h) add("REF_UNKNOWN", "demand", id, `order refers to unknown sales order '${d.order}'`, `Create sales order '${d.order}' or clear the reference`, "order");
    else if (h.customer !== d.location) add("SO_LINE_MISMATCH", "demand", id, `Line ${id} is on sales order ${h.id} for ${h.customer} but is for ${d.location}`, "Move the line to an order for its customer, or fix it", "order");
  });
  for (const v of ix.l("vendors")) ref("payment_terms", v.payment_terms, "vendor", v.supplier, "payment_terms");
  for (const k of ix.l("contracts")) {
    place(k.supplier, ["supplier"], "contract", k.id, "supplier", "a contract is with a supplier");
    ref("location", k.location, "contract", k.id, "location");
    for (const ln of list(k.lines)) prod(ln.product, "contract", k.id, "lines.product");
  }
  for (const po of ix.l("purchase_orders")) {
    if (po.kind !== "scheduling_agreement") continue;
    if (po.product == null) add("SA_NO_PRODUCT", "purchase_order", po.id, `Scheduling agreement ${po.id} has no product`, "Give the product it schedules", "product");
    else prod(po.product, "purchase_order", po.id);
  }
  for (const inv of ix.l("supplier_invoices")) {
    ref("location", inv.supplier, "supplier_invoice", inv.id, "supplier");
    for (const ln of list(inv.lines)) prod(ln.product, "supplier_invoice", inv.id, "lines.product");
  }
  for (const r of ix.l("supplier_returns")) {
    ref("location", r.supplier, "supplier_return", r.id, "supplier");
    prod(r.product, "supplier_return", r.id);
    ref("location", r.location, "supplier_return", r.id, "location");
  }

  // ---- lanes ----
  const chilled = new Set(ix.l("products").filter((p) => p.cold_chain).map((p) => p.id));
  const receivedAt = new Map<string, Set<string>>();
  for (const r of [...demand, ...ix.l("location_products")]) {
    (receivedAt.get(r.location) ?? receivedAt.set(r.location, new Set()).get(r.location)!).add(r.product);
  }
  const boughtOver = (ln: Rec) => ix.l("purchasing_sources").filter((pu) => pu.supplier === ln.origin && pu.location === ln.destination).map((pu) => pu.product);
  for (const ln of ix.l("lanes")) {
    const modes = list(ln.modes);
    const mode = modes.find((m) => m.default) ?? modes[0];
    const supplier = ix.type(ln.origin) === "supplier";
    const goes: string[] = supplier ? boughtOver(ln) : ln.products?.length ? ln.products : [...(receivedAt.get(ln.destination) ?? [])];
    if (chilled.size && mode && (mode.mode ?? "truck_ftl") !== "reefer") {
      const cold = [...new Set(goes)].filter((p) => chilled.has(p) && carries(ln, p)).sort();
      if (cold.length) {
        add("COLD_CHAIN_LANE", "lane", ln.id, `Carries ${cold.slice(0, 3).join(", ")}${cold.length > 3 ? "…" : ""}, kept chilled, but is planned as ${words(mode.mode ?? "truck_ftl")}`,
          "Plan the route as a refrigerated truck", "modes");
      }
    }
    const perKg = modes.some((m) => m.cost_per_kg > 0 || m.vehicle_capacity_kg);
    const perM3 = modes.some((m) => m.cost_per_m3 > 0 || m.vehicle_capacity_m3);
    if (!perKg && !perM3) continue;
    for (const pid of [...new Set(goes)].filter((p) => !supplier || carries(ln, p)).sort()) {
      const p = ix.products.get(pid);
      if (!p) continue;
      if (perKg && p.weight_kg == null) add("LANE_WEIGHT_MISSING", "product", pid, `Lane ${ln.id} is costed or capped by weight but ${pid} has no weight_kg`, "Enter the gross weight per base unit", "weight_kg");
      if (perM3 && p.volume_m3 == null) add("LANE_WEIGHT_MISSING", "product", pid, `Lane ${ln.id} is costed or capped by volume but ${pid} has no volume_m3`, "Enter the volume per base unit", "volume_m3");
    }
  }

  // ---- stock held for orders, planning policies ----
  const openSo = new Set(salesOrders.map((d) => key(d.id, d.product)));
  for (const r of ix.l("receipts")) {
    if (r.sales_order && !openSo.has(key(r.sales_order, r.product))) {
      add("HELD_FOR_UNKNOWN_ORDER", "receipt", r.id, `${r.id} is held for ${r.sales_order}, which is not an open sales order for ${r.product}`, "Correct the sales order, or clear it so the order is free supply", "sales_order");
    }
  }
  for (const lp of ix.l("location_products")) {
    const id = `${lp.location}/${lp.product}`;
    for (const os of list(lp.order_stock)) {
      if (os.qty > 0 && !openSo.has(key(os.order, lp.product))) {
        add("HELD_FOR_UNKNOWN_ORDER", "location_product", id, `${num(os.qty)} held for ${os.order}, which is not an open sales order for ${lp.product}`, "Move it to free stock (count it there), or correct the order", "order_stock");
      }
    }
    const method: string = lp.safety_stock?.method ?? "none";
    if (lp.mrp_type === "ddmrp") {
      if (lp.strategy === "MTO" || lp.direct_production || ix.type(lp.location) === "customer") {
        add("DDMRP_NOT_A_BUFFER", "location_product", id, "Made to order (or a customer): there is no stock to buffer, so it is planned by its requirements", "Use MRP type deterministic, or make it to stock", "mrp_type");
      } else if (method !== "none") {
        add("DDMRP_SAFETY_STOCK", "location_product", id, "The buffer's red zone is its safety stock: the safety stock set here is not planned", "Set the safety stock method to none", "safety_stock.method");
      }
    }
    if (method !== "none" && lp.safety_time_days > 0) add("SS_AND_SAFETY_TIME", "location_product", id, "Safety stock and safety time are both set", "Use one buffer mechanism");
    if ((method === "service_level" || method === "fill_rate") && lp.safety_stock.demand_cv == null) {
      add("SS_NO_VARIABILITY", "location_product", id, "Statistical safety stock needs the demand variability (demand_cv)", "Enter the weekly forecast-error CV, or use days_of_supply", "safety_stock.demand_cv");
    }
  }

  // ---- demand ----
  let past = 0, outside = 0;
  const mtoForecast = new Set<string>(), forecasts = new Map<string, Rec[]>(), forecastAt = new Set<string>();
  for (const d of demand) {
    if (d.date < start) past++;
    else if (d.date >= end) outside++;
    if (d.kind === "sales_order") continue;   // a record that names no kind is a forecast
    forecastAt.add(`${d.location}/${d.product}`);
    if (!ix.type(d.location)) continue;
    if (ix.demandLp(d.location, d.product).strategy === "MTO") mtoForecast.add(`${d.location}/${d.product}`);
    if (d.qty > 0) push(forecasts, `${d.location}/${d.product}`, d);
  }
  if (past) add("DEMAND_PAST_DUE", "demand", "*", `${past} demand records are before planning start`, "They are planned as backlog due today");
  if (outside) add("DEMAND_OUTSIDE_HORIZON", "demand", "*", `${outside} demand records are after the end of the plan`, "Lengthen the plan (Company settings → horizon days) to plan them");

  // forecasts further apart than the consumption windows reach leave days whose orders consume nothing
  for (const [id, rows] of [...forecasts].sort()) {
    const [loc, pid] = [rows[0].location, rows[0].product];
    const lp = ix.demandLp(loc, pid);
    if (!["MTS_CONSUME", "ATO"].includes(lp.strategy) || rows.length < 2) continue;
    const back = Math.trunc(lp.consumption_backward_days), fwd = Math.trunc(lp.consumption_forward_days);
    const reach = rows.map((d) => [at(d.date) - fwd * DAY, at(d.date) + (Math.max(1, d.period_days || 1) - 1 + back) * DAY]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let covered = reach[0][1];
    for (const [lo, hi] of reach.slice(1)) {
      if (lo > covered + DAY && covered < at(end)) {
        const from = iso(covered + DAY), to = iso(lo - DAY);
        add("CONSUMPTION_GAP", "location_product", id,
          `A sales order for ${pid} at ${loc} dated ${from}${to > from ? ` to ${to}` : ""} can reach no forecast with consumption windows of ${back} days back and ${fwd} forward, so it is planned on top of the forecast`,
          "Give each forecast the period it covers (period days), or widen the consumption windows to at least half the spacing of the forecasts", "consumption_backward_days");
        break;
      }
      covered = Math.max(covered, hi);
    }
  }
  const variants = new Set(demand.filter((d) => d.kind !== "sales_order" && d.qty > 0 && ix.base.has(d.product)).map((d) => `${d.location}/${d.product}`));
  for (const id of [...variants].sort()) {
    const [loc, pid] = id.split("/");
    add("VARIANT_FORECAST", "demand", id, `${pid} is forecast through its planning material ${ix.base.get(pid)}, and has a forecast of its own at ${loc}: its orders use up ${ix.base.get(pid)}'s forecast, and its own forecast is planned as well`,
      `Delete ${pid}'s own forecast, or clear its planning material`);
  }
  for (const id of [...mtoForecast].sort()) add("MTO_WITH_FORECAST", "location_product", id, "Forecast exists but the strategy is MTO", "Use MTS_CONSUME or ATO to pre-plan");
  const lanesOut = new Map<string, Rec[]>();
  for (const ln of ix.l("lanes")) push(lanesOut, ln.origin, ln);
  for (const id of [...forecastAt].sort()) {
    const [loc, pid] = id.split("/");
    const t = ix.type(loc);
    if (!t || t === "customer") continue;
    const seen = new Set([loc]), below = new Set<string>(), level = [loc];
    for (let i = 0; i < level.length; i++) {
      for (const ln of lanesOut.get(level[i]) ?? []) {
        if (seen.has(ln.destination) || !carries(ln, pid)) continue;
        seen.add(ln.destination);
        if (ix.type(ln.destination) === "customer") below.add(ln.destination);
        else level.push(ln.destination);
      }
    }
    const also = [...below].filter((c) => forecastAt.has(`${c}/${pid}`)).sort();
    if (also.length) {
      add("FORECAST_TWICE", "demand", id, `${pid} has a forecast at ${loc} and at ${also.join(", ")}, which ${loc} supplies: the plan makes both`,
        `Right if ${loc} also sells ${pid} itself (a trade counter). If not, the same sales are counted twice: remove the forecast at ${loc}, and give its sales their customer`);
    }
  }

  // ---- history, new products, overrides ----
  const history = ix.l("history");
  const late = history.filter((h) => h.date >= start).length;
  if (late) add("HISTORY_AFTER_START", "history", "*", `${late} history rows are on or after planning start`, "History ends the day before planning starts; move planning start or drop those rows");
  const withHistory = new Set(history.filter((h) => h.date < start && h.qty > 0).map((h) => key(h.location, ix.base.get(h.product) ?? h.product)));
  const npi = ix.l("npi");
  const npiKeys = counts(npi.map((n) => `${n.location}/${n.product}`));
  for (const [id, k] of npiKeys) if (k > 1) add("NPI_DUPLICATE", "npi", id, `${k} NPI rules for ${id.split("/")[1]} at ${id.split("/")[0]}; the last one wins`, "Keep one rule per product and place");
  for (const n of npi) {
    const from = n.like_location || n.location;
    if (!withHistory.has(key(from, n.like_product))) {
      add("NPI_LIKE_WITHOUT_HISTORY", "npi", `${n.location}/${n.product}`, `${n.like_product} has no sales history at ${from}: the NPI forecast will be zero`, "Pick a like product with history, or set like_location", "like_product");
    }
  }
  const inPlan = (d: string) => d >= start && d < end;
  for (const o of ix.l("overrides")) {
    const id = `${o.location}/${o.product}@${o.date}`;
    const b = ix.base.get(o.product);
    if (!inPlan(o.date)) add("OVERRIDE_OUTSIDE_HORIZON", "override", id, "The override date is outside the plan's dates", "Move it inside the plan or delete it", "date");
    else if (b) add("OVERRIDE_WITHOUT_FORECAST", "override", id, `${o.product} is forecast through its planning material ${b}, so it has no forecast of its own to adjust`, `Adjust ${b}'s forecast instead`);
    else if (!withHistory.has(key(o.location, o.product)) && !npiKeys.has(`${o.location}/${o.product}`)) {
      add("OVERRIDE_WITHOUT_FORECAST", "override", id, `No history or NPI rule for ${o.product} at ${o.location}, so there is no forecast to adjust`, "Add history, add an NPI rule, or enter the demand as a forecast record");
    }
  }
  for (const f of ix.l("family_overrides")) {
    const id = `${f.family}${f.location ? `/${f.location}` : ""}@${f.date}`;
    if (!inPlan(f.date)) add("OVERRIDE_OUTSIDE_HORIZON", "family_override", id, "The override date is outside the plan's dates", "Move it inside the plan or delete it", "date");
    else if (!families.has(f.family)) add("FAMILY_OVERRIDE_NO_FAMILY", "family_override", id, `No product is in the family ${f.family}, so the override has nothing to spread over`, "Name a family the products use, or set it on the products", "family");
  }

  // ---- the network ----
  for (const cyc of graph.cycles) {
    add("BOM_CYCLE", "network", cyc[0].loc, `Circular sourcing: ${cyc.map((n) => `${n.prod}@${n.loc}`).join(" → ")}`, "Restrict lane products or fix the BOM so supply flows one way");
  }
  const required = new Set(demand.map((d) => key(d.location, d.product)));
  graph.consumers.forEach((k) => required.add(k));
  const coMade = new Set(ix.l("production_sources").flatMap((ps) => list(ps.co_products).map((c) => key(ps.location, c.product))));
  for (const [k, node] of graph.nodes) {
    const t = ix.type(node.loc);
    if (!t || t === "supplier" || !required.has(k)) continue;
    const lp = ix.lps.get(k);
    const id = `${node.loc}/${node.prod}`;
    if (!lp && t !== "customer") {
      add("LOCATION_PRODUCT_DEFAULTED", "location_product", id, "No stock or ordering rules here yet: ordered exactly as needed, with no safety stock and nothing on hand",
        "Enter its stock and ordering rules (Set up → the product, or Planning policies)");
    }
    if (graph.options.get(k)!.length || coMade.has(k)) continue;
    const onHand: number = lp?.on_hand ?? 0;
    const limited = lp?.procurement === "make" ? " Its procurement type allows only making it here."
      : lp?.procurement === "external" ? " Its procurement type allows only buying it or shipping it in." : "";
    const off = (ix.buysAt.get(k) ?? []).filter((pu) => ix.blocked(pu)).map((pu) => pu.id).sort();
    add("NO_SOURCE", "location_product", id,
      (off.length ? `${node.prod} at ${node.loc} is needed but its only purchasing sources are blocked (${off.join(", ")})`
        : `${node.prod} at ${node.loc} is needed but has no way to be supplied: it is not made, bought or shipped there`)
      + (onHand ? ` (only ${num(onHand)} on hand)` : "") + (limited ? `.${limited}` : ""),
      "Say how it gets there: made there, bought from a supplier, or shipped from another place (Set up → the product)" + (limited ? "; or change its procurement type" : ""));
  }
  for (const [k, opts] of graph.options) {
    const node = graph.nodes.get(k)!;
    const id = `${node.loc}/${node.prod}`;
    const quotas = opts.map((o) => o.quota).filter((x): x is number => x != null);
    const total = quotas.reduce((a, b) => a + b, 0);
    if (quotas.length && Math.abs(total - 1) > EPS) add("QUOTA_SUM", "location_product", id, `Quotas sum to ${total.toFixed(2)}; they are normalised`, "Make the quotas add up to 100%");
    const shelf = ix.products.get(node.prod)?.shelf_life_days;
    if (!shelf || !opts.length) continue;
    const lt = leadTimeDays(ix, node.loc, node.prod, opts[0]);
    if (lt > shelf) add("SHELF_LIFE_VS_LEAD_TIME", "location_product", id, `Lead time ${Math.round(lt)} d exceeds shelf life ${shelf} d`, "Shorten the pipeline or source closer");
  }

  journalRules(ix, add);
  warehouseRules(ix, add, ref);
  transportRules(ix, add);
  outsideRules(ix, add, ref, place);
  intercompanyRules(ix, add, ref);
  return { issues, ix, graph };
}

type Add = (code: string, type: string, id: unknown, message: string, hint?: string, field?: string | null) => void;
type Ref = (kind: string, value: unknown, type: string, id: unknown, field: string) => boolean;
type Place = (v: unknown, allowed: string[], type: string, id: unknown, field: string, what: string) => void;

const SIGN: Record<string, number> = { issue: -1, sale: -1, transfer_out: -1, scrap: -1, return: -1 };
const signed = (m: Rec) => (SIGN[m.type] ?? 1) * (m.reversal_of ? -m.qty : m.qty);

function journalRules(ix: Index, add: Add): void {
  const movements = ix.l("movements");
  if (!movements.length) return;
  const asOf: string = ix.settings.planning_start;
  const weekAgo = plus(asOf, -7);
  const batches = first(ix.l("batches"), (b) => key(b.product, b.id));
  const free = movements.filter((m) => !m.sales_order);
  // a place with no movement before the plan starts has its on-hand as its opening balance
  const started = new Set(movements.filter((m) => m.date < asOf).map((m) => key(m.location, m.product)));
  const openings: Rec[] = [...ix.lps.values()].filter((lp) => lp.on_hand > EPS && !started.has(key(lp.location, lp.product)))
    .map((lp) => ({ id: "", date: plus(asOf, -1), type: "opening", location: lp.location, product: lp.product, qty: lp.on_hand }));
  const byNode = new Map<string, Rec[]>();
  for (const m of [...free, ...openings].sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.id).localeCompare(String(b.id)))) {
    push(byNode, key(m.location, m.product), m);
  }
  const quality = !!ix.ds.execution?.quality_in_planning;
  for (const [k, all] of byNode) {
    const before = all.filter((m) => m.date < asOf);
    const [location, product] = k.split("\u0000");
    const id = `${location}/${product}`;
    const onHand: number = ix.lps.get(k)?.on_hand ?? 0;
    const expiry = (m: Rec): string | undefined => (m.batch ? batches.get(key(product, m.batch))?.expires_on : undefined);
    const type = (m: Rec) => m.stock_type ?? "unrestricted";
    let usable = 0, balance = 0, dip: string | null = null, negative: string | null = null;
    for (const m of before) {
      const gone = (expiry(m) ?? "9999") < asOf;
      if (!gone && (type(m) === "unrestricted" || (type(m) === "quality" && quality))) usable += signed(m);
      if (type(m) !== "unrestricted") continue;
      balance += signed(m);
      if (balance < -EPS) dip ??= m.date;
      else if (dip !== null) {
        if (negative === null && dip >= weekAgo && m.type !== "adjustment" && m.type !== "opening") negative = dip;
        dip = null;
      }
    }
    negative ??= dip;
    const planning = Math.round(usable * 1e6) / 1e6;
    if (before.length && Math.abs(Math.max(0, usable) - onHand) > EPS) {
      add("STOCK_NOT_SYNCED", "location_product", id, `On-hand ${onHand.toFixed(2)} but the journal says ${planning.toFixed(2)} usable`,
        "Roll forward (or sync stock) so on-hand is derived from the movements", "on_hand");
    }
    const lots = new Map<string, { qty: number; expires?: string; type: string }>();
    for (const m of all) {
      const lk = key(m.batch ?? "", type(m));
      const lot = lots.get(lk) ?? { qty: 0, expires: expiry(m), type: type(m) };
      lot.qty += signed(m);
      lots.set(lk, lot);
    }
    const expired = [...lots.values()].reduce((sum, l) => sum + (l.type !== "blocked" && (l.expires ?? "9999") < asOf && Math.abs(l.qty) > EPS ? l.qty : 0), 0);
    if (expired > EPS) add("STOCK_EXPIRED", "location_product", id, `${expired.toFixed(2)} in batches past their expiry date`, "Scrap them (Execution → Stock), or block them while you decide");
    if (negative !== null) add("NEGATIVE_STOCK", "location_product", id, `Stock goes negative on ${negative}`, "A receipt is missing or posted late; post it, or a count adjustment");
  }
  const known = new Set(movements.map((m) => m.id));
  const orderIds = new Set([...ix.l("receipts"), ...ix.l("demand"), ...ix.l("closed_orders")].map((r) => r.id).filter(Boolean));
  for (const m of movements) {
    if (m.reversal_of && !known.has(m.reversal_of)) add("REVERSAL_UNKNOWN", "movement", m.id, `Takes back ${m.reversal_of}, which is not in the journal`, "Fix the movement it reverses", "reversal_of");
    if (m.batch && !batches.has(key(m.product, m.batch))) add("BATCH_UNKNOWN", "movement", m.id, `Batch ${m.batch} of ${m.product} has no batch record: its expiry date is not known`, "Add the batch with its expiry date", "batch");
    if (ix.products.get(m.product)?.serial_numbers && !["adjustment", "status"].includes(m.type) && m.serials?.length && m.serials.length !== Math.round(Math.abs(m.qty))) {
      add("SERIALS_COUNT", "movement", m.id, `${m.serials.length} serial numbers for ${num(m.qty)} units`, "Give one serial number per unit", "serials");
    }
    if (m.reference && !orderIds.has(m.reference)) add("MOVEMENT_REF_UNKNOWN", "movement", m.id, "The reference matches no receipt, sales order or closed order", "Fix the reference, or leave it empty for an unplanned movement", "reference");
  }
}

/** Planning never reads the warehouse records, so what does not fit together is a warning. */
function warehouseRules(ix: Index, add: Add, ref: Ref): void {
  const types = new Set<string>();
  for (const t of ix.l("storage_types")) {
    const id = `${t.location}/${t.id}`;
    if (ref("location", t.location, "storage_type", id, "location") && ix.type(t.location) && !STOCKING.includes(ix.type(t.location)!)) {
      add("REF_WRONG_TYPE", "storage_type", id, `location '${t.location}' is a ${ix.type(t.location)}; bins are inside plants and warehouses`, "Pick a location of the right type", "location");
    }
    types.add(key(t.location, t.id));
  }
  const bins = new Set(ix.l("bins").map((b) => key(b.location, b.id)));
  for (const b of ix.l("bins")) {
    const id = `${b.location}/${b.id}`;
    ref("location", b.location, "bin", id, "location");
    ref("product", b.product || null, "bin", id, "product");
    if (!types.has(key(b.location, b.storage_type))) add("WH_MISFIT", "bin", id, `bin ${b.id} is in storage type ${b.storage_type}, which ${b.location} does not have`, "Create the storage type, or pick one of the place's", "storage_type");
  }
  for (const r of ix.l("putaway_rules")) {
    const id = `${r.location}/${r.product || "*"}`;
    ref("location", r.location, "putaway_rule", id, "location");
    ref("product", r.product || null, "putaway_rule", id, "product");
    for (const st of r.storage_types ?? []) {
      if (!types.has(key(r.location, st))) add("WH_MISFIT", "putaway_rule", id, `the rule names storage type ${st}, which ${r.location} does not have`, "Create it, or take it off the rule", "storage_types");
    }
  }
  for (const t of ix.l("warehouse_tasks")) {
    ref("location", t.location, "warehouse_task", t.id, "location");
    ref("product", t.product, "warehouse_task", t.id, "product");
    for (const f of ["from_bin", "to_bin"]) {
      if (t[f] && t.status === "open" && !bins.has(key(t.location, t[f]))) add("WH_MISFIT", "warehouse_task", t.id, `${words(f)} ${t[f]} is not a bin at ${t.location}`, "Cancel the task, or create the bin", f);
    }
  }
  for (const m of ix.l("movements")) {
    if (m.bin && !bins.has(key(m.location, m.bin))) add("WH_MISFIT", "movement", m.id, `bin ${m.bin} is not a bin at ${m.location}: its stock is shown there all the same`, "Create the bin again, or move the stock out of it", "bin");
  }
}

function transportRules(ix: Index, add: Add): void {
  const carriers = new Set(ix.l("carriers").map((c) => c.id));
  for (const c of ix.l("carriers")) {
    list(c.rates).forEach((r, i) => {
      if (r.lane && !ix.lanes.has(r.lane)) add("TM_MISFIT", "carrier", c.id, `rate ${i + 1} is for lane ${r.lane}, which does not exist`, "Pick one of the lanes, or leave it empty for every lane of the mode", "rates");
    });
  }
  const deliveries = new Set(ix.l("deliveries").map((d) => d.id));
  const transfers = new Set(ix.l("receipts").filter((r) => r.kind === "transfer").map((r) => r.id));
  for (const f of ix.l("freight_orders")) {
    if (!ix.lanes.has(f.lane)) add("TM_MISFIT", "freight_order", f.id, `lane ${f.lane} does not exist`, "Cancel the freight order", "lane");
    if (f.carrier && !carriers.has(f.carrier)) add("TM_MISFIT", "freight_order", f.id, `carrier ${f.carrier} does not exist`, "Tender it to one of the carriers", "carrier");
    if (!["planned", "tendered", "accepted"].includes(f.status ?? "planned")) continue;
    const gone = [...(f.deliveries ?? []).filter((x: string) => !deliveries.has(x)), ...(f.transfers ?? []).filter((x: string) => !transfers.has(x))];
    if (gone.length) add("TM_MISFIT", "freight_order", f.id, `carries ${gone.slice(0, 5).join(", ")}, no longer open`, "Cancel it and plan the load again", "deliveries");
  }
}

/** Third-party orders, shipping notices and job-work challans. */
function outsideRules(ix: Index, add: Add, ref: Ref, place: Place): void {
  for (const t of ix.l("third_party_orders")) {
    place(t.customer, ["customer"], "third_party_order", t.id, "customer", "a third-party order is for a customer");
    place(t.supplier, ["supplier"], "third_party_order", t.id, "supplier", "a supplier ships a third-party order");
    ref("product", t.product, "third_party_order", t.id, "product");
    const shipped: number = t.shipped ?? list(t.shipments).reduce((a, x) => a + (x.qty ?? 0), 0);
    if (shipped > t.qty * (1 + (ix.vendors.get(t.supplier)?.over_delivery_tolerance ?? 0)) + EPS) {
      add("OUTSIDE_MISFIT", "third_party_order", t.id, `${num(shipped)} dispatched on an order for ${num(t.qty)}`, "Put the dispatches right", "shipments");
    }
  }
  const orders = first(ix.l("purchase_orders"), (x) => String(x.id));
  const lines = new Map(ix.l("receipts").filter((r) => r.kind === "purchase").map((r) => [r.id, orders.get(r.po)]));
  for (const n of ix.l("shipping_notices")) {
    place(n.supplier, ["supplier"], "shipping_notice", n.id, "supplier", "a supplier sends a shipping notice");
    for (const ln of list(n.lines)) ref("product", ln.product, "shipping_notice", n.id, "lines");
    if (n.received_on || n.cancelled) continue;
    const stray = list(n.lines).filter((ln) => !lines.has(ln.order) || (lines.get(ln.order) && lines.get(ln.order)!.supplier !== n.supplier)).map((ln) => ln.order);
    if (stray.length) add("OUTSIDE_MISFIT", "shipping_notice", n.id, `ships ${stray.slice(0, 5).join(", ")}, not an open order line of ${n.supplier}`, "Receive the goods on Buying and cancel the notice", "lines");
  }
  const challans = ix.l("challans");
  if (!challans.length) return;
  const production = new Set([...ix.l("receipts"), ...ix.l("closed_orders")].filter((r) => r.kind === "production").map((r) => r.id));
  const journal = new Set(ix.l("movements").map((m) => m.id));
  const today: string = ix.settings.planning_start;
  for (const ch of challans) {
    place(ch.job_worker, ["supplier"], "challan", ch.id, "job_worker", "a job worker is a supplier");
    ref("location", ch.ship_from, "challan", ch.id, "ship_from");
    for (const ln of list(ch.lines)) { ref("product", ln.product, "challan", ch.id, "lines"); ref("location", ln.location, "challan", ch.id, "lines"); }
    if (ch.cancelled) continue;
    if (!production.has(ch.order)) add("OUTSIDE_MISFIT", "challan", ch.id, `is for ${ch.order}, which is no production order`, "Fix the order, or cancel the challan", "order");
    const gone = list(ch.lines).flatMap((ln) => (ln.movements ?? []).filter((m: string) => !journal.has(m)));
    if (gone.length) add("OUTSIDE_MISFIT", "challan", ch.id, `sent its parts with ${gone.slice(0, 5).join(", ")}, not in the journal`, "Post the issue again, or cancel the challan", "lines");
    const late = list(ch.lines).filter((ln) => {
      const days = ln.capital_goods ? ix.ds.job_work?.capital_goods_days ?? 1095 : ix.ds.job_work?.inputs_days ?? 365;
      const back = ["returned", "consumed", "scrapped"].reduce((a, f) => a + (ln[f] ?? 0), 0);
      return ln.qty - back > EPS && plus(ch.sent_on, days) < today;
    }).map((ln) => ln.product);
    if (late.length) {
      add("JOBWORK_DUE", "challan", ch.id, `${late.slice(0, 5).join(", ")} still at ${ch.job_worker} past the limit: they count as supplied on the day they were sent`,
        "Get them back, or pay the tax on them and write them off", "lines");
    }
  }
}

function intercompanyRules(ix: Index, add: Add, ref: Ref): void {
  const entityOf = (loc: unknown): string => ix.locations.get(String(loc))?.entity || "";
  const taxId = (loc: string): string => String(ix.locations.get(loc)?.tax_id?.trim() || ix.l("entities").find((e) => e.id === entityOf(loc))?.tax_id?.trim()
    || (entityOf(loc) ? "" : ix.settings.company_tax_id?.trim()) || "").toUpperCase();
  /** "entity" between two companies, "registration" between two GST registrations of one, "" inside one. */
  const crossing = (from: string | undefined, to: string | undefined) => {
    if (!from || !to || from === to) return "";
    if (entityOf(from) !== entityOf(to)) return "entity";
    return taxId(from) && taxId(to) && taxId(from) !== taxId(to) ? "registration" : "";
  };
  for (const lo of ix.l("locations")) {
    if (!lo.entity) continue;
    ref("entity", lo.entity, "location", lo.id, "entity");
    if (lo.type === "supplier" || lo.type === "customer") {
      add("INTERCOMPANY_MISFIT", "location", lo.id, `is a ${lo.type} and belongs to ${lo.entity}: only our own places belong to a company of the group`, "Clear its company", "entity");
    }
  }
  const prices = ix.l("transfer_prices");
  for (const r of prices) {
    ref("entity", r.seller, "transfer_price", r.id, "seller");
    ref("entity", r.buyer, "transfer_price", r.id, "buyer");
    ref("product", r.product, "transfer_price", r.id, "product");
    if (r.seller != null && r.seller === r.buyer) add("INTERCOMPANY_MISFIT", "transfer_price", r.id, "sells to the company that sells: it never applies", "Name another buyer", "buyer");
  }
  const receipts = first(ix.l("receipts"), (x) => String(x.id));
  if (ix.l("entities").length) {
    const names = new Map(ix.l("entities").map((e) => [e.id, e.name || e.id]));
    for (const rc of receipts.values()) {
      if (rc.kind !== "transfer") continue;
      const from: string | undefined = list(rc.reservations).find((r) => r.product === rc.product && r.location !== rc.location)?.location
        ?? ix.lanes.get(rc.source)?.origin ?? rc.source;
      if (crossing(from, rc.location) !== "entity") continue;
      const seller = entityOf(from), buyer = entityOf(rc.location), day = rc.start_date || rc.due_date;
      const priced = prices.some((r) => (r.seller == null || r.seller === seller) && (r.buyer == null || r.buyer === buyer)
        && (r.product == null || r.product === rc.product) && (!r.valid_from || r.valid_from <= day));
      if (!priced) {
        add("TRANSFER_PRICE_MISSING", "receipt", rc.id, `moves ${rc.product} from ${names.get(seller) ?? ix.settings.company_name} to ${names.get(buyer) ?? ix.settings.company_name} with no transfer price: at cost, no profit to the seller`,
          "Add a transfer price for the two companies", "source");
      }
    }
  }
  const invoices = ix.l("intercompany_invoices");
  if (!invoices.length) return;
  const closed = first(ix.l("closed_orders"), (x) => String(x.id));
  const shipments = new Set(ix.l("movements").filter((m) => m.type === "transfer_out" && !m.reversal_of
    && crossing(m.location, m.counterparty || receipts.get(m.reference)?.location || closed.get(m.reference)?.location)).map((m) => m.id));
  for (const inv of invoices) {
    ref("location", inv.ship_from, "intercompany_invoice", inv.id, "ship_from");
    ref("location", inv.ship_to, "intercompany_invoice", inv.id, "ship_to");
    for (const ln of list(inv.lines)) ref("product", ln.product, "intercompany_invoice", inv.id, "lines");
    if (inv.cancelled) continue;
    const gone = list(inv.lines).filter((ln) => !shipments.has(ln.movement)).map((ln) => ln.movement);
    if (gone.length) add("INTERCOMPANY_MISFIT", "intercompany_invoice", inv.id, `bills ${gone.slice(0, 5).join(", ")}, no shipment between two companies or registrations in the journal`, "Cancel the invoice and bill again", "lines");
    if (ix.locations.has(inv.ship_from) && ix.locations.has(inv.ship_to) && (entityOf(inv.ship_from) !== (inv.seller ?? "") || entityOf(inv.ship_to) !== (inv.buyer ?? ""))) {
      add("INTERCOMPANY_MISFIT", "intercompany_invoice", inv.id, "names a seller or buyer that the places no longer belong to", "Cancel the invoice and bill again", "seller");
    } else if (ix.locations.has(inv.ship_from) && !crossing(inv.ship_from, inv.ship_to)) {
      add("INTERCOMPANY_MISFIT", "intercompany_invoice", inv.id, "is between places of one registration: nothing to bill", "Cancel the invoice", "ship_to");
    }
  }
}

/** Duplicates are looked for in every record, also the unfinished ones. */
function duplicates(ds: Rec): Found[] {
  const out: Found[] = [];
  const add = (code: string, object_type: string, object_id: string, message: string, hint: string) =>
    out.push({ code, severity: RULE_TABLE[code][0], object_type, object_id, message, hint, field: null });
  const l = (k: string) => list(ds[k]);
  const twice = (rows: Rec[], k: (r: Rec) => string | null) => [...counts(rows.map(k).filter((x): x is string => x !== null))].filter(([, n]) => n > 1);
  const byId = (r: Rec) => (r.id ? String(r.id) : null);
  for (const [coll, type] of [["calendars", "calendar"], ["locations", "location"], ["products", "product"], ["resources", "resource"],
    ["production_sources", "production_source"], ["purchasing_sources", "purchasing_source"], ["lanes", "lane"], ["receipts", "receipt"],
    ["movements", "movement"], ["purchase_orders", "purchase_order"], ["inventory_docs", "inventory_doc"], ["mrp_groups", "mrp_group"],
    ["warehouse_tasks", "warehouse_task"], ["waves", "wave"], ["carriers", "carrier"], ["freight_orders", "freight_order"],
    ["third_party_orders", "third_party_order"], ["challans", "challan"], ["shipping_notices", "shipping_notice"], ["entities", "entity"],
    ["transfer_prices", "transfer_price"], ["intercompany_invoices", "intercompany_invoice"]]) {
    for (const [id, n] of twice(l(coll), byId)) add("DUP_ID", type, id, `${type} id '${id}' is used ${n} times`, "Ids must be unique per type");
  }
  for (const [id, n] of twice(list(ds.finance?.capacity_options), byId)) add("DUP_ID", "capacity_option", id, `capacity_option id '${id}' is used ${n} times`, "Ids must be unique per type");
  for (const [id, n] of twice(l("batches"), (b) => `${b.product}/${b.id}`)) add("DUP_ID", "batch", id, `batch ${id.split("/")[1]} of ${id.split("/")[0]} is kept ${n} times`, "A batch number is unique per product");
  for (const [coll, type] of [["storage_types", "storage_type"], ["bins", "bin"]]) {
    for (const [id, n] of twice(l(coll), (x) => `${x.location}/${x.id}`)) add("DUP_ID", type, id, `${words(type)} ${id.split("/")[1]} at ${id.split("/")[0]} is kept ${n} times`, "A code is unique per place");
  }
  for (const [id, n] of twice(l("putaway_rules"), (r) => `${r.location}/${r.product || "*"}`)) {
    add("DUP_ID", "putaway_rule", id, `${id.split("/")[1] === "*" ? "every other product" : id.split("/")[1]} has ${n} put-away rules at ${id.split("/")[0]}`, "Keep one rule per product");
  }
  for (const [id, n] of twice(l("vendors"), (v) => String(v.supplier))) add("DUP_ID", "vendor", id, `supplier '${id}' has ${n} purchasing records; the first is used`, "Keep one record per supplier");
  for (const [id, n] of twice(l("demand"), (d) => (d.kind === "sales_order" && d.id ? String(d.id) : null))) add("DUP_ID", "demand", id, `sales order '${id}' is used ${n} times`, "Give each sales order its own number");
  for (const [id, n] of twice(l("customer_prices"), (c) => `${c.customer}/${c.product}`)) add("DUP_ID", "customer_price", id, `${id.split("/")[1]} has ${n} prices for ${id.split("/")[0]}; the first is used`, "Keep one price per customer and product");
  for (const [id, n] of twice(l("budgets"), (b) => `${String(b.month).slice(0, 7)}/${b.product || b.family || "*"}`)) add("DUP_ID", "budget", id, `${id.split("/")[1]} has ${n} budgets for ${id.split("/")[0]}`, "Keep one budget per month and product, family or company");
  for (const [id, n] of twice(l("location_products"), (x) => `${x.location}/${x.product}`)) {
    add("DUP_LOCATION_PRODUCT", "location_product", id, `${id.split("/")[1]} at ${id.split("/")[0]} is maintained ${n} times; the first record is used`, "Keep exactly one planning record");
  }
  return out;
}

// ---------------- unfinished records ----------------------------------------------------------------------------------
// A company is built one record at a time. A transactional or sourcing record that cannot be planned yet (a lane with
// no transport mode, a demand row with no location) is left out, with the reason, and everything else keeps working.
// Places, products, calendars and settings are what everything points at: a broken one is not left out.

/** collection → [object type, how a person names it]. */
const LEFT_OUT: Record<string, [string, string]> = {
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

/** What a record needs beyond its fields' own shape before it can be planned: [field, reason]. */
const INCOMPLETE: Record<string, (r: Rec) => [string, string] | null> = {
  location_products: (r) => {
    const ss = r.safety_stock ?? {}, lot = r.lot_sizing ?? {};
    if (r.follow_up && r.follow_up === r.product) return ["follow_up", "a product cannot be its own follow-up"];
    if (r.follow_up && !r.discontinued_on) return ["discontinued_on", "a follow-up product needs the day the product is discontinued"];
    if (r.withdraw_from && r.withdraw_from === r.location) return ["withdraw_from", "withdrawal from another plant names another place"];
    if (r.mrp_type === "reorder_point" && r.reorder_point == null) return ["reorder_point", "reorder-point planning needs the reorder point"];
    if (lot.policy === "MIN_MAX" && r.max_stock == null) return ["max_stock", "min–max ordering needs the maximum stock"];
    if (ss.method === "fixed" && ss.qty == null) return ["safety_stock.qty", "a fixed safety stock needs its quantity"];
    if (ss.method === "days_of_supply" && !ss.days) return ["safety_stock.days", "safety stock in days of cover needs the number of days"];
    if (lot.policy === "FIXED" && lot.fixed_qty == null) return ["lot_sizing.fixed_qty", "fixed batches need a batch size (fixed qty)"];
    if (lot.policy === "POQ" && lot.periods == null) return ["lot_sizing.periods", "periodic ordering needs the number of periods each order covers"];
    if (lot.max_qty != null && lot.max_qty < (lot.min_qty ?? 0)) return ["lot_sizing.max_qty", "the maximum lot must be at least the minimum lot"];
    return null;
  },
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
    const seen: Rec[] = [];
    for (const c of list(r.components)) {
      if (c.product === r.product) return ["components", "a product cannot be its own component"];
      if (seen.some((x) => x.product === c.product && !((x.valid_to && c.valid_from > x.valid_to) || (c.valid_to && x.valid_from > c.valid_to)))) {
        return ["components", `${c.product} appears twice in the BOM for the same days — merge the lines`];
      }
      seen.push(c);
      if (compQty(c) <= 0) return ["components", "a part's quantity must be more than 0"];
    }
    return null;
  },
  movements: (r) => (OFF_BOOK.includes(r.type) ? (r.qty === 0 ? ["qty", "a stock change of 0 changes nothing"] : null)
    : r.qty > 0 ? null : ["qty", `a ${words(r.type)} movement needs a positive quantity`]),
};

/** The key the web client's tables use for a record (model/collections.ts keyOf). */
function clientKey(coll: string, r: Rec, i: number): string {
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
function ruleId(coll: string, r: Rec, i: number): string {
  if (coll === "overrides") return `${r.location}/${r.product}@${r.date}`;
  if (["history", "confirmations", "changeovers"].includes(coll)) return `#${i}`;
  if (coll === "demand") return String(r.id || `#${i}`);
  return clientKey(coll, r, i);
}

function recordName(coll: string, r: Rec, i: number): string {
  if (r.id) return String(r.id);
  if (coll === "vendors" && r.supplier) return String(r.supplier);
  if (coll === "customers" && r.customer) return String(r.customer);
  if (r.location || r.product) return `${r.location || "?"} / ${r.product || "?"}`;
  return `row ${i + 1}`;
}

const REF_FIELDS = ["location", "product", "supplier", "origin", "destination", "resource"];
const refWords = (field: string) => fieldWords(field.replace(/operations\[(\d+)\]/, (_m, n) => `operation ${n}`).split("."));

export interface Readable {
  /** The dataset without the unfinished records. */
  clean: Dataset;
  set_aside: SetAside[];
  /** What is wrong in the records everything points at (and so cannot be left out). */
  invalid: ShapeError[];
}

function prepare(raw: Rec): Readable & { found: ReturnType<typeof runRules> } {
  const work: Rec = { ...raw };
  const positions = new Map<string, number[]>();   // where each surviving record was in the caller's lists
  for (const coll of Object.keys(LEFT_OUT)) {
    if (!Array.isArray(work[coll])) continue;
    work[coll] = [...work[coll]];
    positions.set(coll, work[coll].map((_: unknown, i: number) => i));
  }
  const aside: SetAside[] = [];
  const drop = (marks: Map<string, Map<number, [string | null, string]>>) => {
    for (const [coll, rows] of marks) {
      const pos = positions.get(coll)!;
      for (const [i, [field, reason]] of rows) {
        const rec: Rec = isRecord(work[coll][i]) ? work[coll][i] : {};
        aside.push({ collection: coll, index: pos[i], object_type: LEFT_OUT[coll][0], object_id: clientKey(coll, rec, pos[i]), label: recordName(coll, rec, pos[i]), field, reason });
      }
      work[coll] = work[coll].filter((_: unknown, i: number) => !rows.has(i));
      positions.set(coll, pos.filter((_, i) => !rows.has(i)));
    }
  };
  const mark = (marks: Map<string, Map<number, [string | null, string]>>, coll: string, i: number, field: string | null, reason: string) => {
    const rows = marks.get(coll) ?? marks.set(coll, new Map()).get(coll)!;
    if (!rows.has(i)) rows.set(i, [field, reason]);
  };

  // 1. each record on its own
  const marks = new Map<string, Map<number, [string | null, string]>>();
  const invalid: ShapeError[] = [];
  for (const e of shapeErrors(work)) {
    const [coll, i] = e.loc;
    if (typeof coll !== "string" || !positions.has(coll) || typeof i !== "number") { invalid.push(e); continue; }
    const rec: unknown = work[coll][i];
    // a reference not chosen yet says more than whatever else fails because of it
    const empty = isRecord(rec) ? REF_FIELDS.find((f) => f in rec && String(rec[f] ?? "").trim() === "") : undefined;
    if (empty) mark(marks, coll, i, empty, `${fieldWords([empty])} is not filled in`);
    else mark(marks, coll, i, e.loc.slice(2).join(".") || null, e.msg);
  }
  for (const [coll, check] of Object.entries(INCOMPLETE)) {
    if (!positions.has(coll)) continue;
    (work[coll] as unknown[]).forEach((rec, i) => {
      if (marks.get(coll)?.has(i) || !isRecord(rec)) return;
      const empty = REF_FIELDS.find((f) => f in rec && String((rec as Rec)[f] ?? "").trim() === "");
      const bad: [string, string] | null = empty ? [empty, `${fieldWords([empty])} is not filled in`] : check(rec);
      if (bad) mark(marks, coll, i, ...bad);
    });
  }
  drop(marks);

  // 2. a reference left empty, or to a record that was itself left out. A reference to something that does not exist
  //    at all, or to the wrong kind of place, is a real inconsistency and stays an error.
  let found = runRules(work);
  for (let round = 0; round < 5; round++) {
    const next = new Map<string, Map<number, [string | null, string]>>();
    const collectionOf = new Map(Object.entries(LEFT_OUT).map(([coll, [type]]) => [type, coll]));
    for (const issue of found.issues) {
      const coll = collectionOf.get(issue.object_type);
      if (!coll || !positions.has(coll) || issue.missing === undefined) continue;
      const gone = aside.some((a) => a.object_id === issue.missing && a.object_type === issue.refKind);
      if (issue.missing !== "" && !gone) continue;
      (work[coll] as Rec[]).forEach((rec, i) => {
        if (ruleId(coll, rec, i) !== issue.object_id) return;
        const field = refWords(issue.field ?? "");
        mark(next, coll, i, issue.field ?? null, gone ? `${field} ${issue.missing} is itself left out` : `${field} is not filled in`);
      });
    }
    if (!next.size) break;
    drop(next);
    found = runRules(work);
  }
  return { clean: work as unknown as Dataset, set_aside: aside, invalid, found };
}

/** Read a posted dataset: unfinished records are set aside; anything else that can't be read is refused. */
export function lenient(raw: unknown): Readable {
  if (!isRecord(raw)) throw new DatasetRejected(shapeErrors(raw));
  const r = prepare(raw);
  if (r.invalid.length) throw new DatasetRejected(r.invalid);
  return r;
}

/** The dataset in a request body. "refuse": anything unreadable or unfinished is a 422. "keep": the data check, which
 *  lists the unfinished records itself. "drop": they are left out. */
export function readDataset(body: unknown, unfinished: "refuse" | "keep" | "drop"): Partial<Dataset> {
  const raw: unknown = isRecord(body) && "dataset" in body ? body.dataset : body;
  if (unfinished !== "refuse") {
    const read = lenient(raw);
    return (unfinished === "drop" ? read.clean : raw) as Partial<Dataset>;
  }
  const errors = shapeErrors(raw);
  if (errors.length) throw new DatasetRejected(errors.slice(0, 100));
  return raw as Partial<Dataset>;
}

export function validateDataset(ds: Dataset): ValidationResult {
  const raw = ds as unknown as Rec;
  const { found, set_aside, invalid, clean } = prepare(raw);
  const issues: Found[] = [
    ...invalid.map((e): Found => ({ code: "INVALID_VALUE", severity: "error", object_type: e.loc[0] === "settings" ? "settings" : String(e.loc[0]).replace(/s$/, ""), object_id: recordId(raw, e.loc), message: e.msg, hint: "Correct the value", field: e.loc.slice(2).join(".") || null })),
    ...set_aside.map((a): Found => ({ code: "SET_ASIDE", severity: "warning", object_type: a.object_type, object_id: a.object_id, message: `${LEFT_OUT[a.collection][1]} ${a.label} is left out of planning until it is fixed: ${a.reason}`, hint: "Fix it or delete it; it comes back into the plan as soon as it is complete", field: a.field })),
    ...duplicates(raw),
    ...found.issues,
  ];
  const rank = (i: Issue) => `${i.severity === "error" ? 0 : 1}\u0000${i.code}\u0000${i.object_type}\u0000${i.object_id}`;
  issues.sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0));
  return {
    issues: issues.map(({ missing: _m, refKind: _k, ...i }) => i),
    blocking: issues.some((i) => i.severity === "error"),
    set_aside,
    setup: checklist(clean as unknown as Rec, found, set_aside),
  };
}

function recordId(raw: Rec, loc: (string | number)[]): string {
  const rec = typeof loc[1] === "number" ? raw[loc[0]]?.[loc[1]] : undefined;
  return String(rec?.id ?? (typeof loc[1] === "number" ? `#${loc[1]}` : loc[0]));
}

// ---------------- what is still missing -------------------------------------------------------------------------------
// The rules answer "is anything wrong?". This answers "what haven't I done yet?", which they cannot: an empty company
// has nothing wrong with it and nothing to plan. One plain sentence each, with the screen that fixes it.

const TYPE_WORD: Record<string, [string, string]> = {
  plant: ["plant", "plants"], dc: ["distribution centre", "distribution centres"], warehouse: ["warehouse", "warehouses"],
  store: ["store", "stores"], supplier: ["supplier", "suppliers"], customer: ["customer", "customers"],
  subcontractor: ["subcontractor", "subcontractors"],
};
const plural = (n: number) => (n !== 1 ? "s" : "");

function checklist(ds: Rec, found: ReturnType<typeof runRules>, aside: SetAside[]): SetupItem[] {
  const out: SetupItem[] = [];
  const add = (step: string, status: SetupItem["status"], text: string, label?: string, route?: string[]) =>
    out.push({ step, status, text, action: label && route ? { label, route } : null });
  const { ix, graph } = found;
  const locations = ix.l("locations"), products = ix.l("products"), demand = ix.l("demand"), history = ix.l("history");
  const sources = ix.l("production_sources"), resources = ix.l("resources");
  const locName = (id: string) => ix.locations.get(id)?.name || id;
  const prodName = (id: string) => ix.products.get(id)?.name || id;

  const s = ix.settings;
  const n = s.default_lot_periods, unit = s.bucket;
  const cover = s.default_lot_policy === "L4L" ? "exactly what's needed" : n === 1 ? `a ${unit}'s need` : `${n} ${unit}s' need`;
  const name = String(s.company_name).trim();
  if (name === "" || name.toLowerCase() === "my company") {
    add("company", "check", "Name your company, and check its currency, planning start and working week.", "Open your company", ["setup", "company"]);
  } else {
    const d = new Date(at(s.planning_start));
    const date = `${d.toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" })} ${s.planning_start.slice(8, 10)} ${d.toLocaleDateString("en-US", { month: "short", timeZone: "UTC" })} ${d.getUTCFullYear()}`;
    add("company", "done", `${s.company_name}: ${s.currency}, planning from ${date}, each order covers ${cover}.`, "Open your company", ["setup", "company"]);
  }

  if (!locations.some((l) => STOCKING.includes(l.type))) {
    add("places", "todo", "Add the places where you make or keep stock: plants, warehouses, distribution centres or stores. Suppliers and customers come next.", "Add places", ["setup", "network"]);
  } else {
    const byType = [...counts(locations.map((l) => l.type as string))].map(([t, k]) => `${k} ${(TYPE_WORD[t] ?? [t, t])[k !== 1 ? 1 : 0]}`);
    add("places", "done", `${locations.length} place${plural(locations.length)}: ${byType.join(", ")}.`, "Open the network", ["setup", "network"]);
  }

  const sold = products.filter((p) => p.type === "FG");
  if (!products.length) add("products", "todo", "Add the products you sell, and the parts and materials they are made from.", "Add products", ["setup", "products"]);
  else if (!sold.length) add("products", "todo", "No product is marked as a finished good, so nothing is sold. Set the type of what you sell to “finished good”.", "Open products", ["setup", "products"]);
  else add("products", "done", `${products.length} product${plural(products.length)}, ${sold.length} of them sold.`, "Open products", ["setup", "products"]);

  const demanded = new Set<string>([...demand.filter((d) => d.qty > 0), ...history, ...ix.l("npi")].map((d) => d.product));
  const idle = sold.filter((p) => !demanded.has(p.id));
  if (sold.length && idle.length === sold.length) {
    add("demand", "todo", "Nothing to plan yet: no product has any demand. Enter the quantities you expect to sell (a demand plan), or upload sales history to forecast from.", "Add demand", ["demand"]);
  } else {
    for (const p of idle) add("demand", "check", `${prodName(p.id)} has no demand and no sales history, so the plan makes none of it.`, "Add demand", ["demand"]);
    if (sold.length && !idle.length) {
      const rows = demand.filter((d) => d.qty > 0).length;
      add("demand", "done", `Every sold product has demand (${rows} demand row${plural(rows)}${history.length ? `, ${history.length} rows of sales history` : ""}).`, "Open demand", ["demand"]);
    }
  }

  // supply: every place that needs a product must be able to get it
  const needed = new Map<string, string>();   // node → why it is needed
  for (const k of graph.nodes.keys()) needed.set(k, "");
  for (const ps of sources) {
    if (!ix.locations.has(ps.location)) continue;
    for (const need of needs(ix, ps)) {
      const k = key(need.location || ps.location, need.product);
      if (ix.products.has(need.product) && !needed.get(k)) needed.set(k, `a component of ${prodName(ps.product)}`);
    }
  }
  const coMade = new Set(sources.flatMap((ps) => list(ps.co_products).map((c) => key(ps.location, c.product))));
  let missing = 0;
  const unsupplied = new Set<string>();
  for (const [k, why] of needed) {
    const [loc, prod] = k.split("\u0000");
    const t = ix.type(loc);
    if (!t || t === "supplier" || t === "customer" || coMade.has(k)) continue;
    if ((graph.options.get(k) ?? supplyOptions(ix, loc, prod)).length) continue;
    missing++;
    unsupplied.add(prod);
    const stock: number = ix.lps.get(k)?.on_hand ?? 0;
    add("supply", "todo", `${prodName(prod)} at ${locName(loc)}${why ? ` (${why})` : ""} has no way to be supplied: it is not made there, bought for there, or shipped there${stock ? `, so only the ${num(stock)} on hand can be used.` : "."}`,
      "Set up how it is supplied", ["setup", "product", prod, loc]);
  }
  for (const p of sold) {
    // said already for the place that needs it
    if (demanded.has(p.id) && !unsupplied.has(p.id) && !sources.some((ps) => ps.product === p.id || list(ps.co_products).some((c) => c.product === p.id))
      && !ix.l("purchasing_sources").some((pu) => pu.product === p.id)) {
      missing++;
      add("supply", "todo", `${prodName(p.id)} is neither made nor bought anywhere.`, "Set up how it is supplied", ["setup", "product", p.id]);
    }
  }
  // a loop stops planning, so this step must not say done
  for (const cyc of graph.cycles) {
    missing++;
    const path = cyc.map((c) => `${prodName(c.prod)} at ${locName(c.loc)}`).join(" → ");
    add("supply", "todo", `Supply goes round in a circle (${path}), so nothing can be planned there. Remove the reverse route or limit the products the route carries.`,
      "Fix the route", ["setup", "product", cyc[0].prod, cyc[0].loc]);
  }
  if (!missing && needed.size) add("supply", "done", "Every product can reach every place that needs it.", "Open the network", ["setup", "network"]);

  for (const ps of sources) {
    if (!ix.locations.has(ps.location) || !ix.products.has(ps.product)) continue;
    const what = `${prodName(ps.product)} at ${locName(ps.location)}`;
    const route = ["setup", "product", ps.product, ps.location];
    if (!list(ps.components).length) add("making", "info", `${what} is made from nothing: it has no bill of material, so no parts are planned for it.`, "Open how it is made", route);
    if (!list(ps.operations).length) {
      const days: number | undefined = ps.fixed_lead_time_workdays ?? ps.lead_time_days;
      add("making", days == null ? "check" : "info", `${what} has no routing: no machine time is planned for it${days == null ? ", and it takes no time to make." : `, and it takes ${num(days)} working days.`}`, "Add a routing", route);
    }
  }
  if (sources.length && !resources.length && locations.some((l) => l.type === "plant")) {
    add("making", "check", "No machines, lines or crews are defined, so capacity is not checked.", "Add a resource", ["data", "resources"]);
  }
  if (sources.length && !out.some((i) => i.step === "making" && (i.status === "check" || i.status === "todo"))) {
    add("making", "done", `${sources.length} way${plural(sources.length)} of making products, on ${resources.length} resource${plural(resources.length)}.`, "Open production sources", ["data", "production_sources"]);
  }

  if (locations.length && !ix.l("location_products").some((lp) => lp.on_hand > 0) && !ix.l("movements").length) {
    add("stock", "info", "No stock on hand is entered anywhere, so the plan assumes every place starts empty.", "Count stock on hand", ["execution", "count"]);
  }

  const unpriced = sold.filter((p) => p.price == null && demanded.has(p.id));
  if (unpriced.length) {
    const names = unpriced.slice(0, 4).map((p) => prodName(p.id)).join(", ") + (unpriced.length > 4 ? ` and ${unpriced.length - 4} more` : "");
    const one = unpriced.length === 1;
    add("prices", "info", `${names} ${one ? "has" : "have"} no selling price, so revenue and margin leave ${one ? "it" : "them"} out.`, "Enter prices", ["setup", "products"]);
  }

  for (const a of aside) {
    add("unfinished", "check", `${LEFT_OUT[a.collection][1]} ${a.label} is left out until it is finished: ${a.reason}.`, "Finish it", ["data", a.collection, a.object_id.replace("/", "|")]);
  }
  return out;
}
