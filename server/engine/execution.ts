import {
  addDays,
  diffDays,
  toCompanyCurrency,
  unitValueOf,
} from "./core.ts";
import { runPurchasing } from "./planning.ts";
import { attachQmLotInPlace, getQualityLots, readyStock } from "./quality.ts";
import { sellingPriceOf } from "./core.ts";
import type { Dataset, S } from "../types.ts";

// ---------------------------------------------------------------------------
// Closed-Loop Execution Engine:
// - BOM component usage calculation (/api/actuals/production-usage)
// - Goods movement posting & backflushing (/api/actuals/post)
// - Closed-loop rolling horizon & forecast accuracy logging (/api/actuals/roll)
// - Purchase Order creation & lifecycle actions (/api/purchasing/create, /one-off, /act)
// ---------------------------------------------------------------------------

function nextMovementId(ds: Dataset): string {
  const existing = new Set((ds.movements ?? []).map((m) => m.id));
  let seq = (ds.movements?.length ?? 0) + 1;
  while (existing.has(`MOV-${String(seq).padStart(5, "0")}`)) seq += 1;
  return `MOV-${String(seq).padStart(5, "0")}`;
}

/** A posting that cannot be carried out; nothing of it is kept. */
export class PostingRefused extends Error {}

const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** Changes the stock at a place. `use`: the goods are used or sold, so what waits for inspection or is blocked stays put. */
function adjustStock(ds: Dataset, location: string, product: string, delta: number, use = false): void {
  const rows = (ds.location_products ??= []);
  let lp = rows.find((x) => x.location === location && x.product === product);
  if (!lp) {
    lp = { location, product, on_hand: 0 } as unknown as (typeof rows)[number];
    rows.push(lp);
  }
  const before = lp.on_hand ?? 0;
  if (use) {
    const s = readyStock(ds, location, product), held = r3(s.inspection + s.blocked);
    if (held > 0 && before + 1e-6 >= -delta && s.ready + 1e-6 < -delta) {
      throw new PostingRefused(`Only ${s.ready} of ${product} at ${location} ${s.ready === 1 ? "is" : "are"} ready to use, and this needs ${r3(-delta)}: ${held} ${held === 1 ? "is" : "are"} in inspection or blocked. Release them first. Nothing was posted.`);
    }
  }
  const after = r3(before + delta);
  if (delta < 0 && after < -1e-6) {
    throw new PostingRefused(`Only ${before} of ${product} ${before === 1 ? "is" : "are"} in stock at ${location}, and this needs ${r3(-delta)}. Nothing was posted: receive or count the stock first, or enter less.`);
  }
  lp.on_hand = Math.max(0, after);
}

type OpenReceipt = NonNullable<Dataset["receipts"]>[number];
type Moves = NonNullable<Dataset["movements"]>;

/** Where a transfer leaves from: its reservation at the origin, else its lane, else the place it names. */
export function transferOrigin(ds: Dataset, rec: OpenReceipt): string | null {
  const held = (rec.reservations ?? []).find((v) => v.product === rec.product && v.location !== rec.location)?.location;
  const named = (rec as { origin?: string | null }).origin;   // older files name the place itself
  const from = held ?? named ?? (ds.lanes ?? []).find((l) => l.id === rec.source)?.origin ?? rec.source ?? null;
  return (ds.locations ?? []).some((l) => l.id === from) ? from : null;
}

/** Where a sales order ships from: where it was promised from, else the customer's first route, else its own place when
 *  that holds stock. */
export function shipsFrom(ds: Dataset, d: { id?: string | null; location: string; product: string }): string | null {
  const promised = (ds.confirmations ?? []).filter((c) => c.order === d.id).sort((a, b) => a.ship_date.localeCompare(b.ship_date))[0]?.ship_from;
  const stocks = (id: string) => (ds.locations ?? []).some((l) => l.id === id && l.type !== "customer" && l.type !== "supplier");
  return promised ?? (ds.lanes ?? []).filter((l) => l.destination === d.location && (!l.products?.length || l.products.includes(d.product)) && stocks(l.origin)).sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1))[0]?.origin
    ?? (stocks(d.location) ? d.location : null);
}

/** Movements that were taken back, by their id. */
export const reversedMoves = (ds: Dataset): Set<string> => new Set((ds.movements ?? []).flatMap((m) => /^Reversal of (.+)$/.exec(m.note ?? "")?.[1] ?? []));

/** Units of an order moved so far in one direction, reversals taken off. */
export function movedOn(ds: Dataset, order: string, type: Moves[number]["type"], location: string, product: string): number {
  const back = reversedMoves(ds);
  return r3((ds.movements ?? []).filter((m) => m.reference === order && m.type === type && m.location === location
    && m.product === product && !back.has(m.id)).reduce((s, m) => s + m.qty, 0));
}

/** Goods an open order has now drawn no longer wait for it in stock (a negative quantity puts them back). */
function drawReservation(rec: OpenReceipt, location: string, product: string, qty: number): void {
  const v = (rec.reservations ?? []).find((x) => x.location === location && x.product === product);
  if (v) v.qty = Math.max(0, r3(v.qty - qty));
}

