// The checks of one area each: goods movements, warehouse, transport, outside work, group companies.
import { balances, knownReferences } from "../journal.ts";
import { isRework, reworkBatches } from "../rework.ts";
import { batchBalances, lotsAt } from "../stocklots.ts";
import type { Dataset } from "../../types.ts";
import { type Index, first, key, EPS, num, STOCKING, words, list, plus, isDate } from "./lookup.ts";

type Add = (code: string, type: string, id: unknown, message: string, hint?: string, field?: string | null) => void;
type Ref = (kind: string, value: unknown, type: string, id: unknown, field: string) => boolean;
type Place = (v: unknown, allowed: string[], type: string, id: unknown, field: string, what: string) => void;

export function journalRules(ix: Index, add: Add): void {
  const movements = ix.l("movements");
  const asOf: string = ix.settings.planning_start, ds = ix.ds as Dataset;
  const batches = first(ix.l("batches"), (b) => key(b.product, b.id));
  for (const [k, b] of balances(ds)) {
    const [location, product] = k.split("\u0001"), id = `${location}/${product}`, onHand: number = ix.lps.get(key(location, product))?.on_hand ?? 0;
    if (b.journal !== null && Math.abs(b.journal - onHand) > EPS) {
      add("STOCK_NOT_SYNCED", "location_product", id, `On-hand ${num(onHand)}, but the opening stock and every movement since come to ${num(b.journal)}`, "Count it: the difference is posted and the two agree again", "on_hand");
    }
    if (b.negative_on) add("NEGATIVE_STOCK", "location_product", id, `Stock goes negative on ${b.negative_on}`, "A receipt is missing or posted late; post it, or a count adjustment");
  }
  if (batches.size && movements.length) {
    const lots = batchBalances(ds);
    for (const lp of ix.lps.values()) {
      const expired = lotsAt(ds, lp.location, lp.product, asOf, lots).filter((l) => l.expired && l.stock_type !== "blocked").reduce((t, l) => t + l.qty, 0);
      if (expired > EPS) add("STOCK_EXPIRED", "location_product", `${lp.location}/${lp.product}`, `${num(expired)} in batches past their expiry date: not planned, promised or shipped`, "Scrap them (Execution → Stock), or block them while you decide");
    }
  }
  for (const r of ds.receipts ?? []) {
    if (isRework(r) && r.qty > EPS && (ds.batches ?? []).some((b) => b.product === r.product && b.expires_on) && !reworkBatches(ds, r)) add("REWORK_BATCH", "receipt", r.id, `Doesn't say which batch of ${r.product} is being reworked, so the plan takes its goods for fresh ones`, "Give it the batch: rework makes nothing younger", "batch");
  }
  if (!movements.length) return;
  const known = new Set(movements.map((m) => m.id));
  const orderIds = knownReferences(ds);
  for (const m of movements) {
    if (m.reversal_of && !known.has(m.reversal_of)) add("REVERSAL_UNKNOWN", "movement", m.id, `Takes back ${m.reversal_of}, which is not in the journal`, "Fix the movement it reverses", "reversal_of");
    if (m.batch && !batches.has(key(m.product, m.batch))) add("BATCH_UNKNOWN", "movement", m.id, `Batch ${m.batch} of ${m.product} has no batch record: its expiry date is not known`, "Add the batch with its expiry date", "batch");
    if (ix.products.get(m.product)?.serial_numbers && !["adjustment", "status"].includes(m.type) && Array.isArray(m.serials) && m.serials.length) {
      const expected = Math.round(Math.abs(m.qty));
      const unique = new Set(m.serials.map(String)).size;
      if (m.serials.length !== expected) {
        add("SERIALS_COUNT", "movement", m.id, `${m.serials.length} serial numbers for ${num(m.qty)} units`, "Give one serial number per unit", "serials");
      } else if (unique !== m.serials.length) {
        add("SERIALS_COUNT", "movement", m.id, `${m.serials.length - unique} duplicate serial number${m.serials.length - unique === 1 ? "" : "s"} on movement ${m.id}`, "Give each unit its own unique serial number", "serials");
      }
    }
    if (m.reference && !orderIds.has(m.reference)) add("MOVEMENT_REF_UNKNOWN", "movement", m.id, "The reference matches no order, return, inspection or count here", "Fix the reference, or leave it empty for an unplanned movement", "reference");
  }
}

