/**
 * Operational Execution Engines (100% aligned to OpenAPI Dataset schema):
 *  - Inventory Valuation Ledger (Moving Average & Standard Cost, PPV, Group Elimination)
 *  - Warehouse Management (Bin Stock, Put-Away Rules, Min-Max Refill, FEFO/FIFO Waves & Picking)
 *  - Transportation Management (FFD Weight/Volume Load Building, Carrier Rate Shopping, Tender/Settle)
 *  - Outside Work (GST Section 143 Job-Work Challans, ITC-04, Deemed Supply, Third-Party Drop-Ship)
 *  - Intercompany Consolidation & Transfer Pricing (Entity vs Group Books, Unrealized Profit Elimination)
 */
import type {
  Dataset,
  IntercompanyView,
  OutsideView,
  TransportView,
  ValuationView,
  WarehouseView,
} from "../types.ts";
import { addDays, diffDays, sellingPriceOf, toCompanyCurrency, unitValueOf } from "./core.ts";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const round4 = (n: number) => Math.round((n + Number.EPSILON) * 10000) / 10000;

function cloneDs(ds: Dataset): Dataset {
  return JSON.parse(JSON.stringify(ds)) as Dataset;
}

function nextId(prefix: string, existing: string[]): string {
  let max = 0;
  const re = new RegExp(`^${prefix}-?(\\d+)$`, "i");
  for (const id of existing) {
    const m = id.match(re);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}-${String(max + 1).padStart(4, "0")}`;
}

function prodName(ds: Dataset, id: string): string {
  return (ds.products ?? []).find((p) => p.id === id)?.name || id;
}

function locName(ds: Dataset, id: string): string {
  return (ds.locations ?? []).find((l) => l.id === id)?.name || id;
}

function laneLeadDays(lane: NonNullable<Dataset["lanes"]>[number]): number {
  const defMode = lane.modes?.find((m) => m.default) ?? lane.modes?.[0];
  return defMode?.transit_days ?? 2;
}

function laneTransportCost(lane: NonNullable<Dataset["lanes"]>[number]): { fixed: number; perUnit: number; mode: string } {
  const defMode = lane.modes?.find((m) => m.default) ?? lane.modes?.[0];
  return {
    fixed: Number((defMode as Record<string, unknown> | undefined)?.fixed_cost ?? 0),
    perUnit: Number((defMode as Record<string, unknown> | undefined)?.cost_per_unit ?? 0),
    mode: defMode?.mode ?? "truck_ftl",
  };
}

function bomComponentsFor(ds: Dataset, product: string, location?: string): { product: string; qty: number; scrap: number }[] {
  const ps = (ds.production_sources ?? []).find((p) => p.product === product && (!location || p.location === location))
    ?? (ds.production_sources ?? []).find((p) => p.product === product);
  if (!ps) return [];
  const outQty = Math.max(1e-9, ps.output_qty ?? 1);
  return (ps.components ?? []).map((c) => ({
    product: c.product,
    qty: c.qty / outQty,
    scrap: c.scrap ?? 0,
  }));
}

// ====================================================================================================
// 1. INVENTORY VALUATION LEDGER (/api/valuation)
// ====================================================================================================
interface ValBucket {
  qty: number;
  value: number;
  price: number;
  standard: number;
  control: "moving_average" | "standard";
  changes: number;
}

function entityOfLocation(ds: Dataset, locId: string): string {
  const loc = (ds.locations ?? []).find((l) => l.id === locId) as Record<string, unknown> | undefined;
  return String(loc?.entity ?? "");
}

function resolveTransferPrice(
  ds: Dataset,
  seller: string,
  buyer: string,
  location: string,
  product: string,
  unitCost: number,
  date: string,
): { price: number; basis: string } {
  const rules = ((ds as unknown as Record<string, unknown>).transfer_prices as Record<string, unknown>[] | undefined) ?? [];
  const candidates = rules
    .filter((r) => {
      if (r.seller && r.seller !== seller) return false;
      if (r.buyer && r.buyer !== buyer) return false;
      if (r.product && r.product !== product) return false;
      if (r.valid_from && String(r.valid_from) > date) return false;
      if (r.valid_to && String(r.valid_to) < date) return false;
      return true;
    })
    .sort((a, b) => {
      const score = (x: Record<string, unknown>) => (x.product ? 4 : 0) + (x.seller ? 2 : 0) + (x.buyer ? 1 : 0);
      return score(b) - score(a);
    });
  const rule = candidates[0];
  if (!rule) return { price: round4(unitCost), basis: "at cost" };
  const method = String(rule.method ?? "fixed");
  if (method === "fixed" && typeof rule.price === "number") {
    return { price: round4(rule.price), basis: "fixed price" };
  }
  if (method === "cost_plus") {
    const markup = Number(rule.markup ?? rule.pct ?? 0);
    return { price: round4(unitCost * (1 + markup)), basis: `cost + ${round2(markup * 100)}%` };
  }
  if (method === "resale_minus") {
    const sp = sellingPriceOf(ds, location, product) ?? unitCost;
    const margin = Number(rule.margin ?? rule.pct ?? 0);
    return { price: round4(Math.max(0, sp * (1 - margin))), basis: `selling − ${round2(margin * 100)}%` };
  }
  return { price: round4(unitCost), basis: "at cost" };
}

export function runValuationEngine(ds: Dataset, books: "entity" | "group" = "entity"): ValuationView {
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const currency = ds.settings?.currency ?? "INR";
  const execControl = (ds.execution as unknown as Record<string, unknown> | undefined)?.price_control;
  const settingsControl = (ds.settings as unknown as Record<string, unknown> | undefined)?.valuation_control;
  const rawControl = execControl ?? settingsControl;
  const defaultControl = (rawControl === "standard" ? "standard" : "moving_average") as "moving_average" | "standard";

  const state = new Map<string, ValBucket>();
  const keyOf = (loc: string, prod: string) => `${loc}|${prod}`;

  const getBucket = (loc: string, prod: string): ValBucket => {
    const k = keyOf(loc, prod);
    let b = state.get(k);
    if (!b) {
      const p = (ds.products ?? []).find((x) => x.id === prod) as unknown as Record<string, unknown> | undefined;
      const lp = (ds.location_products ?? []).find((x) => x.location === loc && x.product === prod);
      const control = (p?.price_control === "standard" || p?.price_control === "moving_average"
        ? p.price_control
        : defaultControl) as "moving_average" | "standard";
      const uv = unitValueOf(ds, loc, prod).value;
      const initQty = lp?.on_hand ?? 0;
      b = {
        qty: initQty,
        value: round2(initQty * uv),
        price: uv,
        standard: uv,
        control,
        changes: 0,
      };
      state.set(k, b);
    }
    return b;
  };

  for (const lp of ds.location_products ?? []) {
    getBucket(lp.location, lp.product);
  }

  const sortedMovs = [...(ds.movements ?? [])].sort((a, b) => a.date.localeCompare(b.date) || (a.id ?? "").localeCompare(b.id ?? ""));
  const signedDelta = (m: NonNullable<Dataset["movements"]>[number]): number => {
    const q = m.qty ?? 0;
    const t = String(m.type);
    if (["receipt", "production_receipt", "transfer_in", "return_from_customer", "opening"].includes(t)) return Math.abs(q);
    if (["issue", "production_issue", "sale", "transfer_out", "scrap", "return_to_supplier"].includes(t)) return -Math.abs(q);
    if (t === "adjustment" || t === "return") return q;
    return 0;
  };

  const netDeltaByNode = new Map<string, number>();
  for (const m of sortedMovs) {
    if (!m.location || !m.product) continue;
    const rec = m as unknown as Record<string, unknown>;
    if (rec.from_bin || rec.to_bin) {
      // Pure intra-warehouse bin moves never change location valuation
      if (String(m.type) === "status" || String(m.type) === "bin_move") continue;
    }
    const k = keyOf(m.location, m.product);
    getBucket(m.location, m.product);
    netDeltaByNode.set(k, round4((netDeltaByNode.get(k) ?? 0) + signedDelta(m)));
  }
  for (const [k, totalDelta] of netDeltaByNode) {
    const b = state.get(k)!;
    b.qty = Math.max(0, round4(b.qty - totalDelta));
    b.value = round2(b.qty * b.price);
  }

  const entries: ValuationView["entries"] = [];
  const differences: ValuationView["differences"] = [];
  let costOfSales = 0;
  let countDifferences = 0;
  let scrapped = 0;
  let intercompanySales = 0;
  let intercompanyCost = 0;
  let inTransit = 0;
  const transitCostByOrder = new Map<string, { qty: number; unitCost: number; entityPrice: number; fromEntity: string }>();
  const grCostByOrderProd = new Map<string, { location: string; qty: number; value: number }>();

  for (const m of sortedMovs) {
    if (!m.location || !m.product) continue;
    const t = String(m.type);
    if (t === "status" || t === "bin_move") continue;
    const b = getBucket(m.location, m.product);
    const d = signedDelta(m);
    if (Math.abs(d) < 1e-9) continue;
    const priceBefore = b.price;
    const rec = m as unknown as Record<string, unknown>;
    const docUnitCost = typeof rec.unit_cost === "number" && rec.unit_cost > 0 ? rec.unit_cost : b.price;
    const refId = (rec.reference ?? rec.order ?? m.id ?? null) as string | null;
    let amount = 0;

    if (d > 0) {
      let incomingUnit = docUnitCost;
      if ((t === "receipt" || t === "transfer_in") && refId && transitCostByOrder.has(refId)) {
        const tr = transitCostByOrder.get(refId)!;
        const toEnt = entityOfLocation(ds, m.location);
        const crossEntity = tr.fromEntity !== toEnt;
        incomingUnit = books === "group" || !crossEntity ? tr.unitCost : tr.entityPrice;
        tr.qty = Math.max(0, round4(tr.qty - d));
      }
      if (t === "receipt" && refId) {
        const gk = `${refId}|${m.product}`;
        const prevGr = grCostByOrderProd.get(gk) ?? { location: m.location, qty: 0, value: 0 };
        prevGr.qty = round4(prevGr.qty + d);
        prevGr.value = round2(prevGr.value + d * incomingUnit);
        grCostByOrderProd.set(gk, prevGr);
      }
      if (b.control === "standard") {
        amount = round2(d * b.standard);
        const diff = round2(d * (incomingUnit - b.standard));
        if (Math.abs(diff) > 0.005) {
          differences.push({
            date: m.date,
            location: m.location,
            product: m.product,
            reference: refId,
            amount: diff,
            why: `Receipt price (${round2(incomingUnit)}) vs standard (${round2(b.standard)})`,
          });
        }
        b.qty = round4(b.qty + d);
        b.value = round2(b.qty * b.standard);
        b.price = b.standard;
      } else {
        amount = round2(d * incomingUnit);
        b.qty = round4(b.qty + d);
        b.value = round2(b.value + amount);
        b.price = b.qty > 1e-9 ? round4(b.value / b.qty) : incomingUnit;
        if (Math.abs(b.price - priceBefore) > 1e-4) b.changes += 1;
      }
    } else {
      const outQty = Math.abs(d);
      const unitOut = b.control === "standard" ? b.standard : b.price;
      amount = round2(-outQty * unitOut);
      b.qty = Math.max(0, round4(b.qty - outQty));
      b.value = round2(b.qty * (b.control === "standard" ? b.standard : b.price));

      if (t === "sale") costOfSales = round2(costOfSales + outQty * unitOut);
      if (t === "scrap") scrapped = round2(scrapped + outQty * unitOut);
      if (t === "adjustment") countDifferences = round2(countDifferences + amount);
      if (t === "transfer_out" && refId) {
        const rc = (ds.receipts ?? []).find((r) => r.id === refId);
        const fromEnt = entityOfLocation(ds, m.location);
        const toEnt = rc ? entityOfLocation(ds, rc.location) : fromEnt;
        const tp = fromEnt !== toEnt ? resolveTransferPrice(ds, fromEnt, toEnt, rc?.location ?? m.location, m.product, unitOut, m.date) : { price: unitOut, basis: "at cost" };
        transitCostByOrder.set(refId, { qty: outQty, unitCost: unitOut, entityPrice: tp.price, fromEntity: fromEnt });
        if (fromEnt !== toEnt) {
          intercompanySales = round2(intercompanySales + outQty * tp.price);
          intercompanyCost = round2(intercompanyCost + outQty * unitOut);
        }
      }
    }

    if (t === "adjustment" && d > 0) {
      countDifferences = round2(countDifferences + amount);
    }

    entries.push({
      date: m.date,
      location: m.location,
      product: m.product,
      what: t.replace(/_/g, " "),
      reference: refId,
      qty: d,
      amount,
      price_before: round4(priceBefore),
      price_after: round4(b.price),
    });
  }

  // SAP MIRO Invoice Verification price variance:
  // - Standard price (S): full (invoice - GR) variance posts to Price Difference (PRD)
  // - Moving Average Price (V): stock-covered portion revalues inventory & MAP; uncovered stock-shortage portion posts to PRD
  for (const si of ds.supplier_invoices ?? []) {
    if (si.cancelled) continue;
    const isCredit = si.kind === "credit_memo" || si.kind === "subsequent_credit";
    const sign = isCredit ? -1 : 1;
    const cur = si.currency || currency;
    for (const ln of si.lines ?? []) {
      const invQty = Math.abs(ln.qty ?? 0);
      if (invQty <= 1e-9 || !ln.product) continue;
      const gk = `${ln.order}|${ln.product}`;
      const gr = grCostByOrderProd.get(gk);
      const rc = (ds.receipts ?? []).find((r) => r.id === ln.order && r.product === ln.product);
      const grLoc = gr?.location ?? rc?.location;
      if (!grLoc) continue;
      const grUnitPrice =
        gr && gr.qty > 1e-9
          ? gr.value / gr.qty
          : rc && (rc as { unit_cost?: number }).unit_cost != null
            ? (rc as { unit_cost?: number }).unit_cost!
            : null;
      if (grUnitPrice == null) continue;
      const invUnitPrice = toCompanyCurrency(ds, ln.price, cur);
      const totalVar = round2(sign * invQty * (invUnitPrice - grUnitPrice));
      if (Math.abs(totalVar) <= 0.005) continue;
      const b = getBucket(grLoc, ln.product);
      if (b.control === "standard") {
        differences.push({
          date: si.date,
          location: grLoc,
          product: ln.product,
          reference: si.id,
          amount: totalVar,
          why: `Invoice price (${round2(invUnitPrice)}) vs GR price (${round2(grUnitPrice)}) — standard price PRD`,
        });
      } else {
        const coverageRatio = Math.min(1, Math.max(0, b.qty / invQty));
        const toStock = round2(totalVar * coverageRatio);
        const toPrd = round2(totalVar - toStock);
        if (Math.abs(toStock) > 0.005) {
          const priceBefore = b.price;
          b.value = round2(b.value + toStock);
          b.price = b.qty > 1e-9 ? round4(b.value / b.qty) : b.price;
          if (Math.abs(b.price - priceBefore) > 1e-4) b.changes += 1;
          entries.push({
            date: si.date,
            location: grLoc,
            product: ln.product,
            what: "invoice variance",
            reference: si.id,
            qty: 0,
            amount: toStock,
            price_before: round4(priceBefore),
            price_after: round4(b.price),
          });
        }
        if (Math.abs(toPrd) > 0.005) {
          differences.push({
            date: si.date,
            location: grLoc,
            product: ln.product,
            reference: si.id,
            amount: toPrd,
            why: `Invoice price (${round2(invUnitPrice)}) vs GR (${round2(grUnitPrice)}) — stock-shortage PRD`,
          });
        }
      }
    }
  }

  for (const tr of transitCostByOrder.values()) {
    if (tr.qty > 1e-6) {
      inTransit = round2(inTransit + tr.qty * (books === "group" ? tr.unitCost : tr.entityPrice));
    }
  }

  const entityMap = new Map<string, string>();
  entityMap.set("", ds.settings?.company_name ?? "Entity");
  for (const e of ((ds as unknown as Record<string, unknown>).entities as { id: string; name?: string }[] | undefined) ?? []) {
    entityMap.set(e.id, e.name || e.id);
  }

  const rows: ValuationView["rows"] = (ds.location_products ?? []).map((lp) => {
    const b = getBucket(lp.location, lp.product);
    const entId = entityOfLocation(ds, lp.location);
    return {
      location: lp.location,
      entity: entityMap.get(entId) ?? (entId || ds.settings?.company_name || "Entity"),
      product: lp.product,
      control: b.control,
      qty: b.qty,
      value: round2(b.value),
      price: round4(b.price),
      standard: round4(b.standard),
      changes: b.changes,
    };
  });

  const totalValue = round2(rows.reduce((s, r) => s + r.value, 0));
  const totalDiffs = round2(differences.reduce((s, d) => s + d.amount, 0));

  return {
    as_of: start,
    currency,
    control: defaultControl,
    rows,
    entries: entries.reverse(),
    differences: differences.reverse(),
    total_value: totalValue,
    total_differences: totalDiffs,
    cost_of_sales: round2(costOfSales),
    count_differences: round2(countDifferences),
    scrapped: round2(scrapped),
    books,
    intercompany_sales: round2(intercompanySales),
    intercompany_cost: round2(intercompanyCost),
    in_transit: round2(inTransit),
    notes: books === "group" && intercompanySales > 0
      ? [`Group books eliminate ${round2(intercompanySales - intercompanyCost)} ${currency} of inter-company transfer markup.`]
      : [],
  };
}

// ====================================================================================================
// 2. WAREHOUSE MANAGEMENT (EWM: Bins, Put-away, Refill, Waves, Picking)
// ====================================================================================================
type StockKind = "unrestricted" | "quality" | "blocked";

interface BinStockEntry {
  bin: string;
  product: string;
  batch: string | null;
  stock_type: StockKind;
  qty: number;
  since: string | null;
  expires_on: string | null;
}

function asStockKind(v: unknown): StockKind {
  return v === "quality" || v === "blocked" ? v : "unrestricted";
}

function computeBinBalances(ds: Dataset, location: string): {
  entries: Map<string, BinStockEntry>;
  byBin: Map<string, BinStockEntry[]>;
  byProductQty: Map<string, number>;
} {
  const entries = new Map<string, BinStockEntry>();
  const lotExpiry = new Map<string, string | null>();
  for (const b of (ds.batches ?? []) as unknown as Record<string, unknown>[]) {
    if (b.id) lotExpiry.set(String(b.id), (b.expires_on as string) ?? null);
  }
  const add = (bin: string, product: string, batch: string | null, stockType: StockKind, delta: number, date: string) => {
    const k = `${bin}|${product}|${batch ?? ""}|${stockType}`;
    const cur = entries.get(k);
    if (!cur) {
      if (delta <= 1e-9) return;
      entries.set(k, {
        bin,
        product,
        batch,
        stock_type: stockType,
        qty: round4(delta),
        since: date,
        expires_on: batch ? (lotExpiry.get(batch) ?? null) : null,
      });
    } else {
      cur.qty = round4(cur.qty + delta);
      if (cur.qty <= 1e-9) entries.delete(k);
    }
  };

  for (const m of (ds.movements ?? []) as unknown as Record<string, unknown>[]) {
    if (m.location !== location) continue;
    const qty = Math.abs(Number(m.qty ?? 0));
    if (qty <= 1e-9) continue;
    const prod = String(m.product ?? "");
    const batch = (m.batch as string | null) ?? null;
    const st = asStockKind(m.stock_type);
    const dt = String(m.date ?? ds.settings?.planning_start ?? "");
    if (m.from_bin) add(String(m.from_bin), prod, batch, st, -qty, dt);
    if (m.to_bin) add(String(m.to_bin), prod, batch, st, qty, dt);
  }

  const byBin = new Map<string, BinStockEntry[]>();
  const byProductQty = new Map<string, number>();
  for (const e of entries.values()) {
    const list = byBin.get(e.bin) ?? [];
    list.push(e);
    byBin.set(e.bin, list);
    byProductQty.set(e.product, round4((byProductQty.get(e.product) ?? 0) + e.qty));
  }
  return { entries, byBin, byProductQty };
}

export function runWarehouseEngine(ds: Dataset, location: string): WarehouseView {
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const loc = location || (ds.bins ?? [])[0]?.location || "";
  const { byBin, byProductQty } = computeBinBalances(ds, loc);

  const bins: WarehouseView["bins"] = [];
  const locBins = (ds.bins ?? []).filter((b) => !loc || b.location === loc).sort((a, b) => (a.walk ?? 0) - (b.walk ?? 0) || a.id.localeCompare(b.id));
  for (const b of locBins) {
    const held = byBin.get(b.id) ?? [];
    const totalBinQty = held.reduce((s, x) => s + x.qty, 0);
    const maxQty = (b as unknown as Record<string, unknown>).max_qty as number | undefined;
    const fill = maxQty && maxQty > 0 ? round4(Math.min(1, totalBinQty / maxQty)) : null;
    if (held.length === 0) {
      bins.push({
        bin: b.id,
        storage_type: b.storage_type,
        walk: b.walk ?? 0,
        product: null,
        batch: null,
        stock_type: null,
        qty: 0,
        since: null,
        expires_on: null,
        fill,
        blocked: b.blocked ?? false,
        fixed_for: b.product ?? null,
      });
    } else {
      for (const h of held) {
        bins.push({
          bin: b.id,
          storage_type: b.storage_type,
          walk: b.walk ?? 0,
          product: h.product,
          batch: h.batch,
          stock_type: h.stock_type,
          qty: h.qty,
          since: h.since,
          expires_on: h.expires_on,
          fill,
          blocked: b.blocked ?? false,
          fixed_for: b.product ?? null,
        });
      }
    }
  }

  const openPutawayByProd = new Map<string, number>();
  for (const t of (ds.warehouse_tasks ?? []) as unknown as Record<string, unknown>[]) {
    if (t.location === loc && t.status === "open" && t.kind === "putaway") {
      const p = String(t.product ?? "");
      openPutawayByProd.set(p, round4((openPutawayByProd.get(p) ?? 0) + Number(t.qty ?? 0)));
    }
  }

  const loose: WarehouseView["loose"] = [];
  for (const lp of (ds.location_products ?? []).filter((x) => !loc || x.location === loc)) {
    const inBins = byProductQty.get(lp.product) ?? 0;
    const diff = round4((lp.on_hand ?? 0) - inBins);
    if (diff > 1e-6) {
      const pending = openPutawayByProd.get(lp.product) ?? 0;
      loose.push({
        product: lp.product,
        batch: null,
        stock_type: "unrestricted",
        qty: diff,
        to_put_away: Math.max(0, round4(diff - pending)),
      });
    }
  }

  const openCount = (ds.warehouse_tasks ?? []).filter((t) => (!loc || t.location === loc) && t.status === "open").length;
  return {
    location: loc,
    on: start,
    bins,
    loose,
    tasks_open: openCount,
    notes: [],
  };
}

export function proposePutaway(ds: Dataset, location: string) {
  const loc = location || (ds.bins ?? [])[0]?.location || "";
  const view = runWarehouseEngine(ds, loc);
  const locBins = (ds.bins ?? []).filter((b) => b.location === loc && !b.blocked).sort((a, b) => (a.walk ?? 0) - (b.walk ?? 0));
  const rules = ((ds as unknown as Record<string, unknown>).putaway_rules as Record<string, unknown>[] | undefined) ?? [];
  const capLeft = new Map<string, number>();
  for (const b of locBins) {
    const held = view.bins.filter((x) => x.bin === b.id && x.product).reduce((s, x) => s + x.qty, 0);
    const maxQ = Number((b as unknown as Record<string, unknown>).max_qty ?? 1e9);
    capLeft.set(b.id, Math.max(0, round4(maxQ - held)));
  }

  const tasks: { product: string; batch: string | null; stock_type: StockKind; qty: number; to_bin: string; storage_type: string }[] = [];
  const notes: string[] = [];

  for (const l of view.loose) {
    let rem = l.to_put_away;
    if (rem <= 1e-6) continue;
    const rule = rules.find((r) => r.location === loc && (!r.product || r.product === l.product));
    const prefTypes = Array.isArray(rule?.storage_types) ? (rule.storage_types as string[]) : [];

    const ranked = [...locBins].sort((a, b) => {
      const score = (bin: typeof a) => {
        if (bin.product === l.product) return 0;
        const ti = prefTypes.indexOf(bin.storage_type);
        const typeScore = prefTypes.length ? (ti >= 0 ? ti + 1 : 50) : 10;
        const empty = !view.bins.some((x) => x.bin === bin.id && x.product);
        const sameProd = view.bins.some((x) => x.bin === bin.id && x.product === l.product);
        return typeScore * 100 + (sameProd ? 0 : empty ? 10 : 90);
      };
      return score(a) - score(b) || (a.walk ?? 0) - (b.walk ?? 0);
    });

    for (const bin of ranked) {
      if (rem <= 1e-6) break;
      const room = capLeft.get(bin.id) ?? 0;
      if (room <= 1e-6) continue;
      if (bin.product && bin.product !== l.product) continue;
      const take = round4(Math.min(rem, room));
      tasks.push({
        product: l.product,
        batch: l.batch,
        stock_type: asStockKind(l.stock_type),
        qty: take,
        to_bin: bin.id,
        storage_type: bin.storage_type,
      });
      capLeft.set(bin.id, round4(room - take));
      rem = round4(rem - take);
    }
    if (rem > 1e-6) notes.push(`No bin capacity left at ${loc} for ${rem} units of ${l.product}.`);
  }

  return { location: loc, tasks, notes };
}

export function proposeRefill(ds: Dataset, location: string) {
  const loc = location || (ds.bins ?? [])[0]?.location || "";
  const { byBin } = computeBinBalances(ds, loc);
  const locBins = (ds.bins ?? []).filter((b) => b.location === loc && !b.blocked);

  const bins: { bin: string; product: string; level: number; min_qty: number; max_qty: number; refill: number }[] = [];
  const moves: { product: string; batch: string | null; qty: number; from_bin: string; to_bin: string }[] = [];
  const notes: string[] = [];

  for (const b of locBins) {
    const rec = b as unknown as Record<string, unknown>;
    const minQ = typeof rec.min_qty === "number" ? rec.min_qty : null;
    const prod = b.product;
    if (minQ == null || !prod) continue;
    const maxQ = typeof rec.max_qty === "number" && rec.max_qty > minQ ? rec.max_qty : minQ * 2;
    const held = (byBin.get(b.id) ?? []).filter((x) => x.product === prod).reduce((s, x) => s + x.qty, 0);
    if (held > minQ) continue;
    let need = round4(maxQ - held);
    bins.push({ bin: b.id, product: prod, level: held, min_qty: minQ, max_qty: maxQ, refill: need });

    const sources: BinStockEntry[] = [];
    for (const [bid, list] of byBin.entries()) {
      if (bid === b.id) continue;
      for (const e of list) if (e.product === prod && e.qty > 1e-6) sources.push({ ...e });
    }
    sources.sort((a, x) => (a.expires_on ?? "9999").localeCompare(x.expires_on ?? "9999") || (a.since ?? "9999").localeCompare(x.since ?? "9999"));
    for (const s of sources) {
      if (need <= 1e-6) break;
      const take = round4(Math.min(need, s.qty));
      moves.push({ product: prod, batch: s.batch, qty: take, from_bin: s.bin, to_bin: b.id });
      need = round4(need - take);
    }
    if (need > 1e-6) notes.push(`Not enough reserve stock at ${loc} to refill ${b.id} (${prod}): short by ${need}.`);
  }

  return { location: loc, bins, moves, notes };
}

export function buildPickList(ds: Dataset, waveId: string) {
  const wave = ((ds.waves ?? []) as unknown as Record<string, unknown>[]).find((w) => w.id === waveId);
  const loc = String(wave?.location ?? (ds.bins ?? [])[0]?.location ?? "");
  const tasks = ((ds.warehouse_tasks ?? []) as unknown as Record<string, unknown>[]).filter((t) => t.wave === waveId);
  const walkOf = new Map((ds.bins ?? []).map((b) => [b.id, b.walk ?? 0]));
  const deliveries = new Map((ds.deliveries ?? []).map((d) => [d.id, d]));

  const groups = new Map<string, {
    bin: string | null;
    walk: number | null;
    product: string;
    name: string;
    batch: string | null;
    qty: number;
    picked: number;
    tasks: string[];
    deliveries: { delivery: string; order: string; qty: number; task: string; status: string }[];
  }>();

  for (const t of tasks) {
    const bin = (t.from_bin as string | null) ?? null;
    const prod = String(t.product ?? "");
    const batch = (t.batch as string | null) ?? null;
    const k = `${bin ?? ""}|${prod}|${batch ?? ""}`;
    let g = groups.get(k);
    if (!g) {
      g = {
        bin,
        walk: bin ? (walkOf.get(bin) ?? 0) : null,
        product: prod,
        name: prodName(ds, prod),
        batch,
        qty: 0,
        picked: 0,
        tasks: [],
        deliveries: [],
      };
      groups.set(k, g);
    }
    const q = Number(t.qty ?? 0);
    g.qty = round4(g.qty + q);
    if (t.status === "confirmed") g.picked = round4(g.picked + q);
    g.tasks.push(String(t.id));
    const delId = String(t.delivery ?? t.reference ?? "");
    const del = deliveries.get(delId);
    const firstOrder = del?.lines?.find((l) => l.product === prod)?.order ?? del?.lines?.[0]?.order ?? "";
    g.deliveries.push({
      delivery: delId,
      order: firstOrder,
      qty: q,
      task: String(t.id),
      status: String(t.status ?? "open"),
    });
  }

  const rows = [...groups.values()].sort((a, b) => (a.walk ?? 9999) - (b.walk ?? 9999) || (a.bin ?? "").localeCompare(b.bin ?? ""));
  const done = tasks.length > 0 && tasks.every((t) => t.status === "confirmed" || t.status === "cancelled");
  return { wave: waveId, location: loc, rows, done };
}

export function executeWarehouseAction(ds: Dataset, action: string, input: Record<string, unknown>) {
  const next = cloneDs(ds);
  const start = next.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const tasks = (next.warehouse_tasks ??= []);
  const movs = (next.movements ??= []);
  const waves = (next.waves ??= []);
  const loc = String(input.location ?? (next.bins ?? [])[0]?.location ?? "");

  if (action === "putaway") {
    const prop = proposePutaway(next, loc);
    const created: string[] = [];
    for (const p of prop.tasks) {
      const id = nextId("WT", tasks.map((t) => t.id));
      tasks.push({
        id,
        kind: "putaway",
        location: loc,
        product: p.product,
        qty: p.qty,
        from_bin: null,
        to_bin: p.to_bin,
        batch: p.batch,
        status: "open",
        created_on: start,
      } as never);
      created.push(id);
    }
    return {
      dataset: next,
      patch: null,
      report: { message: `Created ${created.length} put-away task(s) at ${locName(next, loc)}.`, tasks: created, wave: null, movements: [], next_task: created[0] ?? null },
      picks: null,
    };
  }

  if (action === "refill") {
    const prop = proposeRefill(next, loc);
    const created: string[] = [];
    for (const m of prop.moves) {
      const id = nextId("WT", tasks.map((t) => t.id));
      tasks.push({
        id,
        kind: "replenish",
        location: loc,
        product: m.product,
        qty: m.qty,
        from_bin: m.from_bin,
        to_bin: m.to_bin,
        batch: m.batch,
        status: "open",
        created_on: start,
      } as never);
      created.push(id);
    }
    return {
      dataset: next,
      patch: null,
      report: { message: `Created ${created.length} refill task(s) at ${locName(next, loc)}.`, tasks: created, wave: null, movements: [], next_task: created[0] ?? null },
      picks: null,
    };
  }

  if (action === "wave") {
    const delIds = Array.isArray(input.deliveries) ? (input.deliveries as string[]) : [];
    const targetDeliveries = (next.deliveries ?? []).filter((d) =>
      d.ship_from === loc && !d.issued_on && !(d as unknown as Record<string, unknown>).cancelled && (delIds.length === 0 || delIds.includes(d.id)),
    );
    const waveId = nextId("WAV", waves.map((w) => String((w as unknown as Record<string, unknown>).id ?? "")));
    waves.push({ id: waveId, location: loc, created_on: start, deliveries: targetDeliveries.map((d) => d.id), status: "open" } as never);
    const { entries } = computeBinBalances(next, loc);
    const avail = [...entries.values()].sort((a, b) => (a.expires_on ?? "9999").localeCompare(b.expires_on ?? "9999") || (a.since ?? "9999").localeCompare(b.since ?? "9999"));
    const created: string[] = [];
    for (const d of targetDeliveries) {
      for (const ln of d.lines ?? []) {
        let rem = ln.qty;
        for (const slot of avail) {
          if (rem <= 1e-6) break;
          if (slot.product !== ln.product || slot.qty <= 1e-6) continue;
          const take = round4(Math.min(rem, slot.qty));
          slot.qty = round4(slot.qty - take);
          rem = round4(rem - take);
          const id = nextId("WT", tasks.map((t) => t.id));
          tasks.push({
            id,
            kind: "pick",
            location: loc,
            product: ln.product,
            qty: take,
            from_bin: slot.bin,
            to_bin: null,
            batch: slot.batch,
            wave: waveId,
            delivery: d.id,
            status: "open",
            created_on: start,
          } as never);
          created.push(id);
        }
      }
    }
    return {
      dataset: next,
      patch: null,
      report: { message: `Released wave ${waveId} with ${created.length} pick task(s).`, tasks: created, wave: waveId, movements: [], next_task: created[0] ?? null },
      picks: buildPickList(next, waveId),
    };
  }

  if (action === "confirm") {
    const taskId = String(input.task ?? "");
    const task = (tasks as unknown as Record<string, unknown>[]).find((t) => t.id === taskId);
    if (!task || task.status !== "open") throw new Error(`Warehouse task ${taskId} is not open.`);
    task.status = "confirmed";
    task.confirmed_on = start;
    const movId = nextId("MOV", movs.map((m) => m.id ?? ""));
    movs.push({
      id: movId,
      date: start,
      type: "status",
      location: String(task.location),
      product: String(task.product),
      qty: Number(task.qty ?? 0),
      from_bin: (task.from_bin as string | null) ?? null,
      to_bin: (task.to_bin as string | null) ?? null,
      batch: (task.batch as string | null) ?? null,
      reference: taskId,
    } as never);
    const nextOpen = (tasks as unknown as Record<string, unknown>[]).find((t) => t.location === task.location && t.status === "open");
    return {
      dataset: next,
      patch: null,
      report: {
        message: `Confirmed task ${taskId} (${task.qty} ${task.product}${task.to_bin ? ` → ${task.to_bin}` : ""}).`,
        tasks: [taskId],
        wave: (task.wave as string | null) ?? null,
        movements: [movId],
        next_task: (nextOpen?.id as string | null) ?? null,
      },
      picks: task.wave ? buildPickList(next, String(task.wave)) : null,
    };
  }

  if (action === "cancel") {
    const taskId = String(input.task ?? "");
    const task = (tasks as unknown as Record<string, unknown>[]).find((t) => t.id === taskId);
    if (!task) throw new Error(`Warehouse task ${taskId} not found.`);
    task.status = "cancelled";
    return {
      dataset: next,
      patch: null,
      report: { message: `Cancelled task ${taskId}.`, tasks: [taskId], wave: (task.wave as string | null) ?? null, movements: [], next_task: null },
      picks: null,
    };
  }

  return {
    dataset: next,
    patch: null,
    report: { message: `Warehouse action '${action}' recorded.`, tasks: [], wave: null, movements: [], next_task: null },
    picks: null,
  };
}

// ====================================================================================================
// 3. TRANSPORTATION MANAGEMENT (TM: Load Building, Carrier Selection, Tender/Ship/Settle)
// ====================================================================================================
interface LoadItem {
  kind: "delivery" | "transfer" | "purchase";
  id: string;
  ship_from: string;
  ship_to: string;
  qty: number;
  weight_kg: number;
  volume_m3: number;
  planned_on: string;
  unweighed: boolean;
}

function packItems(items: LoadItem[], maxKg: number | null, maxM3: number | null): LoadItem[][] {
  const sorted = [...items].sort((a, b) => b.weight_kg - a.weight_kg || b.volume_m3 - a.volume_m3);
  const loads: { items: LoadItem[]; kg: number; m3: number }[] = [];
  for (const it of sorted) {
    let placed = false;
    for (const l of loads) {
      const okKg = maxKg == null || maxKg <= 0 || l.kg + it.weight_kg <= maxKg + 1e-6;
      const okM3 = maxM3 == null || maxM3 <= 0 || l.m3 + it.volume_m3 <= maxM3 + 1e-6;
      if (okKg && okM3) {
        l.items.push(it);
        l.kg += it.weight_kg;
        l.m3 += it.volume_m3;
        placed = true;
        break;
      }
    }
    if (!placed) loads.push({ items: [it], kg: it.weight_kg, m3: it.volume_m3 });
  }
  return loads.map((l) => l.items);
}

export function runTransportEngine(ds: Dataset): TransportView {
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const currency = ds.settings?.currency ?? "INR";
  const horizon = Number((ds.transport as unknown as Record<string, unknown> | undefined)?.horizon_days ?? 14);
  const endDate = addDays(start, horizon);
  const products = new Map((ds.products ?? []).map((p) => [p.id, p as unknown as Record<string, unknown>]));

  const assigned = new Set<string>();
  for (const fo of (ds.freight_orders ?? []) as unknown as Record<string, unknown>[]) {
    if (fo.status === "cancelled") continue;
    for (const id of (fo.deliveries as string[] | undefined) ?? []) assigned.add(`delivery:${id}`);
    for (const id of (fo.transfers as string[] | undefined) ?? []) assigned.add(`transfer:${id}`);
    for (const id of (fo.purchases as string[] | undefined) ?? []) assigned.add(`purchase:${id}`);
  }

  const pending: LoadItem[] = [];
  for (const d of ds.deliveries ?? []) {
    if (d.issued_on || (d as unknown as Record<string, unknown>).cancelled || assigned.has(`delivery:${d.id}`)) continue;
    const planned = d.planned_on || start;
    if (planned > endDate) continue;
    let totalQty = 0;
    let totalKg = 0;
    let totalM3 = 0;
    let unweighed = false;
    for (const ln of d.lines ?? []) {
      const p = products.get(ln.product);
      const w = Number(p?.weight_kg ?? 1);
      const v = Number(p?.volume_m3 ?? 0.01);
      if (p?.weight_kg == null) unweighed = true;
      totalQty += ln.qty;
      totalKg += ln.qty * w;
      totalM3 += ln.qty * v;
    }
    pending.push({
      kind: "delivery",
      id: d.id,
      ship_from: d.ship_from,
      ship_to: d.customer,
      qty: totalQty,
      weight_kg: round2(totalKg),
      volume_m3: round4(totalM3),
      planned_on: planned,
      unweighed,
    });
  }
  for (const r of ds.receipts ?? []) {
    const rRec = r as unknown as Record<string, unknown>;
    const origin = (rRec.origin ?? rRec.from_location ?? rRec.source_location) as string | undefined;
    if (r.kind !== "transfer" || !origin || assigned.has(`transfer:${r.id}`)) continue;
    const lane = (ds.lanes ?? []).find((l) => l.origin === origin && l.destination === r.location);
    const planned = addDays(r.due_date, -(lane ? laneLeadDays(lane) : 2));
    if (planned > endDate) continue;
    const p = products.get(r.product);
    const w = Number(p?.weight_kg ?? 1);
    const v = Number(p?.volume_m3 ?? 0.01);
    pending.push({
      kind: "transfer",
      id: r.id,
      ship_from: origin,
      ship_to: r.location,
      qty: r.qty,
      weight_kg: round2(r.qty * w),
      volume_m3: round4(r.qty * v),
      planned_on: planned,
      unweighed: p?.weight_kg == null,
    });
  }

  const groups: TransportView["groups"] = [];
  const unplanned: TransportView["unplanned"] = [];
  const bucketed = new Map<string, { lane: NonNullable<Dataset["lanes"]>[number]; date: string; items: LoadItem[] }>();

  for (const it of pending) {
    const lane = (ds.lanes ?? []).find((l) => l.origin === it.ship_from && l.destination === it.ship_to);
    if (!lane) {
      unplanned.push({ kind: it.kind, id: it.id, ship_from: it.ship_from, ship_to: it.ship_to, why: "No lane configured" } as never);
      continue;
    }
    const lid = lane.id || `${it.ship_from}->${it.ship_to}`;
    const k = `${lid}|${it.planned_on}`;
    const b = bucketed.get(k) ?? { lane, date: it.planned_on, items: [] };
    b.items.push(it);
    bucketed.set(k, b);
  }

  const carriers = (ds.carriers ?? []) as unknown as Record<string, unknown>[];
  for (const { lane, date, items } of bucketed.values()) {
    const lid = lane.id || `${lane.origin}->${lane.destination}`;
    const shipFrom = lane.origin;
    const shipTo = lane.destination;
    const laneMeta = laneTransportCost(lane);

    const choices: { carrier: string | null; name: string; mode: string; vehicles: number; cost: number; too_small: boolean; capKg: number | null; capM3: number | null; packed: LoadItem[][] }[] = [];

    for (const c of carriers) {
      const rates = ((c.rates as Record<string, unknown>[] | undefined) ?? []).filter(
        (r) => r.lane === lid || (r.origin === shipFrom && r.destination === shipTo),
      );
      for (const r of rates) {
        const capKg = typeof r.capacity_kg === "number" ? r.capacity_kg : typeof c.capacity_kg === "number" ? c.capacity_kg : 10000;
        const capM3 = typeof r.capacity_m3 === "number" ? r.capacity_m3 : typeof c.capacity_m3 === "number" ? c.capacity_m3 : 40;
        const packed = packItems(items, capKg, capM3);
        const tooSmall = items.some((x) => (capKg > 0 && x.weight_kg > capKg) || (capM3 > 0 && x.volume_m3 > capM3));
        const cost = round2(packed.reduce((sum, load) => {
          const kg = load.reduce((s, x) => s + x.weight_kg, 0);
          const m3 = load.reduce((s, x) => s + x.volume_m3, 0);
          const raw = Number(r.per_shipment ?? 0) + Number(r.per_kg ?? 0) * kg + Number(r.per_m3 ?? 0) * m3;
          return sum + Math.max(Number(r.min_charge ?? 0), raw);
        }, 0));
        choices.push({
          carrier: String(c.id),
          name: String(c.name || c.id),
          mode: String(r.mode ?? laneMeta.mode),
          vehicles: packed.length,
          cost,
          too_small: tooSmall,
          capKg,
          capM3,
          packed,
        });
      }
    }

    if (choices.length === 0) {
      const packed = packItems(items, 10000, 40);
      const totalUnits = items.reduce((s, x) => s + x.qty, 0);
      const cost = round2(laneMeta.fixed * packed.length + laneMeta.perUnit * totalUnits);
      choices.push({
        carrier: null,
        name: "Lane tariff",
        mode: laneMeta.mode,
        vehicles: packed.length,
        cost,
        too_small: false,
        capKg: 10000,
        capM3: 40,
        packed,
      });
    }

    choices.sort((a, b) => Number(a.too_small) - Number(b.too_small) || a.cost - b.cost);
    const best = choices[0];
    const vehicles = best.packed.map((load) => {
      const kg = round2(load.reduce((s, x) => s + x.weight_kg, 0));
      const m3 = round4(load.reduce((s, x) => s + x.volume_m3, 0));
      const fillKg = best.capKg ? kg / best.capKg : 0;
      const fillM3 = best.capM3 ? m3 / best.capM3 : 0;
      const fill = round4(Math.max(fillKg, fillM3));
      const vehCost = round2(best.cost / Math.max(1, best.packed.length));
      const weights: Record<string, number> = {};
      const units: Record<string, number> = {};
      for (const x of load) {
        weights[x.id] = x.weight_kg;
        units[x.id] = x.qty;
      }
      return {
        lane: lid,
        ship_from: shipFrom,
        ship_to: shipTo,
        mode: best.mode as never,
        carrier: best.carrier,
        planned_on: date,
        deliveries: load.filter((x) => x.kind === "delivery").map((x) => x.id),
        transfers: load.filter((x) => x.kind === "transfer").map((x) => x.id),
        purchases: load.filter((x) => x.kind === "purchase").map((x) => x.id),
        weight_kg: kg,
        volume_m3: m3,
        capacity_kg: best.capKg,
        capacity_m3: best.capM3,
        fill,
        cost: vehCost,
        over: fill > 1 + 1e-6,
        early: [],
        late: date < start ? load.map((x) => x.id) : [],
        unweighed: load.filter((x) => x.unweighed).map((x) => x.id),
        weights,
        units,
      };
    });

    groups.push({
      lane: lid,
      ship_from: shipFrom,
      ship_to: shipTo,
      planned_on: date,
      vehicles,
      choices: choices.map(({ carrier, name, mode, vehicles: vCount, cost, too_small }) => ({
        carrier,
        name,
        mode: mode as never,
        vehicles: vCount,
        cost,
        too_small,
      })),
      cost: best.cost,
    });
  }

  const carrierStats = new Map<string, { carrier: string; name: string; orders: number; planned: number; billed: number; to_pay: number; rejected: number }>();
  for (const c of carriers) {
    carrierStats.set(String(c.id), { carrier: String(c.id), name: String(c.name || c.id), orders: 0, planned: 0, billed: 0, to_pay: 0, rejected: 0 });
  }

  let openPlanned = 0;
  let totalBilled = 0;
  let settledPlanned = 0;

  const orders: TransportView["orders"] = ((ds.freight_orders ?? []) as unknown as Record<string, unknown>[]).map((fo) => {
    const weights = (fo.weights as Record<string, number> | undefined) ?? {};
    const allIds: { kind: string; id: string }[] = [
      ...((fo.deliveries as string[] | undefined) ?? []).map((id) => ({ kind: "delivery", id })),
      ...((fo.transfers as string[] | undefined) ?? []).map((id) => ({ kind: "transfer", id })),
      ...((fo.purchases as string[] | undefined) ?? []).map((id) => ({ kind: "purchase", id })),
    ];
    const totalW = Math.max(1e-6, allIds.reduce((s, x) => s + Number(weights[x.id] ?? 1), 0));
    const costBase = typeof fo.billed === "number" ? fo.billed : Number(fo.planned_cost ?? 0);
    const lines = allIds.map((x) => {
      const w = Number(weights[x.id] ?? 1);
      const share = round4(w / totalW);
      return { kind: x.kind, id: x.id, weight_kg: w, share, cost: round2(costBase * share) };
    });

    const planned = Number(fo.planned_cost ?? 0);
    const billed = typeof fo.billed === "number" ? fo.billed : null;
    const diff = billed != null ? round2(billed - planned) : null;
    if (fo.status !== "cancelled") {
      if (billed != null) {
        totalBilled = round2(totalBilled + billed);
        settledPlanned = round2(settledPlanned + planned);
      } else {
        openPlanned = round2(openPlanned + planned);
      }
    }
    if (fo.carrier && carrierStats.has(String(fo.carrier))) {
      const cs = carrierStats.get(String(fo.carrier))!;
      cs.orders += 1;
      cs.planned = round2(cs.planned + planned);
      if (billed != null) cs.billed = round2(cs.billed + billed);
      if (fo.status === "settled" && !fo.paid) cs.to_pay = round2(cs.to_pay + (billed ?? 0));
    }
    for (const rej of (fo.rejected_by as string[] | undefined) ?? []) {
      if (carrierStats.has(rej)) carrierStats.get(rej)!.rejected += 1;
    }

    return {
      order: fo as never,
      lines,
      difference: diff,
      pay_by: (fo.pay_by as string | null) ?? null,
      active_voucher: (fo.voucher as string | null) ?? null,
    };
  }).reverse();

  return {
    as_of: start,
    currency,
    groups,
    unplanned,
    orders,
    carriers: [...carrierStats.values()],
    planned_cost: openPlanned,
    billed: totalBilled,
    difference: round2(totalBilled - settledPlanned),
    notes: [],
  };
}

export function executeTransportAction(ds: Dataset, action: string, input: Record<string, unknown>) {
  const next = cloneDs(ds);
  const start = next.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const fos = (next.freight_orders ??= []) as unknown as Record<string, unknown>[];
  const createdIds: string[] = [];

  if (action === "plan") {
    const view = runTransportEngine(next);
    for (const g of view.groups) {
      for (const v of g.vehicles) {
        const id = nextId("FO", fos.map((x) => String(x.id)));
        fos.push({
          id,
          lane: v.lane,
          ship_from: v.ship_from,
          ship_to: v.ship_to,
          mode: v.mode,
          carrier: v.carrier,
          planned_on: v.planned_on,
          deliveries: v.deliveries,
          transfers: v.transfers,
          purchases: v.purchases,
          weight_kg: v.weight_kg,
          volume_m3: v.volume_m3,
          planned_cost: v.cost,
          weights: v.weights,
          status: "planned",
          rejected_by: [],
        });
        createdIds.push(id);
      }
    }
    return {
      dataset: next,
      patch: null,
      report: { message: `Planned ${createdIds.length} freight order(s).`, orders: createdIds, documents: [], movements: [] },
      view: runTransportEngine(next),
    };
  }

  const orderId = String(input.order ?? "");
  const fo = fos.find((x) => x.id === orderId);
  if (!fo) throw new Error(`Freight order ${orderId} not found.`);

  if (action === "tender") fo.status = "tendered";
  else if (action === "accept") fo.status = "accepted";
  else if (action === "reject") {
    const rej = (fo.rejected_by as string[] | undefined) ?? [];
    if (fo.carrier) rej.push(String(fo.carrier));
    fo.rejected_by = rej;
    const alt = ((next.carriers ?? []) as unknown as Record<string, unknown>[]).find(
      (c) => !rej.includes(String(c.id)) && ((c.rates as Record<string, unknown>[] | undefined) ?? []).some((r) => r.lane === fo.lane),
    );
    fo.carrier = alt ? String(alt.id) : null;
    fo.status = "planned";
  } else if (action === "ship") {
    fo.status = "shipped";
    fo.shipped_on = String(input.date ?? start);
  } else if (action === "settle") {
    fo.status = "settled";
    fo.billed = Number(input.billed ?? fo.planned_cost ?? 0);
    fo.billed_on = String(input.date ?? start);
    fo.bill_reference = String(input.reference ?? `FB-${orderId}`);
    fo.pay_by = addDays(String(fo.billed_on), 30);
  } else if (action === "cancel") {
    fo.status = "cancelled";
  }

  return {
    dataset: next,
    patch: null,
    report: { message: `Freight order ${orderId} updated to ${fo.status}.`, orders: [orderId], documents: [], movements: [] },
    view: runTransportEngine(next),
  };
}

// ====================================================================================================
// 4. OUTSIDE WORK: JOB WORK (SUBCONTRACTING) & THIRD-PARTY DROP-SHIP
// ====================================================================================================
export function getOutsideParts(ds: Dataset, orderId: string): { product: string; qty: number; location: string }[] {
  const order = (ds.receipts ?? []).find((r) => r.id === orderId && r.kind === "production");
  if (!order) return [];
  const comps = bomComponentsFor(ds, order.product, order.location);
  const alreadyOut = new Map<string, number>();
  for (const ch of ((ds.challans ?? []) as unknown as Record<string, unknown>[])) {
    const chOrder = String(ch.order ?? ch.production_order ?? "");
    if (chOrder !== orderId || ch.status === "cancelled" || ch.cancelled) continue;
    for (const ln of (ch.lines as { product: string; qty: number }[] | undefined) ?? []) {
      alreadyOut.set(ln.product, round4((alreadyOut.get(ln.product) ?? 0) + ln.qty));
    }
  }
  return comps
    .map((c) => {
      const need = round4(order.qty * c.qty * (1 + c.scrap) - (alreadyOut.get(c.product) ?? 0));
      return { product: c.product, qty: Math.max(0, Math.ceil(need)), location: order.location };
    })
    .filter((x) => x.qty > 0);
}

export function runOutsideEngine(ds: Dataset, asOf?: string): OutsideView {
  const start = asOf || ds.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const currency = ds.settings?.currency ?? "INR";
  const jwCfg = ((ds as unknown as Record<string, unknown>).job_work as Record<string, unknown> | undefined) ?? {};
  const inputLimitDays = Number(jwCfg.inputs_days ?? 365);
  const capLimitDays = Number(jwCfg.capital_goods_days ?? 1095);

  const rawChallans = (ds.challans ?? []) as unknown as Record<string, unknown>[];
  const challans: OutsideView["job_work"]["challans"] = [];
  const stockMap = new Map<string, OutsideView["job_work"]["stock"][number]>();
  const deemed: OutsideView["job_work"]["deemed"] = [];
  const itc04: OutsideView["job_work"]["itc04"] = [];
  let valueOut = 0;
  let deemedTax = 0;

  for (const ch of rawChallans) {
    const id = String(ch.id);
    const jwId = String(ch.job_worker ?? ch.supplier ?? "");
    const shipFrom = String(ch.ship_from ?? ch.location ?? "");
    const sentOn = String(ch.sent_on ?? start);
    const orderId = String(ch.order ?? ch.production_order ?? "");
    const order = (ds.receipts ?? []).find((r) => r.id === orderId);
    const comps = order ? bomComponentsFor(ds, order.product, order.location) : [];
    const rawLines = (ch.lines as Record<string, unknown>[] | undefined) ?? [];
    const returns = (ch.returns as Record<string, unknown>[] | undefined) ?? [];
    const cancelled = ch.status === "cancelled" || Boolean(ch.cancelled);

    let earliestDue: string | null = null;
    let totalAtWorker = 0;
    const processedQty = returns.filter((r) => r.kind === "processed").reduce((s, r) => s + Number(r.qty ?? 0), 0);

    const lines = rawLines.map((ln) => {
      const prod = String(ln.product);
      const sentQty = Number(ln.qty ?? 0);
      const isCap = Boolean(ln.capital_goods);
      const unitVal = unitValueOf(ds, shipFrom, prod).value;
      const limit = isCap ? capLimitDays : inputLimitDays;
      const due = addDays(sentOn, limit);
      if (!earliestDue || due < earliestDue) earliestDue = due;

      const comp = comps.find((c) => c.product === prod);
      const used = round4(processedQty * (comp?.qty ?? 1));
      const unused = returns.filter((r) => r.kind === "unused" && r.product === prod).reduce((s, r) => s + Number(r.qty ?? 0), 0);
      const writtenOff = returns.filter((r) => r.kind === "write_off" && r.product === prod).reduce((s, r) => s + Number(r.qty ?? 0), 0);
      const atWorker = cancelled ? 0 : Math.max(0, round4(sentQty - used - unused - writtenOff));
      const lineVal = round2(atWorker * unitVal);
      totalAtWorker += atWorker;
      valueOut = round2(valueOut + lineVal);

      if (atWorker > 1e-6) {
        const sk = `${jwId}|${prod}`;
        const cur = stockMap.get(sk);
        if (!cur) {
          stockMap.set(sk, {
            job_worker: jwId,
            job_worker_name: locName(ds, jwId),
            product: prod,
            product_name: prodName(ds, prod),
            unit: (ds.products ?? []).find((p) => p.id === prod)?.base_uom ?? "EA",
            qty: atWorker,
            value: lineVal,
            challans: [id],
            first_due: due,
          });
        } else {
          cur.qty = round4(cur.qty + atWorker);
          cur.value = round2(cur.value + lineVal);
          if (!cur.challans.includes(id)) cur.challans.push(id);
          if (due < cur.first_due) cur.first_due = due;
        }

        if (due < start) {
          const taxRate = 0.18;
          const tax = round2(lineVal * taxRate);
          deemedTax = round2(deemedTax + tax);
          deemed.push({
            challan: id,
            job_worker: jwId,
            job_worker_name: locName(ds, jwId),
            product: prod,
            product_name: prodName(ds, prod),
            qty: atWorker,
            value: lineVal,
            tax_rate: taxRate,
            tax,
            sent_on: sentOn,
            due,
          });
        }
      }

      if (!cancelled) {
        itc04.push({
          table: "4",
          challan: id,
          date: sentOn,
          job_worker: jwId,
          job_worker_gstin: String(((ds.locations ?? []).find((l) => l.id === jwId) as unknown as Record<string, unknown> | undefined)?.tax_id ?? ""),
          job_worker_state: String(((ds.locations ?? []).find((l) => l.id === jwId) as unknown as Record<string, unknown> | undefined)?.state ?? ""),
          their_challan: "",
          product: prod,
          description: prodName(ds, prod),
          hsn: String(((ds.products ?? []).find((p) => p.id === prod) as unknown as Record<string, unknown> | undefined)?.hsn ?? ""),
          uqc: (ds.products ?? []).find((p) => p.id === prod)?.base_uom ?? "NOS",
          qty: sentQty,
          value: round2(sentQty * unitVal),
          goods: isCap ? "capital_goods" : "inputs",
          kind: "sent",
        });
      }

      return {
        product: prod,
        product_name: prodName(ds, prod),
        qty: sentQty,
        used,
        unused,
        written_off: writtenOff,
        at_job_worker: atWorker,
        value: lineVal,
        capital_goods: isCap,
        due,
      };
    });

    const daysLeft = earliestDue ? diffDays(start, earliestDue) : null;
    const status = cancelled
      ? "cancelled"
      : totalAtWorker <= 1e-6
        ? "closed"
        : daysLeft != null && daysLeft < 0
          ? "overdue"
          : daysLeft != null && daysLeft <= 30
            ? "due soon"
            : "at job worker";

    challans.push({
      id,
      job_worker: jwId,
      job_worker_name: locName(ds, jwId),
      job_worker_gstin: String(((ds.locations ?? []).find((l) => l.id === jwId) as unknown as Record<string, unknown> | undefined)?.tax_id ?? ""),
      ship_from: shipFrom,
      ship_from_name: locName(ds, shipFrom),
      ship_from_gstin: ds.settings?.company_tax_id ?? "",
      order: orderId,
      order_product: order?.product ?? null,
      order_product_name: order ? prodName(ds, order.product) : "",
      order_open: Boolean(order && order.qty > 0),
      sent_on: sentOn,
      vehicle: String(ch.vehicle ?? ""),
      charge: Number(ch.charge ?? 0),
      processed: processedQty,
      status,
      due: earliestDue,
      days_left: daysLeft,
      lines: lines as never,
      returns: returns as never,
    } as never);
  }

  const toSend = (ds.receipts ?? [])
    .filter((r) => r.kind === "production")
    .map((r) => ({
      order: r.id,
      product: r.product,
      product_name: prodName(ds, r.product),
      location: r.location,
      qty: r.qty,
      start: r.start_date ?? null,
      job_worker: (ds.locations ?? []).find((l) => l.type === "supplier")?.id ?? null,
      job_worker_name: (ds.locations ?? []).find((l) => l.type === "supplier")?.name ?? "",
      charge: 0,
      parts: getOutsideParts(ds, r.id),
      on_challans: challans.filter((c) => c.order === r.id).map((c) => c.id),
    }))
    .filter((x) => x.parts.length > 0);

  const rawTp = (ds.third_party_orders ?? []) as unknown as Record<string, unknown>[];
  let openValue = 0;
  let totalMargin = 0;
  const tpOrders: OutsideView["drop_ship"]["orders"] = rawTp.map((o) => {
    const qty = Number(o.qty ?? 0);
    const shipped = Number(o.shipped ?? 0);
    const billed = Number(o.billed ?? 0);
    const price = Number(o.price ?? 0);
    const cost = Number(o.cost ?? 0);
    const rem = Math.max(0, qty - shipped);
    const cancelled = o.status === "cancelled" || Boolean(o.cancelled);
    const status = cancelled
      ? "cancelled"
      : billed >= qty && qty > 0
        ? "billed"
        : shipped >= qty && qty > 0
          ? "dispatched"
          : shipped > 0
            ? "partly dispatched"
            : o.sent_on
              ? "sent"
              : "to send";
    if (!cancelled) {
      openValue = round2(openValue + rem * price);
      totalMargin = round2(totalMargin + qty * (price - cost));
    }
    return {
      id: String(o.id),
      customer: String(o.customer),
      customer_name: locName(ds, String(o.customer)),
      product: String(o.product),
      product_name: prodName(ds, String(o.product)),
      supplier: String(o.supplier),
      supplier_name: locName(ds, String(o.supplier)),
      qty,
      date: String(o.date ?? start),
      price,
      cost,
      currency,
      margin: round2(qty * (price - cost)),
      ordered_on: String(o.ordered_on ?? start),
      sent_on: (o.sent_on as string | null) ?? null,
      shipped,
      billed,
      supplier_invoiced: Number(o.supplier_invoiced ?? 0),
      status,
    } as never;
  });

  return {
    drop_ship: { as_of: start, currency, orders: tpOrders, open_value: openValue, margin: totalMargin },
    job_work: {
      as_of: start,
      currency,
      company_gstin: ds.settings?.company_tax_id ?? "",
      challans,
      stock: [...stockMap.values()],
      deemed,
      to_send: toSend,
      period: start.slice(0, 7),
      period_start: start.slice(0, 8) + "01",
      period_end: start,
      itc04,
      value_out: valueOut,
      deemed_tax: deemedTax,
    },
  };
}

export function executeOutsideAction(ds: Dataset, action: string, input: Record<string, unknown>) {
  const next = cloneDs(ds);
  const start = next.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const challans = (next.challans ??= []) as unknown as Record<string, unknown>[];
  const tps = (next.third_party_orders ??= []) as unknown as Record<string, unknown>[];
  const movs = (next.movements ??= []);

  if (action === "send_parts") {
    const orderId = String(input.production_order ?? "");
    const order = (next.receipts ?? []).find((r) => r.id === orderId);
    const id = nextId("JW", challans.map((c) => String(c.id)));
    const rawParts: { product: string; qty: number; capital_goods?: boolean }[] = Array.isArray(input.parts)
      ? (input.parts as { product: string; qty: number; capital_goods?: boolean }[])
      : getOutsideParts(next, orderId).map((p) => ({ product: p.product, qty: p.qty, capital_goods: false }));
    const loc = order?.location ?? (next.locations ?? []).find((l) => l.type === "plant")?.id ?? "";
    challans.push({
      id,
      order: orderId,
      production_order: orderId,
      job_worker: String(input.supplier ?? ""),
      supplier: String(input.supplier ?? ""),
      ship_from: loc,
      location: loc,
      sent_on: String(input.date ?? start),
      vehicle: String(input.vehicle ?? ""),
      charge: Number(input.charge ?? 0),
      lines: rawParts.map((p) => ({
        product: p.product,
        qty: p.qty,
        value: round2(p.qty * unitValueOf(next, loc, p.product).value),
        capital_goods: Boolean(p.capital_goods),
        location: loc,
      })),
      returns: [],
      cancelled: false,
      note: "",
    });
    for (const p of rawParts) {
      const lp = (next.location_products ?? []).find((x) => x.location === loc && x.product === p.product);
      if (lp) lp.on_hand = Math.max(0, round4((lp.on_hand ?? 0) - p.qty));
      movs.push({
        id: nextId("MOV", movs.map((m) => m.id ?? "")),
        date: start,
        type: "issue",
        location: loc,
        product: p.product,
        qty: p.qty,
        reference: id,
      } as never);
    }
    return { dataset: next, patch: null, message: `Issued job-work challan ${id} with ${rawParts.length} part line(s).`, id };
  }

  if (action === "back_processed" || action === "back_unused" || action === "write_off" || action === "cancel") {
    const id = String(input.id ?? "");
    const ch = challans.find((c) => c.id === id);
    if (!ch) throw new Error(`Challan ${id} not found.`);
    if (action === "cancel") {
      ch.cancelled = true;
      ch.status = "cancelled";
      return { dataset: next, patch: null, message: `Cancelled challan ${id}.`, id };
    }
    const returns = (ch.returns as Record<string, unknown>[] | undefined) ?? [];
    const kind = action === "back_processed" ? "processed" : action === "back_unused" ? "unused" : "write_off";
    const qty = Number(input.qty ?? 0);
    returns.push({ kind, date: start, product: input.product ?? null, qty, reference: String(input.reference ?? "") });
    ch.returns = returns;
    if (action === "back_processed") {
      const orderId = String(ch.order ?? ch.production_order ?? "");
      const order = (next.receipts ?? []).find((r) => r.id === orderId);
      if (order && qty > 0) {
        const lp = (next.location_products ?? []).find((x) => x.location === order.location && x.product === order.product);
        if (lp) lp.on_hand = round4((lp.on_hand ?? 0) + qty);
        movs.push({
          id: nextId("MOV", movs.map((m) => m.id ?? "")),
          date: start,
          type: "receipt",
          location: order.location,
          product: order.product,
          qty,
          reference: order.id,
        } as never);
      }
    }
    return { dataset: next, patch: null, message: `Recorded ${kind.replace("_", " ")} on challan ${id}.`, id };
  }

  if (action === "create_third_party") {
    const id = nextId("TP", tps.map((x) => String(x.id)));
    tps.push({
      id,
      customer: String(input.customer ?? ""),
      product: String(input.product ?? ""),
      supplier: String(input.supplier ?? ""),
      qty: Number(input.qty ?? 0),
      date: String(input.date ?? start),
      price: Number(input.price ?? 0),
      cost: Number(input.cost ?? 0),
      customer_ref: "",
      ordered_on: start,
      sent_on: null,
      shipped: 0,
      billed: 0,
      supplier_invoiced: 0,
      cancelled: false,
      note: "",
    });
    return { dataset: next, patch: null, message: `Created third-party order ${id}.`, id };
  }

  if (action === "send_third_party" || action === "dispatch_third_party" || action === "cancel_third_party") {
    const id = String(input.id ?? "");
    const o = tps.find((x) => x.id === id);
    if (!o) throw new Error(`Third-party order ${id} not found.`);
    if (action === "send_third_party") o.sent_on = start;
    if (action === "dispatch_third_party") o.shipped = round4(Number(o.shipped ?? 0) + Number(input.qty ?? 0));
    if (action === "cancel_third_party") { o.cancelled = true; o.status = "cancelled"; }
    return { dataset: next, patch: null, message: `Updated third-party order ${id}.`, id };
  }

  return { dataset: next, patch: null, message: `Outside action '${action}' completed.`, id: null };
}

// ====================================================================================================
// 5. INTERCOMPANY CONSOLIDATION & TRANSFER PRICING
// ====================================================================================================
export function runIntercompanyEngine(ds: Dataset): IntercompanyView {
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const currency = ds.settings?.currency ?? "INR";
  const rawEntities = ((ds as unknown as Record<string, unknown>).entities as Record<string, unknown>[] | undefined) ?? [];

  const entityDefs = [
    { id: "", name: ds.settings?.company_name ?? "Parent Company", tax_id: ds.settings?.company_tax_id ?? "", state: "" },
    ...rawEntities.map((e) => ({ id: String(e.id), name: String(e.name || e.id), tax_id: String(e.tax_id ?? ""), state: String(e.state ?? "") })),
  ];
  const entityVal = runValuationEngine(ds, "entity");
  const groupVal = runValuationEngine(ds, "group");

  const placesByEnt = new Map<string, string[]>();
  for (const e of entityDefs) placesByEnt.set(e.id, []);
  for (const l of ds.locations ?? []) {
    if (l.type === "customer" || l.type === "supplier") continue;
    const eid = entityOfLocation(ds, l.id);
    if (!placesByEnt.has(eid)) placesByEnt.set(eid, []);
    placesByEnt.get(eid)!.push(l.id);
  }

  const rawInvoices = (ds.intercompany_invoices ?? []) as unknown as Record<string, unknown>[];
  const billedQtyByMov = new Map<string, { qty: number; ids: string[] }>();
  for (const inv of rawInvoices) {
    if (inv.cancelled) continue;
    const sign = inv.kind === "credit_note" ? -1 : 1;
    for (const ln of (inv.lines as { movement: string; qty: number }[] | undefined) ?? []) {
      const cur = billedQtyByMov.get(ln.movement) ?? { qty: 0, ids: [] };
      cur.qty = round4(cur.qty + sign * ln.qty);
      if (!cur.ids.includes(String(inv.id))) cur.ids.push(String(inv.id));
      billedQtyByMov.set(ln.movement, cur);
    }
  }

  const shipments: IntercompanyView["shipments"] = [];
  for (const m of ds.movements ?? []) {
    if (m.type !== "transfer_out") continue;
    const refId = ((m as unknown as Record<string, unknown>).reference ?? (m as unknown as Record<string, unknown>).order) as string | undefined;
    if (!refId) continue;
    const rc = (ds.receipts ?? []).find((r) => r.id === refId);
    if (!rc) continue;
    const seller = entityOfLocation(ds, m.location);
    const buyer = entityOfLocation(ds, rc.location);
    const sellerLoc = (ds.locations ?? []).find((l) => l.id === m.location) as unknown as Record<string, unknown> | undefined;
    const buyerLoc = (ds.locations ?? []).find((l) => l.id === rc.location) as unknown as Record<string, unknown> | undefined;
    const crossEntity = seller !== buyer;
    const crossGstin = Boolean(sellerLoc?.tax_id && buyerLoc?.tax_id && sellerLoc.tax_id !== buyerLoc.tax_id);
    if (!crossEntity && !crossGstin) continue;

    const cost = unitValueOf(ds, m.location, m.product).value;
    const tp = crossEntity ? resolveTransferPrice(ds, seller, buyer, rc.location, m.product, cost, m.date) : { price: cost, basis: "at cost (same entity)" };
    const qty = Math.abs(m.qty);
    const amount = round2(qty * tp.price);
    const margin = crossEntity ? round2(qty * (tp.price - cost)) : 0;
    const billed = billedQtyByMov.get(m.id ?? "") ?? { qty: 0, ids: [] };
    shipments.push({
      movement: m.id ?? `${refId}-${m.date}`,
      date: m.date,
      order: refId,
      product: m.product,
      product_name: prodName(ds, m.product),
      ship_from: m.location,
      ship_to: rc.location,
      seller,
      buyer,
      crossing: crossEntity ? "entity" : "gstin",
      qty,
      cost: round4(cost),
      price: round4(tp.price),
      basis: tp.basis,
      amount,
      margin,
      billed_qty: billed.qty,
      due_qty: round4(qty - billed.qty),
      invoices: billed.ids,
    });
  }

  const orders: IntercompanyView["orders"] = [];
  for (const rc of ds.receipts ?? []) {
    const rcRec = rc as unknown as Record<string, unknown>;
    const origin = (rcRec.origin ?? rcRec.from_location ?? rcRec.source_location) as string | undefined;
    if (rc.kind !== "transfer" || !origin) continue;
    const seller = entityOfLocation(ds, origin);
    const buyer = entityOfLocation(ds, rc.location);
    if (seller === buyer) continue;
    const cost = unitValueOf(ds, origin, rc.product).value;
    const tp = resolveTransferPrice(ds, seller, buyer, rc.location, rc.product, cost, rc.due_date);
    const shipped = shipments.filter((s) => s.order === rc.id).reduce((sum, s) => sum + s.qty, 0);
    const toShip = Math.max(0, round4(rc.qty - shipped));
    orders.push({
      order: rc.id,
      product: rc.product,
      product_name: prodName(ds, rc.product),
      ship_from: origin,
      ship_to: rc.location,
      seller,
      buyer,
      due_date: rc.due_date,
      ordered: rc.qty,
      shipped,
      to_ship: toShip,
      price: tp.price,
      basis: tp.basis,
      value: round2(rc.qty * tp.price),
    });
  }

  const entities: IntercompanyView["entities"] = entityDefs.map((e) => {
    const places = placesByEnt.get(e.id) ?? [];
    const stock = round2(entityVal.rows.filter((r) => places.includes(r.location)).reduce((s, r) => s + r.value, 0));
    const sales = round2(shipments.filter((s) => s.seller === e.id && s.crossing === "entity").reduce((s, x) => s + x.amount, 0));
    const cost = round2(shipments.filter((s) => s.seller === e.id && s.crossing === "entity").reduce((s, x) => s + x.qty * x.cost, 0));
    const purchases = round2(shipments.filter((s) => s.buyer === e.id && s.crossing === "entity").reduce((s, x) => s + x.amount, 0));
    const soldInvs = rawInvoices.filter((i) => !i.cancelled && i.seller === e.id);
    const boughtInvs = rawInvoices.filter((i) => !i.cancelled && i.buyer === e.id);
    const billed = round2(soldInvs.reduce((s, i) => s + Number(i.net ?? 0), 0));
    const tax = round2(soldInvs.reduce((s, i) => s + Number(i.cgst ?? 0) + Number(i.sgst ?? 0) + Number(i.igst ?? 0), 0));
    const receivable = round2(soldInvs.reduce((s, i) => s + Number(i.open ?? 0), 0));
    const payable = round2(boughtInvs.reduce((s, i) => s + Number(i.open ?? 0), 0));
    return {
      id: e.id,
      name: e.name,
      tax_id: e.tax_id,
      places,
      stock,
      sales,
      cost,
      margin: round2(sales - cost),
      purchases,
      billed,
      tax,
      receivable,
      payable,
    };
  });

  const icSales = round2(shipments.filter((s) => s.crossing === "entity").reduce((s, x) => s + x.amount, 0));
  const icCost = round2(shipments.filter((s) => s.crossing === "entity").reduce((s, x) => s + x.qty * x.cost, 0));
  const icMargin = round2(icSales - icCost);
  const unrealised = round2(Math.max(0, (entityVal.total_value + entityVal.in_transit) - (groupVal.total_value + groupVal.in_transit)));
  const realised = round2(Math.max(0, icMargin - unrealised));
  const dueShips = shipments.filter((s) => Math.abs(s.due_qty) > 1e-6);

  return {
    as_of: start,
    period_start: start,
    period_end: start,
    currency,
    entities,
    shipments: shipments.reverse(),
    orders,
    invoices: (rawInvoices as never[]).slice().reverse(),
    due: dueShips.length,
    due_value: round2(dueShips.reduce((s, x) => s + x.due_qty * x.price, 0)),
    consolidation: {
      stock_entities: entityVal.total_value,
      stock_group: groupVal.total_value,
      transit_entities: entityVal.in_transit,
      transit_group: groupVal.in_transit,
      unrealised,
      differences_entities: entityVal.total_differences,
      differences_group: groupVal.total_differences,
      sales: icSales,
      cost: icCost,
      margin: icMargin,
      margin_before: 0,
      realised,
      cost_of_sales_entities: entityVal.cost_of_sales,
      cost_of_sales_group: groupVal.cost_of_sales,
    },
    notes: [],
  };
}

export function executeIntercompanyAction(ds: Dataset, action: string, input: Record<string, unknown>) {
  const next = cloneDs(ds);
  const start = next.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const invs = (next.intercompany_invoices ??= []) as unknown as Record<string, unknown>[];

  if (action === "bill") {
    const view = runIntercompanyEngine(next);
    const due = view.shipments.filter((s) => Math.abs(s.due_qty) > 1e-6);
    if (due.length === 0) return { dataset: next, patch: null, message: "Nothing to bill.", invoices: [] };
    const groups = new Map<string, typeof due>();
    for (const s of due) {
      const k = `${s.seller}|${s.buyer}|${s.ship_from}|${s.ship_to}`;
      const list = groups.get(k) ?? [];
      list.push(s);
      groups.set(k, list);
    }
    const created: string[] = [];
    for (const list of groups.values()) {
      const first = list[0];
      const invId = (input.id && groups.size === 1) ? String(input.id) : nextId("IC", invs.map((x) => String(x.id)));
      const sellerEnt = view.entities.find((e) => e.id === first.seller);
      const buyerEnt = view.entities.find((e) => e.id === first.buyer);
      const fromState = String(((next.locations ?? []).find((l) => l.id === first.ship_from) as unknown as Record<string, unknown> | undefined)?.state ?? "");
      const toState = String(((next.locations ?? []).find((l) => l.id === first.ship_to) as unknown as Record<string, unknown> | undefined)?.state ?? "");
      const sameState = Boolean(fromState && toState && fromState === toState);
      const taxRate = 0.18;
      const lines = list.map((s) => {
        const net = round2(s.due_qty * s.price);
        return {
          movement: s.movement,
          order: s.order,
          product: s.product,
          product_name: s.product_name,
          hsn: String(((next.products ?? []).find((p) => p.id === s.product) as unknown as Record<string, unknown> | undefined)?.hsn ?? ""),
          unit: (next.products ?? []).find((p) => p.id === s.product)?.base_uom ?? "EA",
          qty: s.due_qty,
          price: s.price,
          net,
          tax_rate: taxRate,
          tax: round2(net * taxRate),
        };
      });
      const net = round2(lines.reduce((s, l) => s + l.net, 0));
      const totalTax = round2(lines.reduce((s, l) => s + l.tax, 0));
      const cgst = sameState ? round2(totalTax / 2) : 0;
      const sgst = sameState ? round2(totalTax - cgst) : 0;
      const igst = sameState ? 0 : totalTax;
      const total = round2(net + cgst + sgst + igst);

      invs.push({
        id: invId,
        kind: net < 0 ? "credit_note" : "invoice",
        date: String(input.date ?? start),
        entered_by: "system",
        seller: first.seller,
        seller_name: sellerEnt?.name ?? first.seller,
        seller_gstin: sellerEnt?.tax_id ?? "",
        seller_address: "",
        buyer: first.buyer,
        buyer_name: buyerEnt?.name ?? first.buyer,
        buyer_gstin: buyerEnt?.tax_id ?? "",
        buyer_address: "",
        ship_from: first.ship_from,
        ship_from_name: locName(next, first.ship_from),
        ship_to: first.ship_to,
        ship_to_name: locName(next, first.ship_to),
        place_of_supply: toState || locName(next, first.ship_to),
        split: sameState ? "cgst_sgst" : "igst",
        lines,
        net,
        cgst,
        sgst,
        igst,
        total,
        open: total,
        cancelled: false,
      });
      created.push(invId);
    }
    return { dataset: next, patch: null, message: `Issued ${created.length} inter-company invoice(s): ${created.join(", ")}.`, invoices: created };
  }

  if (action === "settle") {
    const id = String(input.id ?? "");
    const inv = invs.find((x) => x.id === id);
    if (!inv) throw new Error(`Inter-company invoice ${id} not found.`);
    inv.open = 0;
    inv.settled_on = String(input.date ?? start);
    return { dataset: next, patch: null, message: `Settled inter-company invoice ${id}.`, invoices: [id] };
  }

  if (action === "cancel") {
    const id = String(input.id ?? "");
    const inv = invs.find((x) => x.id === id);
    if (!inv) throw new Error(`Inter-company invoice ${id} not found.`);
    inv.cancelled = true;
    inv.open = 0;
    return { dataset: next, patch: null, message: `Cancelled inter-company invoice ${id}.`, invoices: [id] };
  }

  return { dataset: next, patch: null, message: `Intercompany action '${action}' recorded.`, invoices: [] };
}