export function getProductionUsage(
  ds: Dataset,
  orderId: string,
  qty?: number | null,
): S["ProductionUsageInput"][] {
  const rec = (ds.receipts ?? []).find((r) => r.id === orderId && r.kind === "production");
  if (!rec) return [];
  const makeQty = qty != null && qty > 0 ? qty : rec.qty;
  const ps = (ds.production_sources ?? []).find(
    (p) => p.id === rec.source || (p.location === rec.location && p.product === rec.product),
  );
  const outQty = Math.max(1e-6, ps?.output_qty ?? 1);
  const out: S["ProductionUsageInput"][] = [];

  for (const b of ps?.components ?? []) {
    const scrapMult = 1 / Math.max(0.01, 1 - Math.max(0, b.scrap ?? 0));
    const needed = Math.round((makeQty / outQty) * (b.qty ?? 1) * scrapMult * 1000) / 1000;
    if (needed > 0) {
      out.push({
        location: rec.location,
        product: b.product,
        qty: needed,
      });
    }
  }
  return out;
}

function post(
  ds: Dataset,
  req: {
    action: string;
    order?: string | null;
    qty?: number | null;
    date?: string | null;
    final?: boolean;
    usage?: S["UsageInput"][] | null;
    counts?: S["CountInput"][] | null;
    ship_from?: string | null;
    location?: string | null;
    product?: string | null;
    movement?: string | null;
    note?: string;
    stock_type?: S["StockType"] | null;
  },
): S["PoActionResponse"] {
  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  if (!next.movements) next.movements = [];
  if (!next.receipts) next.receipts = [];
  if (!next.demand) next.demand = [];
  const postDate = req.date || next.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const createdMovIds: string[] = [];

  const pushMov = (
    type: NonNullable<Dataset["movements"]>[number]["type"],
    location: string,
    product: string,
    qty: number,
    orderRef?: string | null,
    note?: string,
  ) => {
    const id = nextMovementId(next);
    const stdPrice = unitValueOf(next, location, product).value;
    next.movements!.push({
      id,
      date: postDate,
      type,
      location,
      product,
      qty: Math.round(qty * 1000) / 1000,
      standard_price: stdPrice,
      reference: orderRef ?? null,
      note: note ?? req.note ?? "",
    } as unknown as NonNullable<Dataset["movements"]>[number]);
    createdMovIds.push(id);
    return id;
  };

  const action = req.action;

  if (action === "receive" && req.order) {
    const recIdx = next.receipts.findIndex((r) => r.id === req.order);
    if (recIdx < 0) {
      return {
        dataset: null,
        patch: null,
        report: { ok: false, message: `Open order '${req.order}' not found.`, movements: [], doc: null, id: req.order, sent: [], short_orders: [] },
      };
    }
    const rec = next.receipts[recIdx];
    const rawQty = req.qty != null ? Number(req.qty) : Number(rec.qty);
    if (!Number.isFinite(rawQty) || rawQty <= 0) {
      return {
        dataset: null,
        patch: null,
        report: { ok: false, message: "Receipt quantity must be a finite positive number.", movements: [], doc: null, id: rec.id, sent: [], short_orders: [] },
      };
    }
    const rQty = Math.round(rawQty * 1000) / 1000;

    // Increase finished/purchased stock
    const blocked = rec.id.startsWith("RWK-") ? (next.location_products ?? []).find((x) => x.location === rec.location && x.product === rec.product) as { blocked_qty?: number } | undefined : undefined;
    if (blocked) {   // reworked goods never left the stock count: they only stop being blocked
      blocked.blocked_qty = Math.max(0, r3((blocked.blocked_qty ?? 0) - rQty));
      pushMov("status", rec.location, rec.product, rQty, rec.id, "Rework done: blocked stock is ready again");
    } else {
      adjustStock(next, rec.location, rec.product, rQty);
      pushMov("receipt", rec.location, rec.product, rQty, rec.id);
    }
    let note = "";
    const from = rec.kind === "transfer" ? transferOrigin(next, rec) : null;
    if (from) {
      const missing = r3(movedOn(next, rec.id, "receipt", rec.location, rec.product) - movedOn(next, rec.id, "transfer_out", from, rec.product));
      if (missing > 1e-6) {
        adjustStock(next, from, rec.product, -missing, true);
        pushMov("transfer_out", from, rec.product, missing, rec.id, "Shipped on arrival (no dispatch was posted)");
        drawReservation(rec, from, rec.product, missing);
        note = ` ${missing} taken out of ${from}, which had not shipped them yet.`;
      }
    }

    // QM integration (S/4HANA Phase 7 §10.3): if product requires inspection on receipt, spawn an open QM lot
    const prodRec = (next.products ?? []).find((p) => p.id === rec.product);
    let spawnedLotId: string | null = null;
    if (prodRec?.inspect_on_receipt) {
      const lot = attachQmLotInPlace(next, {
        location: rec.location,
        product: rec.product,
        qty: rQty,
        origin: rec.kind === "production" ? "production_receipt" : "purchase_receipt",
        order_ref: rec.id,
        counterparty: rec.source ?? null,
        date: postDate,
        note: `Auto-created on receipt of ${rec.id}`,
      });
      spawnedLotId = lot.id;
    }

    // If production receipt, backflush BOM components (either explicit req.usage or BOM calculation)
    if (rec.kind === "production") {
      const usageList =
        req.usage && req.usage.length > 0
          ? req.usage.map((u) => ({ location: rec.location, product: u.product, qty: u.qty }))
          : getProductionUsage(next, rec.id, rQty);
      for (const u of usageList) {
        if (u.qty <= 0) continue;
        adjustStock(next, u.location, u.product, -u.qty, true);
        pushMov("issue", u.location, u.product, u.qty, rec.id, "BOM backflush");
        drawReservation(rec, u.location, u.product, u.qty);
      }
      const made = (next.production_sources ?? []).find((p) => p.id === rec.source);
      for (const co of made?.co_products ?? []) {
        const n = r3((co.qty * rQty) / (made?.output_qty || 1));
        if (n <= 0) continue;
        adjustStock(next, rec.location, co.product, n);
        pushMov("receipt", rec.location, co.product, n, rec.id, `Co-product of ${rec.product}`);
      }
    }

    // Decrement or close open receipt
    const remaining = Math.max(0, Math.round((rec.qty - rQty) * 1000) / 1000);
    if (remaining <= 1e-6 || req.final) {
      if (!next.closed_orders) next.closed_orders = [];
      next.closed_orders.push({
        kind: rec.kind,
        id: rec.id,
        location: rec.location,
        product: rec.product,
        counterparty: rec.source ?? null,
        ordered_qty: rec.ordered_qty ?? rec.qty,
        delivered_qty: Math.round(((rec.ordered_qty ?? rec.qty) - remaining) * 1000) / 1000,
        due_date: rec.due_date,
        last_delivery: postDate,
        closed_on: postDate,
        source_order: { ...rec, qty: remaining },
      } as unknown as NonNullable<Dataset["closed_orders"]>[number]);
      next.receipts.splice(recIdx, 1);
    } else {
      rec.ordered_qty ??= rec.qty;
      rec.qty = remaining;
    }

    return {
      dataset: next,
      patch: null,
      report: {
        ok: true,
        message: `Received ${rQty} of ${rec.product} at ${rec.location} (${createdMovIds.length} movement(s))${spawnedLotId ? ` · Held in QM Lot ${spawnedLotId}` : ""}.${note}`,
        movements: createdMovIds,
        doc: null,
        id: rec.id,
        sent: [],
        short_orders: [],
      },
    };
  }

  if (action === "deliver" && req.order) {
    const demIdx = next.demand.findIndex((d) => d.id === req.order && d.kind === "sales_order");
    if (demIdx < 0) {
      return {
        dataset: null,
        patch: null,
        report: { ok: false, message: `Sales order '${req.order}' not found.`, movements: [], doc: null, id: req.order, sent: [], short_orders: [] },
      };
    }
    const dem = next.demand[demIdx];
    const rawShipQty = req.qty != null ? Number(req.qty) : Number(dem.qty);
    if (!Number.isFinite(rawShipQty) || rawShipQty <= 0) {
      return {
        dataset: null,
        patch: null,
        report: { ok: false, message: "Delivery quantity must be a finite positive number.", movements: [], doc: null, id: dem.id || req.order, sent: [], short_orders: [] },
      };
    }
    const shipQty = Math.round(rawShipQty * 1000) / 1000;
    if (shipQty > dem.qty + 1e-6) {
      return {
        dataset: null,
        patch: null,
        report: {
          ok: false,
          message: `Cannot deliver ${shipQty}; only ${dem.qty} open on sales order '${dem.id || req.order}'.`,
          movements: [],
          doc: null,
          id: dem.id || req.order,
          sent: [],
          short_orders: [
            {
              order: dem.id || req.order,
              product: dem.product,
              part: dem.product,
              location: dem.location,
              needs: shipQty,
              available: dem.qty,
              can_make: dem.qty,
              qty: shipQty,
              starts: null,
              complete_on: null,
            },
          ],
        },
      };
    }
    if ((next.sales_orders ?? []).find((o) => o.id === dem.order)?.credit_block) throw new PostingRefused(`${dem.order} is held by the credit check. Release it first.`);
    // Find shipping warehouse
    const shipFrom =
      req.ship_from ||
      shipsFrom(next, dem) ||
      (next.location_products ?? []).find((lp) => lp.product === dem.product && (lp.on_hand ?? 0) > 0)?.location ||
      dem.location;

    const shipLp = (next.location_products ?? []).find((lp) => lp.location === shipFrom && lp.product === dem.product);
    const availStock = Math.max(0, Number(shipLp?.on_hand ?? 0));
    if (availStock + 1e-6 < shipQty) {
      return {
        dataset: null,
        patch: null,
        report: {
          ok: false,
          message: `Insufficient stock at ${shipFrom} for ${dem.product}: available ${availStock}, requested ${shipQty}.`,
          movements: [],
          doc: null,
          id: dem.id || req.order,
          sent: [],
          short_orders: [
            {
              order: dem.id || req.order,
              product: dem.product,
              part: dem.product,
              location: shipFrom,
              needs: shipQty,
              available: availStock,
              can_make: availStock,
              qty: shipQty,
              starts: null,
              complete_on: null,
            },
          ],
        },
      };
    }

    const back = reversedMoves(next);
    const earlier = r3((next.movements ?? []).filter((m) => m.type === "sale" && m.reference === dem.id && m.product === dem.product && !back.has(m.id)).reduce((t, m) => t + m.qty, 0));
    adjustStock(next, shipFrom, dem.product, -shipQty, true);
    dem.price ??= sellingPriceOf(next, dem.location, dem.product);   // billed at the price of the day it left
    pushMov("sale", shipFrom, dem.product, shipQty, dem.id, `Delivered to ${dem.location}`);

    // Log into closed-loop demand history immediately
    if (!next.history) next.history = [];
    next.history.push({
      location: dem.location,
      product: dem.product,
      date: postDate,
      qty: shipQty,
      price: dem.price ?? null,
      promo: false,
      lost_qty: 0,
      stockout: false,
      from_journal: true,
    } as NonNullable<Dataset["history"]>[number]);

    const rem = Math.max(0, Math.round((dem.qty - shipQty) * 1000) / 1000);
    // the promise is kept for what left, earliest first: the rest of it still holds
    let gone = rem <= 1e-6 || req.final ? Infinity : shipQty;
    next.confirmations = (next.confirmations ?? []).filter((c) => c.order === dem.id).sort((a, b) => a.ship_date.localeCompare(b.ship_date)).reduce((all, c) => {
      const off = Math.min(gone, c.qty);
      gone -= off;
      return off <= 1e-6 ? all : all.flatMap((x) => (x !== c ? [x] : c.qty - off > 1e-6 ? [{ ...c, qty: r3(c.qty - off) }] : []));
    }, next.confirmations ?? []);
    if (rem <= 1e-6 || req.final) {
      if (!next.closed_orders) next.closed_orders = [];
      next.closed_orders.push({
        kind: "sales",
        id: dem.id || req.order,
        location: dem.location,
        product: dem.product,
        counterparty: dem.location,
        ordered_qty: dem.ordered_qty ?? r3(dem.qty + earlier),
        delivered_qty: r3(shipQty + earlier),
        due_date: dem.date,
        last_delivery: postDate,
        closed_on: postDate,
        source_order: { ...dem, qty: rem },
      } as unknown as NonNullable<Dataset["closed_orders"]>[number]);
      next.demand.splice(demIdx, 1);
    } else {
      dem.ordered_qty ??= r3(dem.qty + earlier);   // the plan and the promises count on both
      dem.qty = rem;
    }

    return {
      dataset: next,
      patch: null,
      report: {
        ok: true,
        message: `Delivered ${shipQty} of ${dem.product} from ${shipFrom} to ${dem.location}.`,
        movements: createdMovIds,
        doc: null,
        id: dem.id || req.order,
        sent: [],
        short_orders: [],
      },
    };
  }

  if (action === "ship" && req.order) {
    const rec = next.receipts.find((r) => r.id === req.order && r.kind === "transfer");
    if (!rec) {
      return {
        dataset: null,
        patch: null,
        report: { ok: false, message: `Transfer order '${req.order}' not found.`, movements: [], doc: null, id: req.order, sent: [], short_orders: [] },
      };
    }
    const refuse = (message: string) => { throw new PostingRefused(message); };
    const fromLoc = req.ship_from || transferOrigin(next, rec);
    if (!fromLoc) return refuse(`${rec.id} has no place it leaves from. Give it a lane first.`);
    const ordered = rec.ordered_qty ?? rec.qty;
    const left = r3(ordered - movedOn(next, rec.id, "transfer_out", fromLoc, rec.product));
    if (left <= 1e-6) return refuse(`Everything on ${rec.id} has already left ${fromLoc}.`);
    const sQty = r3(req.qty != null ? Number(req.qty) : left);
    if (!Number.isFinite(sQty) || sQty <= 0) return refuse("Enter how many are shipped, above zero.");
    if (sQty > left + 1e-6) return refuse(`Only ${left} on ${rec.id} are still to ship.`);
    adjustStock(next, fromLoc, rec.product, -sQty, true);
    drawReservation(rec, fromLoc, rec.product, sQty);
    pushMov("transfer_out", fromLoc, rec.product, sQty, rec.id);
    return {
      dataset: next,
      patch: null,
      report: { ok: true, message: `Dispatched ${sQty} of ${rec.product} from ${fromLoc}.`, movements: createdMovIds, doc: null, id: rec.id, sent: [], short_orders: [] },
    };
  }

  if (action === "take_back") {   // a customer returns goods: back into stock, held until released unless they go straight to stock
    const { location, product } = req, back = r3(Number(req.qty));
    if (!location || !product || !Number.isFinite(back) || back <= 0) throw new PostingRefused("Say what came back, how many and where to.");
    adjustStock(next, location, product, back);
    pushMov("receipt", location, product, back, req.order, req.note);
    if (req.stock_type === "quality") attachQmLotInPlace(next, { location, product, qty: back, origin: "customer_return", order_ref: req.order ?? null, date: postDate, note: req.note });
    if (req.stock_type === "blocked") {
      const lp = next.location_products!.find((x) => x.location === location && x.product === product) as { blocked_qty?: number };
      lp.blocked_qty = r3((lp.blocked_qty ?? 0) + back);
    }
    return { dataset: next, patch: null, report: { ok: true, message: `${back} of ${product} back at ${location}.`, movements: createdMovIds, doc: null, id: req.order ?? null, sent: [], short_orders: [] } };
  }

  if (action === "count" || action === "cycle_count") {
    const entries = req.counts ?? (req.location && req.product && req.qty != null ? [{ location: req.location, product: req.product, qty: req.qty }] : []);
    for (const c of entries) {
      if (c.qty == null) continue;
      const lp = (next.location_products ?? []).find((x) => x.location === c.location && x.product === c.product);
      const book = lp?.on_hand ?? 0;
      const diff = Math.round((c.qty - book) * 1000) / 1000;
      if (Math.abs(diff) > 1e-6) {
        adjustStock(next, c.location, c.product, diff);
        pushMov("adjustment", c.location, c.product, diff, null, `Cycle count: ${book} -> ${c.qty}`);
      }
    }
    return {
      dataset: next,
      patch: null,
      report: { ok: true, message: `Posted ${createdMovIds.length} stock count adjustment(s).`, movements: createdMovIds, doc: null, id: null, sent: [], short_orders: [] },
    };
  }

  if (action === "scrap") {
    const rawScrap = Number(req.qty);
    if (!req.location || !req.product || !Number.isFinite(rawScrap) || rawScrap <= 0) {
      return {
        dataset: null,
        patch: null,
        report: { ok: false, message: "Scrap requires location, product, and a finite positive quantity.", movements: [], doc: null, id: null, sent: [], short_orders: [] },
      };
    }
    const scrapQty = Math.round(rawScrap * 1000) / 1000;
    adjustStock(next, req.location, req.product, -scrapQty);
    pushMov("scrap", req.location, req.product, scrapQty, req.order ?? null);
    return {
      dataset: next,
      patch: null,
      report: { ok: true, message: `Scrapped ${scrapQty} of ${req.product} at ${req.location}.`, movements: createdMovIds, doc: null, id: null, sent: [], short_orders: [] },
    };
  }

  if (action === "reverse" && req.movement) {
    const orig = next.movements.find((m) => m.id === req.movement);
    if (!orig) {
      return {
        dataset: null,
        patch: null,
        report: { ok: false, message: `Movement '${req.movement}' not found.`, movements: [], doc: null, id: req.movement, sent: [], short_orders: [] },
      };
    }
    const alreadyReversed = next.movements.some((m) => m.note === `Reversal of ${orig.id}`);
    if (alreadyReversed || String(orig.note || "").startsWith("Reversal of ")) {
      return {
        dataset: null,
        patch: null,
        report: { ok: false, message: `Movement '${orig.id}' has already been reversed.`, movements: [], doc: null, id: orig.id, sent: [], short_orders: [] },
      };
    }
    const sign =
      orig.type === "receipt" || orig.type === "opening" || orig.type === "return" || orig.type === "adjustment"
        ? -1
        : 1;
    if (orig.type === "status") throw new PostingRefused(`${orig.id} changed what the stock may be used for, not how much there is. Set it right under Quality.`);
    undoDocuments(next, orig);
    adjustStock(next, orig.location, orig.product, sign * orig.qty);
    pushMov("adjustment", orig.location, orig.product, sign * orig.qty, orig.reference ?? null, `Reversal of ${orig.id}`);
    reopen(next, orig);
    return {
      dataset: next,
      patch: null,
      report: { ok: true, message: `Reversed movement ${orig.id}.`, movements: createdMovIds, doc: null, id: orig.id, sent: [], short_orders: [] },
    };
  }

  return {
    dataset: null,
    patch: null,
    report: { ok: false, message: `This server cannot do '${action}' yet. Nothing was changed.`, movements: [], doc: null, id: null, sent: [], short_orders: [] },
  };
}

