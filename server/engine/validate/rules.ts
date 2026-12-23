// The checks on a company's records.
import { readDays } from "../money.ts";
import type { Issue } from "../../types.ts";
import { type Rec, type Index, index, plus, words, STOCKING, list, at, DAY, iso, key, push, first, num, counts, EPS } from "./lookup.ts";
import { buildGraph, carries, leadTimeDays } from "./network.ts";
import { RULE_TABLE } from "./ruleTable.ts";
import { journalRules, warehouseRules, transportRules, outsideRules, intercompanyRules } from "./areas.ts";

const OPTIONAL_REFS = new Set(["default_calendar", "calendar", "entity", "payment_terms", "mrp_group", "follow_up", "planning_material",
  "counterparty", "ship_from", "labor_resource"]);

// ---------------- the rules -------------------------------------------------------------------------------------------
export type Found = Issue & { missing?: string; refKind?: string };

export function runRules(ds: Rec): { issues: Found[]; ix: Index; graph: ReturnType<typeof buildGraph> } {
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

/** Duplicates are looked for in every record, also the unfinished ones. */
export function duplicates(ds: Rec): Found[] {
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