/** Planning never reads the warehouse records, so what does not fit together is a warning. */
export function warehouseRules(ix: Index, add: Add, ref: Ref): void {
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
    for (const st of Array.isArray(r.storage_types) ? r.storage_types : []) {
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
    for (const f of ["from_bin", "to_bin", "bin"]) {
      if (m[f] && !bins.has(key(m.location, m[f]))) add("WH_MISFIT", "movement", m.id, `${words(f)} ${m[f]} is not a bin at ${m.location}: its stock is shown there all the same`, "Create the bin again, or move the stock out of it", f);
    }
  }
}

export function transportRules(ix: Index, add: Add): void {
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
    const dels = Array.isArray(f.deliveries) ? f.deliveries : [];
    const trs = Array.isArray(f.transfers) ? f.transfers : [];
    if (f.deliveries != null && !Array.isArray(f.deliveries)) add("INVALID_VALUE", "freight_order", f.id, "deliveries must be a list", "Correct the value", "deliveries");
    if (f.transfers != null && !Array.isArray(f.transfers)) add("INVALID_VALUE", "freight_order", f.id, "transfers must be a list", "Correct the value", "transfers");
    const gone = [...dels.filter((x: string) => !deliveries.has(x)), ...trs.filter((x: string) => !transfers.has(x))];
    if (gone.length) add("TM_MISFIT", "freight_order", f.id, `carries ${gone.slice(0, 5).join(", ")}, no longer open`, "Cancel it and plan the load again", "deliveries");
  }
}

/** Third-party orders, shipping notices and job-work challans. */
export function outsideRules(ix: Index, add: Add, ref: Ref, place: Place): void {
  for (const t of ix.l("third_party_orders")) {
    place(t.customer, ["customer"], "third_party_order", t.id, "customer", "a third-party order is for a customer");
    place(t.supplier, ["supplier"], "third_party_order", t.id, "supplier", "a supplier ships a third-party order");
    ref("product", t.product, "third_party_order", t.id, "product");
    const shipped: number = t.shipped ?? list(t.shipments).reduce((a, x) => a + (x.reversed_on ? 0 : x.qty ?? 0), 0);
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
    const gone = list(ch.lines).flatMap((ln) => (Array.isArray(ln.movements) ? ln.movements : []).filter((m: string) => !journal.has(m)));
    if (gone.length) add("OUTSIDE_MISFIT", "challan", ch.id, `sent its parts with ${gone.slice(0, 5).join(", ")}, not in the journal`, "Post the issue again, or cancel the challan", "lines");
    if (!isDate(ch.sent_on)) {
      add("INVALID_VALUE", "challan", ch.id, "sent_on is not a date (write it as YYYY-MM-DD, e.g. 2026-10-05)", "Correct the value", "sent_on");
      continue;
    }
    const returned = new Map<string, number>();
    for (const r of list(ch.returns)) {
      if (r.used && typeof r.used === "object") {
        for (const [p, q] of Object.entries(r.used)) {
          if (typeof q === "number" && Number.isFinite(q)) returned.set(p, (returned.get(p) ?? 0) + q);
        }
      }
      if (r.kind !== "processed" && r.product && typeof r.qty === "number" && Number.isFinite(r.qty)) {
        returned.set(r.product, (returned.get(r.product) ?? 0) + r.qty);
      }
    }
    const late: string[] = [];
    for (const ln of list(ch.lines)) {
      const days = ln.capital_goods ? ix.ds.job_work?.capital_goods_days ?? 1095 : ix.ds.job_work?.inputs_days ?? 365;
      const avail = returned.get(ln.product) ?? 0;
      const usedHere = Math.min(ln.qty, avail);
      returned.set(ln.product, avail - usedHere);
      if (ln.qty - usedHere > EPS && Number.isFinite(days) && plus(ch.sent_on, days) < today) late.push(ln.product);
    }
    const uniqueLate = [...new Set(late)];
    if (uniqueLate.length) {
      add("JOBWORK_DUE", "challan", ch.id, `${uniqueLate.slice(0, 5).join(", ")} still at ${ch.job_worker} past the limit: they count as supplied on the day they were sent`,
        "Get them back, or pay the tax on them and write them off", "lines");
    }
  }
}

export function intercompanyRules(ix: Index, add: Add, ref: Ref): void {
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