/** What a posting did to other documents goes back with it, or the reversal is refused when it is too late for that. */
function undoDocuments(ds: Dataset, m: Moves[number]): void {
  const billed = (ds.invoices ?? []).find((i) => !i.cancelled && i.lines.some((l) => l.movements?.includes(m.id)));
  if (billed) throw new PostingRefused(`${m.id} is on invoice ${billed.id}. Cancel the invoice first, or take the goods back as a customer return.`);
  for (const d of ds.deliveries ?? []) {
    if (!d.movements?.includes(m.id)) continue;
    d.movements = d.movements.filter((x) => x !== m.id);
    if (d.movements.length) d.lines = d.lines.filter((l) => l.order !== m.reference);   // the rest did leave
    else Object.assign(d, { issued_on: null, pod_on: null, pod_by: "", pod_note: "" });
  }
  if (m.type !== "receipt") return;
  const ret = (ds.returns ?? []).find((r) => r.movements?.includes(m.id));
  if (ret?.credit_note) throw new PostingRefused(`${ret.id} is already credited (${ret.credit_note}). Cancel the credit note first.`);
  if (ret?.stock_type === "blocked") {
    const lp = (ds.location_products ?? []).find((x) => x.location === m.location && x.product === m.product) as { blocked_qty?: number } | undefined;
    if (lp) lp.blocked_qty = Math.max(0, r3((lp.blocked_qty ?? 0) - m.qty));
  }
  if (ret) Object.assign(ret, { received_on: null, received_qty: null, movements: [] });
  // an inspection lot of goods that never came has nothing left to inspect
  let left = m.qty;
  for (const l of getQualityLots(ds).filter((x) => x.status !== "closed" && x.order_ref === m.reference && x.location === m.location && x.product === m.product).reverse()) {
    const off = Math.min(left, l.remaining_qty);
    l.remaining_qty = r3(l.remaining_qty - off);
    if (l.remaining_qty <= 1e-6) l.status = "closed";
    left = r3(left - off);
  }
}

/** A reversed receipt, delivery or issue leaves that much open on its order again; an order it had closed comes back. */
function reopen(ds: Dataset, m: Moves[number]): void {
  const sale = m.type === "sale";
  if (!m.reference || !(sale || m.type === "receipt" || m.type === "issue" || m.type === "transfer_out")) return;
  const list = (sale ? (ds.demand ??= []) : (ds.receipts ??= [])) as (OpenReceipt & { id?: string | null })[];
  const main = (o: { product: string; location: string }) => o.product === m.product && (sale || o.location === m.location);
  let order = list.find((o) => o.id === m.reference);
  if (!order && (sale || m.type === "receipt")) {
    const at = (ds.closed_orders ?? []).findIndex((c) => c.id === m.reference && c.source_order && main(c));
    if (at < 0) return;
    order = ds.closed_orders!.splice(at, 1)[0].source_order as unknown as OpenReceipt;
    list.push(order);
  }
  if (!order) return;
  if ((sale || m.type === "receipt") && main(order)) order.qty = r3(order.qty + m.qty);
  else if (!sale && m.type !== "receipt") drawReservation(order, m.location, m.product, -m.qty);
  if (sale) {
    const lane = (ds.lanes ?? []).find((l) => l.origin === m.location && l.destination === (order as { location: string }).location);
    const ship_date = m.date, transit = Math.min(...(lane?.modes ?? []).map((x) => x.transit_days ?? 0), Infinity);
    ds.confirmations = [...(ds.confirmations ?? []), { order: m.reference, ship_from: m.location, ship_date, date: addDays(ship_date, Number.isFinite(transit) ? transit : 0), qty: m.qty, method: "atp", goods_issue: ship_date }];
    const row = (ds.history ?? []).filter((h) => h.from_journal && h.product === m.product && h.date === m.date && h.qty === m.qty).pop();
    if (row) ds.history!.splice(ds.history!.indexOf(row), 1);
  }
}

/** Post what happened in the warehouse or on the line. What cannot be true (more taken than is there) is refused whole. */
export function postActual(ds: Dataset, req: Parameters<typeof post>[1]): S["PoActionResponse"] {
  try {
    return post(ds, req);
  } catch (e) {
    if (!(e instanceof PostingRefused)) throw e;
    return { dataset: null, patch: null, report: { ok: false, message: e.message, movements: [], doc: null, id: req.order ?? null, sent: [], short_orders: [] } };
  }
}

/** The goods issue of a delivery: every line posted from its place, all or nothing. */
export function issueDelivery(ds: Dataset, id: string, date: string): S["PoActionResponse"] {
  const failed = (message: string) => ({ dataset: null, patch: null, report: { ok: false, message, movements: [], doc: null, id, sent: [], short_orders: [] } });
  const d = (ds.deliveries ?? []).find((x) => x.id === id);
  if (!d) return failed(`Delivery ${id} not found.`);
  if (d.issued_on) return failed(`Delivery ${id} left on ${d.issued_on}.`);
  let next = ds;
  const movements: string[] = [];
  for (const l of d.lines) {
    const qty = l.picked ?? l.qty;
    if (qty <= 0) continue;
    const r = postActual(next, { action: "deliver", order: l.order, qty, ship_from: d.ship_from, date, final: l.final });
    if (!r.report.ok || !r.dataset) return failed(`${id}, order ${l.order}: ${r.report.message}`);
    next = r.dataset;
    movements.push(...r.report.movements);
  }
  if (!movements.length) return failed(`Nothing on ${id} was picked.`);
  Object.assign(next.deliveries!.find((x) => x.id === id)!, { issued_on: date, movements });
  return { dataset: next, patch: null, report: { ok: true, message: `Delivery ${id} left ${d.ship_from}.`, movements, doc: null, id, sent: [], short_orders: [] } };
}

export function rollForward(ds: Dataset, asOf: string): S["RollResponse"] {
  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  const fromDate = next.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const toDate = asOf && asOf > fromDate ? asOf : addDays(fromDate, 7);

  const stockChanges: S["StockChange"][] = [];
  const orderChanges: S["OrderChange"][] = [];
  const closedList: S["ClosedOrder"][] = [];
  const accuracyRecords: S["AccuracyRecord"][] = [];
  let forecastDropped = 0;
  let forecastProrated = 0;
  let historyAdded = 0;
  let confirmationsTrimmed = 0;

  // 1. Capture forecast vs actual shipments in [fromDate, toDate) to build closed-loop accuracy records
  const fcByKey = new Map<string, number>();
  const keptDemand: NonNullable<Dataset["demand"]> = [];
  for (const d of next.demand ?? []) {
    if (d.kind === "forecast") {
      if (d.date < toDate) {
        const key = `${d.location}|${d.product}`;
        const pDays = Math.max(1, d.period_days ?? 7);
        const endDate = addDays(d.date, pDays - 1);
        if (endDate < toDate) {
          fcByKey.set(key, (fcByKey.get(key) ?? 0) + d.qty);
          forecastDropped += 1;
        } else {
          // Prorate period straddling toDate
          const elapsed = Math.max(0, diffDays(d.date, toDate));
          const remDays = Math.max(1, pDays - elapsed);
          const elapsedQty = Math.round(d.qty * (elapsed / pDays) * 100) / 100;
          const remQty = Math.max(0, Math.round((d.qty - elapsedQty) * 100) / 100);
          fcByKey.set(key, (fcByKey.get(key) ?? 0) + elapsedQty);
          keptDemand.push({ ...d, date: toDate, qty: remQty, period_days: remDays });
          forecastProrated += 1;
        }
        continue;
      }
    }
    keptDemand.push(d);
  }
  next.demand = keptDemand;

  // Actuals shipped in [fromDate, toDate) from movements + history
  const actByKey = new Map<string, number>();
  for (const h of next.history ?? []) {
    if (h.date >= fromDate && h.date < toDate) {
      const k = `${h.location}|${h.product}`;
      actByKey.set(k, (actByKey.get(k) ?? 0) + h.qty);
    }
  }
  const allAccKeys = new Set([...fcByKey.keys(), ...actByKey.keys()]);
  if (!next.accuracy) next.accuracy = [];
  for (const k of allAccKeys) {
    const [location, product] = k.split("|");
    const fcQty = Math.round((fcByKey.get(k) ?? 0) * 100) / 100;
    const actQty = Math.round((actByKey.get(k) ?? 0) * 100) / 100;
    const rec: S["AccuracyRecord"] = {
      location,
      product,
      start: fromDate,
      end: toDate,
      forecast: fcQty,
      actual: actQty,
    };
    next.accuracy.push(rec);
    accuracyRecords.push(rec);
    if (actQty > 0 && !(next.history ?? []).some((h) => h.location === location && h.product === product && h.date >= fromDate && h.date < toDate)) {
      if (!next.history) next.history = [];
      next.history.push({
        location,
        product,
        date: fromDate,
        qty: actQty,
        promo: false,
        lost_qty: 0,
        stockout: false,
        from_journal: true,
      } as NonNullable<Dataset["history"]>[number]);
      historyAdded += 1;
    }
  }

  // 2. Trim expired confirmations for orders no longer open
  const openSoIds = new Set((next.demand ?? []).filter((d) => d.kind === "sales_order").map((d) => d.id));
  if (next.confirmations) {
    const beforeLen = next.confirmations.length;
    next.confirmations = next.confirmations.filter((c) => openSoIds.has(c.order));
    confirmationsTrimmed = beforeLen - next.confirmations.length;
  }

  // 3. Advance planning_start to toDate
  next.settings.planning_start = toDate;

  return {
    dataset: next,
    patch: null,
    report: {
      ok: true,
      from_date: fromDate,
      to_date: toDate,
      stock: stockChanges,
      orders: orderChanges,
      closed: closedList,
      accuracy: accuracyRecords,
      forecast_dropped: forecastDropped,
      forecast_prorated: forecastProrated,
      history_added: historyAdded,
      confirmations_trimmed: confirmationsTrimmed,
      warnings: [],
      firmed: [],
      purchase_orders: [],
    },
  };
}

export function createPurchaseOrders(
  ds: Dataset,
  lines: { requisition_id?: string; id?: string; source_id?: string | null; qty?: number | null }[],
  orderDate?: string | null,
): S["CreatePoResponse"] {
  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  const view = runPurchasing(ds);
  const reqById = new Map(view.requisitions.map((r) => [r.id, r]));
  const srcById = new Map((next.purchasing_sources ?? []).map((p) => [p.id, p]));
  const start = orderDate || next.settings?.planning_start || new Date().toISOString().slice(0, 10);

  if (!next.purchase_orders) next.purchase_orders = [];
  if (!next.receipts) next.receipts = [];
  const existingPoIds = new Set(next.purchase_orders.map((p) => p.id));
  const existingRecIds = new Set(next.receipts.map((r) => r.id));

  // Group selected lines by supplier|location|currency
  const groups = new Map<string, { supplier: string; location: string; currency: string; items: { reqId: string; product: string; qty: number; price: number; dueDate: string; sourceId: string }[] }>();
  const skipped: Record<string, string> = {};

  for (const ln of lines ?? []) {
    const reqId = (ln.requisition_id || ln.id || "").trim();
    const req = reqId ? reqById.get(reqId) : undefined;
    if (!req) {
      skipped[reqId || "(missing id)"] = "Requisition not found in current plan.";
      continue;
    }
    const src = srcById.get(ln.source_id || req.source_id);
    const supplier = src?.supplier || req.supplier;
    const currency = src?.currency || req.currency || next.settings?.currency || "INR";
    const price = src?.price ?? req.price;
    const qty = ln.qty ?? req.qty;
    if (!(qty > 0)) {
      skipped[req.id] = "The quantity must be more than 0.";
      continue;
    }
    const key = `${supplier}|${req.location}|${currency}`;
    if (!groups.has(key)) groups.set(key, { supplier, location: req.location, currency, items: [] });
    groups.get(key)!.items.push({
      reqId: req.id,
      product: req.product,
      qty,
      price,
      dueDate: req.due_date,
      sourceId: src?.id || req.source_id,
    });
  }

  const created: S["CreatedPo"][] = [];
  const lineMap: Record<string, string> = {};

  for (const g of groups.values()) {
    let seq = next.purchase_orders.length + 1;
    let poId = `PO-${String(seq).padStart(4, "0")}`;
    while (existingPoIds.has(poId)) {
      seq += 1;
      poId = `PO-${String(seq).padStart(4, "0")}`;
    }
    existingPoIds.add(poId);

    const poLines: string[] = [];
    let totalVal = 0;
    for (let i = 0; i < g.items.length; i++) {
      const it = g.items[i];
      let rId = `${poId}-${i + 1}`;
      while (existingRecIds.has(rId)) rId += "x";
      existingRecIds.add(rId);

      next.receipts.push({
        id: rId,
        kind: "purchase",
        location: g.location,
        product: it.product,
        qty: it.qty,
        ordered_qty: it.qty,
        due_date: it.dueDate,
        source: it.sourceId || g.supplier,
        planned_as: it.reqId,
        po: poId,
        price: it.price,
        scheduled: false,
        erp_ref: "",
        erp_sent: "",
        erp_generation: "",
      });

      poLines.push(rId);
      lineMap[it.reqId] = rId;
      totalVal += toCompanyCurrency(next, it.qty * it.price, g.currency);
    }

    next.purchase_orders.push({
      id: poId,
      kind: "standard",
      supplier: g.supplier,
      location: g.location,
      order_date: start,
      currency: g.currency,
      approved: true,
      vendor_reference: "",
      note: "",
      erp_ref: "",
      erp_sent: "",
      erp_generation: "",
    });

    created.push({
      id: poId,
      supplier: g.supplier,
      location: g.location,
      currency: g.currency,
      value: Math.round(totalVal * 100) / 100,
      lines: poLines,
      approved: true,
      notes: [],
    });
  }

  return {
    dataset: next,
    patch: null,
    report: {
      ok: true,
      created,
      lines: lineMap,
      skipped,
    },
  };
}

export function createOneOffPo(
  ds: Dataset,
  sourceId: string,
  qty: number,
  dueDate?: string | null,
): S["CreatePoResponse"] {
  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  const src = (next.purchasing_sources ?? []).find((p) => p.id === sourceId);
  if (!src || qty <= 0) {
    return {
      dataset: null,
      patch: null,
      report: { ok: false, created: [], lines: {}, skipped: { [sourceId]: "Purchasing source not found or qty <= 0." } },
    };
  }
  const start = next.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const due = dueDate || addDays(start, Math.max(1, src.lead_time_days));
  if (!next.purchase_orders) next.purchase_orders = [];
  if (!next.receipts) next.receipts = [];

  let seq = next.purchase_orders.length + 1;
  let poId = `PO-${String(seq).padStart(4, "0")}`;
  const existingPo = new Set(next.purchase_orders.map((p) => p.id));
  while (existingPo.has(poId)) {
    seq += 1;
    poId = `PO-${String(seq).padStart(4, "0")}`;
  }
  const lineId = `${poId}-1`;

  next.purchase_orders.push({
    id: poId,
    kind: "standard",
    supplier: src.supplier,
    location: src.location,
    order_date: start,
    currency: src.currency || next.settings?.currency || "INR",
    approved: true,
    vendor_reference: "",
    note: "",
    erp_ref: "",
    erp_sent: "",
    erp_generation: "",
  });

  next.receipts.push({
    id: lineId,
    kind: "purchase",
    location: src.location,
    product: src.product,
    qty,
    ordered_qty: qty,
    due_date: due,
    source: src.id,
    po: poId,
    price: src.price ?? 0,
    scheduled: false,
    erp_ref: "",
    erp_sent: "",
    erp_generation: "",
  });

  const val = Math.round(toCompanyCurrency(next, qty * (src.price ?? 0), src.currency) * 100) / 100;
  return {
    dataset: next,
    patch: null,
    report: {
      ok: true,
      created: [
        {
          id: poId,
          supplier: src.supplier,
          location: src.location,
          currency: src.currency || next.settings?.currency || "INR",
          value: val,
          lines: [lineId],
          approved: true,
          notes: [],
        },
      ],
      lines: { [sourceId]: lineId },
      skipped: {},
    },
  };
}
