import {
  addDays,
  diffDays, leftOfForecast, shareOfPeriod,
} from "./core.ts";
import { attachQmLotInPlace, getQualityLots } from "./quality.ts";
import { sellingPriceOf } from "./core.ts";
import { signedQty } from "./stockbooks.ts";
import { reversalTarget } from "./reversals.ts";
import { isDay } from "./say.ts";
import { undoReturn } from "./buying.ts";
import { cameIn, deliveryLimits, purchaseLines, rateKnown, receivedCost, supplierOf } from "./purchases.ts";
import { Refused } from "../refused.ts";
import type { Dataset, S } from "../types.ts";
import { partsList } from "./firm.ts";
import { transitWholeDays } from "./plan/leadtime.ts";
import { countDocument, countStock } from "./counting.ts";
import { settleRework } from "./rework.ts";
import { changeKind, lotsAt, pieceFields, PostingRefused, putIn, r3, readyStock, receivedBatch, record, recordKind, serialsIn, serialsOut, takeOut, type Kind, type Piece, type TakeOptions } from "./stocklots.ts";

export { PostingRefused };

// ---------------------------------------------------------------------------
// Closed-Loop Execution Engine:
// - BOM component usage calculation (/api/actuals/production-usage)
// - Goods movement posting & backflushing (/api/actuals/post)
// - Closed-loop rolling horizon & forecast accuracy logging (/api/actuals/roll)
// ---------------------------------------------------------------------------

type OpenReceipt = NonNullable<Dataset["receipts"]>[number];
type Demand = NonNullable<Dataset["demand"]>[number];
type Confirmation = NonNullable<Dataset["confirmations"]>[number];
type Moves = NonNullable<Dataset["movements"]>;

/** Where a transfer leaves from: its reservation at the origin, else its lane, else the place it names. */
export function transferOrigin(ds: Dataset, rec: OpenReceipt): string | null {
  const held = (rec.reservations ?? []).find((v) => v.product === rec.product && v.location !== rec.location)?.location;
  const named = (rec as { origin?: string | null }).origin;   // older files name the place itself
  const from = held ?? named ?? (ds.lanes ?? []).find((l) => l.id === rec.source)?.origin ?? rec.source ?? null;
  return (ds.locations ?? []).some((l) => l.id === from) ? from : null;
}

/** Where a sales order ships from: where it was promised from, else its own place when that holds stock (a depot sends out what is ordered there), else the
 *  customer's first route. */
export function shipsFrom(ds: Dataset, d: { id?: string | null; location: string; product: string }): string | null {
  const promised = (ds.confirmations ?? []).filter((c) => c.order === d.id).sort((a, b) => a.ship_date.localeCompare(b.ship_date))[0]?.ship_from;
  const stocks = (id: string) => (ds.locations ?? []).some((l) => l.id === id && l.type !== "customer" && l.type !== "supplier");
  return promised ?? (stocks(d.location) ? d.location : (ds.lanes ?? []).filter((l) => l.destination === d.location && (!l.products?.length || l.products.includes(d.product)) && stocks(l.origin)).sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1))[0]?.origin ?? null);
}

/** Days on the road between two places for a product, the way the plan and the promise go: the route's usual one. */
const daysThere = (ds: Dataset, from: string, to: string, product: string): number => {
  const routes = (ds.lanes ?? []).filter((l) => l.origin === from && l.destination === to && l.modes?.length && (!l.products?.length || l.products.includes(product))).sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1)), modes = routes[0]?.modes;
  return transitWholeDays((modes?.find((m) => m.default) ?? modes?.[0])?.transit_days ?? 0);
};

/** Movements that were taken back, by their id. */
export const reversedMoves = (ds: Dataset): Set<string> => new Set((ds.movements ?? []).flatMap((m) => reversalTarget(m) ?? []));

/** When the goods of each customer order got there, first to last: the day the customer signed, else the day they left and the usual days on the road. */
export function arrivals(ds: Dataset): Map<string, { on: string; qty: number }[]> {
  const back = reversedMoves(ds), signed = new Map((ds.deliveries ?? []).flatMap((d) => (d.pod_on ? (d.movements ?? []).map((m) => [m, d.pod_on!] as const) : []))), out = new Map<string, { on: string; qty: number }[]>();
  for (const m of ds.movements ?? []) {
    if (m.type !== "sale" || !m.reference || reversalTarget(m) || back.has(m.id)) continue;
    const on = signed.get(m.id) ?? (m.counterparty ? addDays(m.date, daysThere(ds, m.location, m.counterparty, m.product)) : m.date);
    const list = out.get(m.reference);
    if (list) list.push({ on, qty: m.qty }); else out.set(m.reference, [{ on, qty: m.qty }]);
  }
  for (const all of out.values()) all.sort((a, b) => a.on.localeCompare(b.on));
  return out;
}

/** Units of an order moved so far in one direction, reversals taken off. */
export function movedOn(ds: Dataset, order: string, type: Moves[number]["type"], location: string, product: string): number {
  const back = reversedMoves(ds);
  return r3((ds.movements ?? []).filter((m) => m.reference === order && m.type === type && m.location === location
    && m.product === product && !back.has(m.id)).reduce((s, m) => s + m.qty, 0));
}

/** Goods an open order has now drawn no longer wait for it in stock (a negative quantity puts them back). */
export function drawReservation(rec: OpenReceipt, location: string, product: string, qty: number): void {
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
  // a part needed once per order is taken with the first units made
  const good = qty != null && qty > 0 ? qty : rec.qty, begun = (rec.ordered_qty ?? rec.qty) - rec.qty > 1e-6;
  return (partsList(ds, { ...rec, qty: rec.ordered_qty ?? rec.qty }) ?? [])
    .map((n) => ({ location: n.location || rec.location, product: n.product, qty: r3(n.per_unit * good + (begun ? 0 : n.per_order)) })).filter((u) => u.qty > 0);
}

/** What the job-work steps know and a request can't claim. */
export interface Internal {
  /** Goods back from a job worker: how much of each part was used up from the challans instead of from stock. */
  covered?: Record<string, number>;
  /** The challan taking back its own issue. */
  challan?: string;
}

function post(
  ds: Dataset,
  req: {
    action: string;
    order?: string | null;
    qty?: number | null;
    date?: string | null;
    final?: boolean;
    /** Why more than was ordered is kept. */
    over_reason?: string | null;
    usage?: S["UsageInput"][] | null;
    counts?: S["CountInput"][] | null;
    ship_from?: string | null;
    location?: string | null;
    product?: string | null;
    movement?: string | null;
    note?: string;
    stock_type?: S["StockType"] | null;
    to_type?: S["StockType"] | null;
    batch?: string | null;
    expires_on?: string | null;
    supplier_batch?: string | null;
    serials?: string[] | null;
    doc?: string | null;
    nodes?: { location: string; product: string }[] | null;
    block?: boolean;
    book_basis?: "frozen" | "at_count";
    uncounted_zero?: boolean;
    review_reason?: string;
    classes?: ("A" | "B" | "C")[] | null;
    counted_by?: string | null;
    /** False when the quantity comes from another system: a correction, not somebody's count. */
    sheet?: boolean;
  },
  own: Internal,
): S["PoActionResponse"] {
  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  if (!next.movements) next.movements = [];
  if (!next.receipts) next.receipts = [];
  if (!next.demand) next.demand = [];
  // what is undone was done first: a reversal is never dated before it
  const undone = req.action === "reverse" ? next.movements.find((m) => m.id === req.movement)?.date ?? "" : "", said = req.date || next.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const postDate = undone > said ? undone : said;
  const createdMovIds: string[] = [];

  type Type = Moves[number]["type"];
  type More = { unit_cost?: number; counterparty?: string; reference?: string | null; note?: string };
  const done = (message: string, more: Partial<S["PoActionResponse"]["report"]> = {}): S["PoActionResponse"] => ({ dataset: next, patch: null, report: { ok: true, message, movements: createdMovIds, doc: null, id: null, sent: [], short_orders: [], ...more } });
  const put = (type: Type, location: string, product: string, p: Piece, more: More, serials: string[] = []) => {
    createdMovIds.push(record(next, { note: req.note ?? "", ...more, type, date: postDate, location, product, qty: p.qty, ...pieceFields(p), ...(serials.length ? { serials } : {}) } as Parameters<typeof record>[1]));
  };
  /** Stock out of a place, a movement for each batch it came from. */
  const out = (type: Type, location: string, product: string, qty: number, more: More = {}, o: TakeOptions = {}): Piece[] => {
    const before = (next.location_products ?? []).find((x) => x.location === location && x.product === product)?.on_hand ?? 0, serials = serialsOut(next, location, product, qty, before, product === req.product || type === "sale" || type === "transfer_out" ? req.serials : null);
    const pieces = takeOut(next, location, product, qty, { on: postDate, ...o });
    for (const p of pieces) put(type, location, product, p, more, serials.splice(0, Math.ceil(p.qty)));
    return pieces;
  };
  /** Stock into a place. Goods to be inspected first get their inspection lot. */
  const into = (type: Type, location: string, product: string, p: Piece, more: More = {}, serials: string[] = []) => {
    putIn(next, location, product, p.qty, p.stock_type);
    put(type, location, product, p, more, serials);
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
    const bought = rec.kind === "purchase", limits = bought ? deliveryLimits(next, rec, rQty, req.over_reason ?? "") : null, supplier = bought ? supplierOf(next, rec.po, rec.source) : "", cost = bought ? receivedCost(next, rec) : null;
    if (limits?.refused) throw new PostingRefused(`${limits.refused} Nothing was posted.`);

    let note = "";
    const kept = limits && limits.extra > 1e-6 ? [req.note, `${limits.extra} more than ordered${req.over_reason?.trim() ? `: ${req.over_reason.trim()}` : ""}`].filter(Boolean).join(". ") : null;
    if (kept) note += ` ${limits!.extra} more than ordered came in and count on the supplier's invoice.`;
    const abroad = bought ? purchaseLines(next).get(rec.id)?.currency : undefined;
    if (abroad && !rateKnown(next, abroad)) note += ` No exchange rate is set for ${abroad}: the goods have no value in the books until one is entered (Setup, company).`;
    const from = rec.kind === "transfer" ? transferOrigin(next, rec) : null;
    if (from) {
      const missing = r3(movedOn(next, rec.id, "receipt", rec.location, rec.product) + rQty - movedOn(next, rec.id, "transfer_out", from, rec.product));
      if (missing > 1e-6) {
        out("transfer_out", from, rec.product, missing, { reference: rec.id, note: "Shipped on arrival (no dispatch was posted)" });
        drawReservation(rec, from, rec.product, missing);
        note = ` ${missing} taken out of ${from}, which had not shipped them yet.`;
      }
    }

    const inspect = !!(next.products ?? []).find((p) => p.id === rec.product)?.inspect_on_receipt;
    const more = { reference: rec.id, ...(cost ? { unit_cost: cost } : {}), ...(supplier ? { counterparty: supplier } : {}), ...(kept ? { note: kept } : {}) };
    const spawned: string[] = [];
    if (rec.id.startsWith("RWK-")) {   // reworked goods never left the stock count: they only stop being blocked
      if (rQty > rec.qty + 1e-6) throw new PostingRefused(`Only ${rec.qty} remain on rework order ${rec.id}, not ${rQty}. Nothing was posted.`);
      createdMovIds.push(...recordKind(next, changeKind(next, rec.location, rec.product, rQty, "blocked", "unrestricted", { batch: rec.batch ?? undefined }), "unrestricted", { date: postDate, location: rec.location, product: rec.product, reference: rec.id, note: "Rework done: blocked stock is ready again" }));
    } else {
      const kind: Kind = inspect ? "quality" : req.stock_type ?? "unrestricted";
      // a transfer arrives in the batches it left with; anything else gets the batch named, or a number of its own
      const pieces: Piece[] = from ? onTheWay(next, rec.id, from, rec.location, rec.product, rQty).map((p) => ({ ...p, stock_type: kind })) : [{ batch: receivedBatch(next, rec.product, postDate, req), stock_type: kind, qty: rQty }];
      const serials = from ? shippedSerials(next, rec.id, from, rec.location, rec.product, rQty) : serialsIn(next, rec.product, rQty, req.serials);
      for (const p of pieces) {
        into("receipt", rec.location, rec.product, p, more, serials.splice(0, Math.ceil(p.qty)));
        if (kind === "quality") spawned.push(attachQmLotInPlace(next, { location: rec.location, product: rec.product, qty: p.qty, batch: p.batch ?? undefined, origin: rec.kind === "production" ? "production_receipt" : "purchase_receipt",
          order_ref: rec.id, counterparty: supplier || (rec.source ?? null), date: postDate, note: `Opened on receipt of ${rec.id}` }).id);
      }
      if (pieces[0]?.batch && !req.batch && !from) note += ` Batch ${pieces[0].batch}${expiryOf(next, rec.product, pieces[0].batch)}.`;
    }

    // a production order uses its parts up when its goods come in: what was entered, or what the parts list says
    if (rec.kind === "production" && !rec.id.startsWith("RWK-")) {
      const entered = !!req.usage?.length, listed = getProductionUsage(next, rec.id, rQty);
      const usageList = entered ? req.usage!.map((u) => ({ location: listed.find((n) => n.product === u.product)?.location ?? rec.location, product: u.product, qty: Number(u.qty) })) : listed.map((u) => ({ ...u, qty: r3(Math.max(0, u.qty - (own.covered?.[u.product] ?? 0))) }));
      const outside = entered || own.covered ? undefined : (next.challans ?? []).find((c) => c.order === rec.id && !c.closed_on && !c.cancelled && c.lines.some((l) => listed.some((u) => u.product === l.product)));
      if (outside) throw new PostingRefused(`Parts of ${rec.id} are at a job worker on ${outside.id}. Take the goods back under Outside work, so that the parts are used up there, or say here what was used.`);
      for (const u of usageList) {
        if (!Number.isFinite(u.qty) || u.qty < 0) throw new PostingRefused(`The quantity of ${u.product} used must be 0 or more. Nothing was posted.`);
        if (u.qty === 0) continue;
        out("issue", u.location, u.product, u.qty, { reference: rec.id, note: entered ? USED : "Used by the parts list" });
        drawReservation(rec, u.location, u.product, u.qty);
      }
      const made = (next.production_sources ?? []).find((p) => p.id === rec.source);
      for (const co of made?.co_products ?? []) {
        const n = r3((co.qty * rQty) / (made?.output_qty || 1));
        if (n <= 0) continue;
        const coInspect = !!(next.products ?? []).find((p) => p.id === co.product)?.inspect_on_receipt;
        const coKind: Kind = coInspect ? "quality" : "unrestricted";
        const coBatch = receivedBatch(next, co.product, postDate);
        into("receipt", rec.location, co.product, { batch: coBatch, stock_type: coKind, qty: n }, { reference: rec.id, note: `Co-product of ${rec.product}` }, serialsIn(next, co.product, n));
        if (coInspect) spawned.push(attachQmLotInPlace(next, { location: rec.location, product: co.product, qty: n, batch: coBatch ?? undefined, origin: "production_receipt", order_ref: rec.id, date: postDate, note: `Opened on co-product receipt of ${rec.id}` }).id);
      }
    }

    // Decrement or close open receipt
    const remaining = Math.max(0, Math.round((rec.qty - rQty) * 1000) / 1000);
    const short = remaining > 1e-6 && (req.final || limits?.closes);
    if (remaining <= 1e-6 || short) {
      if (short) note += ` ${rec.id} is closed ${remaining} short${req.final ? "" : ", within the supplier's tolerance"}.`;
      if (!next.closed_orders) next.closed_orders = [];
      next.closed_orders.push({
        kind: rec.kind,
        id: rec.id,
        location: rec.location,
        product: rec.product,
        counterparty: bought ? supplier : from ?? rec.source ?? null,
        ...(bought ? { po: rec.po ?? null, price: rec.price ?? null, confirmed_date: rec.confirmed_date ?? null } : {}),
        ordered_qty: rec.ordered_qty ?? rec.qty,
        delivered_qty: r3((rec.ordered_qty ?? rec.qty) - rec.qty + rQty),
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

    return done(`Received ${rQty} of ${rec.product} at ${rec.location}${spawned.length ? `, held in inspection lot ${spawned.join(", ")}` : ""}.${note}`,
      { id: rec.id, short_orders: short ? shortOrders(next, rec.location, rec.product, postDate) : [] });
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
    dem.price ??= sellingPriceOf(next, dem.location, dem.product);   // billed at the price of the day it left
    out("sale", shipFrom, dem.product, shipQty, { reference: dem.id, counterparty: dem.location, note: `Delivered to ${dem.location}` }, { batch: req.batch, until: addDays(postDate, daysThere(next, shipFrom, dem.location, dem.product)) });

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
    // the promise is kept for what left, from that place first, then the earliest: the rest of it still holds
    let gone = rem <= 1e-6 || req.final ? Infinity : shipQty;
    const met: Confirmation[] = [];
    next.confirmations = (next.confirmations ?? []).filter((c) => c.order === dem.id).sort((a, b) => Number(b.ship_from === shipFrom) - Number(a.ship_from === shipFrom) || a.ship_date.localeCompare(b.ship_date)).reduce((all, c) => {
      const off = Math.min(gone, c.qty);
      gone -= off;
      if (off > 1e-6) met.push({ ...c, qty: r3(off) });
      return off <= 1e-6 ? all : all.flatMap((x) => (x !== c ? [x] : c.qty - off > 1e-6 ? [{ ...c, qty: r3(c.qty - off) }] : []));
    }, next.confirmations ?? []);
    if (met.length) dem.fulfilled_confirmations = [...(dem.fulfilled_confirmations ?? []), ...met];   // deliveries are measured against it
    if (rem <= 1e-6 || req.final) {
      if (!next.closed_orders) next.closed_orders = [];
      next.closed_orders.push({
        kind: "sales",
        id: dem.id || req.order,
        location: dem.location,
        product: dem.product,
        counterparty: dem.location,
        ship_from: shipFrom,
        ordered_qty: dem.ordered_qty ?? r3(dem.qty + earlier),
        delivered_qty: r3(shipQty + earlier),
        due_date: dem.date,
        ...promisedFor(dem),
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
    out("transfer_out", fromLoc, rec.product, sQty, { reference: rec.id }, { batch: req.batch, until: addDays(postDate, daysThere(next, fromLoc, rec.location, rec.product)) });
    drawReservation(rec, fromLoc, rec.product, sQty);
    return done(`Dispatched ${sQty} of ${rec.product} from ${fromLoc}.`, { id: rec.id });
  }

  if (action === "take_back") {   // a customer returns goods: back into stock, held until released unless they go straight to stock
    const { location, product } = req, back = r3(Number(req.qty));
    if (!location || !product || !Number.isFinite(back) || back <= 0) throw new PostingRefused("Say what came back, how many and where to.");
    const kind = req.stock_type ?? "unrestricted", batch = req.batch ? receivedBatch(next, product, postDate, req) : null;
    into("receipt", location, product, { batch, stock_type: kind, qty: back }, { reference: req.order ?? null }, req.serials ?? []);
    if (kind === "quality") attachQmLotInPlace(next, { location, product, qty: back, batch: batch ?? undefined, origin: "customer_return", order_ref: req.order ?? null, date: postDate, note: req.note });
    return done(`${back} of ${product} back at ${location}.`, { id: req.order ?? null });
  }

  if (action === "count") {
    const entries = req.counts ?? (req.location && req.product && req.qty != null ? [{ location: req.location, product: req.product, qty: req.qty, batch: req.batch, stock_type: req.stock_type }] : []);
    const r = countStock(next, entries, { date: postDate, by: req.counted_by ?? null, sheet: req.sheet !== false, note: req.note ?? "" });
    createdMovIds.push(...r.movements);
    return done(r.message, { doc: r.doc });
  }
  if (action === "cycle_count" || action === "count_doc" || action === "count_book" || action === "count_enter" || action === "count_post" || action === "count_cancel") {
    const r = countDocument(next, action, { ...req, date: req.date ?? null }, postDate);
    createdMovIds.push(...r.movements);
    return done(r.message, { doc: r.doc, id: r.doc });
  }

  if (action === "move") {   // the same goods, from now on free to use, held for inspection or blocked
    const { location, product } = req, qty = r3(Number(req.qty)), was = req.stock_type ?? "unrestricted", to = req.to_type;
    if (!location || !product || !Number.isFinite(qty) || qty <= 0) throw new PostingRefused("Say which stock changes, where it is and how much of it.");
    if (!to || to === was) throw new PostingRefused("Say what the stock may be used for from now on.");
    const pieces = changeKind(next, location, product, qty, was, to, { batch: req.batch, on: postDate });
    createdMovIds.push(...recordKind(next, pieces, to, { date: postDate, location, product, note: req.note ?? "" }));
    if (to === "quality") for (const p of pieces) attachQmLotInPlace(next, { location, product, qty: p.qty, batch: p.batch ?? undefined, origin: "stock_audit", date: postDate, note: req.note });
    const word = { unrestricted: "free to use", quality: "held for inspection", blocked: "blocked" }[to];
    return done(`${qty} of ${product} at ${location}${req.batch ? `, batch ${req.batch},` : ""} ${qty === 1 ? "is" : "are"} now ${word}.`);
  }

  if (action === "shorten" && req.order) {
    const rec = next.receipts.find((r) => r.id === req.order), qty = r3(Number(req.qty));
    if (!rec || rec.kind === "purchase") throw new PostingRefused(`${req.order} is not an open production or transfer order. A purchase order is changed under Buying.`);
    const ordered = rec.ordered_qty ?? rec.qty, got = r3(ordered - rec.qty);
    if (!Number.isFinite(qty) || qty <= got + 1e-6) throw new PostingRefused(got > 0 ? `${got} of ${rec.id} are in already, so it can't be made ${Number.isFinite(qty) ? qty : "that"}. To stop there, receive nothing more and close it.` : `To make nothing of ${rec.id}, cancel the order.`);
    if (qty >= ordered - 1e-6) throw new PostingRefused(`${rec.id} is for ${ordered}: shortening makes it smaller.`);
    const left = r3(qty - got), share = left / rec.qty;
    for (const v of rec.reservations ?? []) v.qty = r3(v.qty * share);
    if (got > 0 || rec.ordered_qty != null) rec.ordered_qty = qty;
    rec.qty = left;
    return done(`${rec.id} now makes ${qty} instead of ${ordered}, its parts in proportion. Plan again to cover the rest.`, { id: rec.id });
  }

  if (action === "scrap_expired") {
    const gone = (next.location_products ?? []).filter((lp) => (!req.location || lp.location === req.location) && (!req.product || lp.product === req.product))
      .flatMap((lp) => lotsAt(next, lp.location, lp.product, postDate).filter((l) => l.expired).map((l) => ({ ...l, location: lp.location, product: lp.product })));
    if (!gone.length) throw new PostingRefused("Nothing in stock is past its expiry date.");
    for (const l of gone) out("scrap", l.location, l.product, l.qty, { note: `Expired ${l.expires_on}` }, { from: [l.stock_type], batch: l.batch, expired: true });
    return done(`${gone.length === 1 ? "1 expired batch" : `${gone.length} expired batches`} scrapped: ${gone.slice(0, 4).map((l) => `${l.qty} of ${l.product} (${l.batch}) at ${l.location}`).join(", ")}${gone.length > 4 ? " and others" : ""}.`);
  }

  if (action === "goods_in" || action === "goods_out") {   // goods nobody ordered here: found, given, a sample; or taken for the company's own use
    const { location, product } = req, qty = r3(Number(req.qty)), why = (req.note ?? "").trim();
    if (!location || !product || !Number.isFinite(qty) || qty <= 0) throw new PostingRefused("Say which product, where, and how many: more than 0.");
    if (!why) throw new PostingRefused("Say why: goods without an order have nothing else that explains them.");
    if (action === "goods_out") { out("issue", location, product, qty, { reference: null }, { batch: req.batch }); return done(`${qty} of ${product} taken out at ${location}: ${why}.`, { short_orders: shortOrders(next, location, product, postDate) }); }
    const kind: Kind = (next.products ?? []).find((p) => p.id === product)?.inspect_on_receipt ? "quality" : req.stock_type ?? "unrestricted", batch = receivedBatch(next, product, postDate, req);
    into("receipt", location, product, { batch, stock_type: kind, qty }, { reference: null }, serialsIn(next, product, qty, req.serials));
    if (kind === "quality") attachQmLotInPlace(next, { location, product, qty, batch: batch ?? undefined, origin: "stock_audit", date: postDate, note: why });
    return done(`${qty} of ${product} taken in at ${location}: ${why}.${batch ? ` Batch ${batch}.` : ""}`);
  }

  if (action === "scrap") {
    const scrapQty = r3(Number(req.qty));
    if (!req.location || !req.product || !Number.isFinite(scrapQty) || scrapQty <= 0) throw new PostingRefused("Scrap requires location, product, and a finite positive quantity.");
    out("scrap", req.location, req.product, scrapQty, { reference: req.order ?? null }, { from: req.stock_type ? [req.stock_type] : ["unrestricted", "blocked", "quality"], batch: req.batch, expired: true });
    return done(`Scrapped ${scrapQty} of ${req.product} at ${req.location}.`, { short_orders: shortOrders(next, req.location, req.product, postDate) });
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
    const alreadyReversed = next.movements.some((m) => reversalTarget(m) === orig.id);
    if (alreadyReversed || reversalTarget(orig) !== null) {
      return {
        dataset: null,
        patch: null,
        report: { ok: false, message: `Movement '${orig.id}' has already been reversed.`, movements: [], doc: null, id: orig.id, sent: [], short_orders: [] },
      };
    }
    if (orig.type === "status") throw new PostingRefused(`${orig.id} changed what the stock may be used for, not how much there is. Release or block that stock instead.`);
    const kind = heldAs(next, orig), was = signedQty(orig), more: More = { reference: orig.reference ?? null, note: `Reversal of ${orig.id}` };
    if (orig.type === "transfer_out" && orig.reference) {   // what has arrived can't go back to where it left from as well
      const way = stillOnTheWay(next, orig.reference, orig.product), left = Math.min(way.all, way.of.get(orig.batch ?? "") ?? 0);
      if (left < orig.qty - 1e-6) throw new PostingRefused(`${r3(orig.qty - Math.max(0, left))} of the ${orig.qty} that ${orig.id} sent have arrived on ${orig.reference}. Reverse the receipt there first. Nothing was posted.`);
    }
    if (orig.type === "sale" && orig.reference) {   // nor what the customer has sent back already
      const sent = movedOn(next, orig.reference, "sale", orig.location, orig.product) - orig.qty, others = (next.movements ?? []).filter((m) => m.reference === orig.reference && m.type === "sale" && m.location !== orig.location && !reversedMoves(next).has(m.id)).reduce((t, m) => t + m.qty, 0);
      const back = (next.returns ?? []).filter((r) => r.order === orig.reference && r.product === orig.product && r.received_on), came = back.reduce((t, r) => t + (r.received_qty ?? 0), 0);
      if (came > sent + others + 1e-6) throw new PostingRefused(`${came} of ${orig.reference} came back from the customer already (${back.map((r) => r.id).join(", ")}). Reverse that receipt first. Nothing was posted.`);
    }
    if (orig.type === "return") undoReturn(next, orig.id, postDate);
    undoDocuments(next, orig, own.challan);
    const origSerials = [...(orig.serials ?? [])];
    if (was > 0) {   // those goods leave again, from wherever they are kept now
      const back = lotsAt(next, orig.location, orig.product).some((l) => l.batch === orig.batch) ? orig.batch : undefined;
      for (const p of takeOut(next, orig.location, orig.product, was, { from: [kind, ...(["unrestricted", "quality", "blocked"] as Kind[]).filter((k) => k !== kind)], batch: back, expired: true, order: orig.reference }))
        put("adjustment", orig.location, orig.product, { ...p, qty: -p.qty }, more, origSerials.splice(0, Math.ceil(p.qty)));
    } else {   // returned to a supplier: no better than when it left, so it comes back blocked
      const p: Piece = { batch: orig.batch ?? null, stock_type: orig.type === "return" && kind !== "unrestricted" ? "blocked" : kind, qty: -was };
      into("adjustment", orig.location, orig.product, p, more, origSerials);
      if (p.stock_type === "quality") attachQmLotInPlace(next, { location: orig.location, product: orig.product, qty: p.qty, batch: p.batch ?? undefined, origin: "stock_audit", date: postDate, note: more.note });
    }
    reopen(next, orig);
    return done(`Reversed movement ${orig.id}.`, { id: orig.id });
  }

  return {
    dataset: null,
    patch: null,
    report: { ok: false, message: `This server cannot do '${action}' yet. Nothing was changed.`, movements: [], doc: null, id: null, sent: [], short_orders: [] },
  };
}

const USED = "Parts used, as entered";
/** Parts used by a production order that somebody entered (the rest is worked out from the parts list). */
export const usageEntered = (m: Moves[number]): boolean => m.type === "issue" && m.note === USED;

const expiryOf = (ds: Dataset, product: string, batch: string): string => { const on = (ds.batches ?? []).find((b) => b.product === product && b.id === batch)?.expires_on; return on ? `, good until ${on}` : ""; };

/** What of a transfer has left and not arrived, by batch and in all. */
function stillOnTheWay(ds: Dataset, order: string, product: string): { all: number; of: Map<string, number> } {
  const back = reversedMoves(ds), of = new Map<string, number>();
  let all = 0;
  for (const m of ds.movements ?? []) {
    if (m.reference !== order || m.product !== product || back.has(m.id)) continue;
    const n = m.type === "transfer_out" ? m.qty : m.type === "receipt" ? -m.qty : 0;
    if (n) { all = r3(all + n); of.set(m.batch ?? "", r3((of.get(m.batch ?? "") ?? 0) + n)); }
  }
  return { all, of };
}

/** The batches of a transfer that have left and not arrived, for the quantity that comes in. */
function onTheWay(ds: Dataset, order: string, from: string, to: string, product: string, qty: number): Piece[] {
  const back = reversedMoves(ds), left = new Map<string, number>();
  for (const m of ds.movements ?? []) {
    if (m.reference !== order || m.product !== product || back.has(m.id)) continue;
    const n = m.type === "transfer_out" && m.location === from ? m.qty : m.type === "receipt" && m.location === to ? -m.qty : 0;
    if (n) left.set(m.batch ?? "", r3((left.get(m.batch ?? "") ?? 0) + n));
  }
  const pieces: Piece[] = [];
  let need = qty;
  for (const [batch, n] of left) {
    const take = r3(Math.min(need, n));
    if (take > 1e-6) { pieces.push({ batch: batch || null, stock_type: "unrestricted", qty: take }); need = r3(need - take); }
  }
  if (need > 1e-6) pieces.push({ batch: null, stock_type: "unrestricted", qty: need });
  return pieces;
}
function shippedSerials(ds: Dataset, order: string, from: string, to: string, product: string, qty: number): string[] {
  const way = new Set<string>();
  for (const m of ds.movements ?? []) if (m.reference === order && m.product === product) for (const x of m.serials ?? []) if (m.location === from && signedQty(m) < 0) way.add(x); else if (m.location === to || signedQty(m) > 0) way.delete(x);
  return [...way].slice(0, Math.round(qty));
}

/** What the goods of a movement were kept as. Older movements do not say: an open inspection lot or the return tells. */
function heldAs(ds: Dataset, m: Moves[number]): Kind {
  if (m.stock_type) return m.stock_type;
  const back = (ds.returns ?? []).find((r) => r.movements?.includes(m.id))?.stock_type ?? (ds.supplier_returns ?? []).find((r) => r.movement === m.id)?.stock_type;
  return back ?? (m.type === "receipt" && getQualityLots(ds).some((l) => l.status !== "closed" && l.order_ref === m.reference && l.location === m.location && l.product === m.product) ? "quality" : "unrestricted");
}

/** Firm orders that take a part and that stock and open receipts no longer cover when they start, in the order they
 *  start. `can_make` is what the parts left for each cover; `complete_on` says when later receipts bring the rest. */
export function shortOrders(ds: Dataset, location: string, part: string, on?: string): S["ShortOrder"][] {
  const coming = (ds.receipts ?? []).filter((r) => r.location === location && r.product === part && r.qty > 1e-6).map((r) => ({ on: r.confirmed_date ?? r.due_date, qty: r.confirmed_qty != null ? Math.max(0, r.confirmed_qty - ((r.ordered_qty ?? r.qty) - r.qty)) : r.qty })).sort((a, b) => a.on.localeCompare(b.on));
  const users = (ds.receipts ?? []).filter((r) => r.kind !== "purchase").flatMap((r) => (r.reservations ?? []).filter((v) => v.location === location && v.product === part && v.qty > 1e-6).map((v) => ({ r, need: v.qty, on: v.date ?? r.start_date ?? r.due_date }))).sort((a, b) => a.on.localeCompare(b.on) || a.r.id.localeCompare(b.r.id));
  const rows: S["ShortOrder"][] = [];
  let have = readyStock(ds, location, part, undefined, on).ready;
  for (const { r, need, on } of users) {
    while (coming.length && coming[0].on <= on) have = r3(have + coming.shift()!.qty);
    if (need <= have + 1e-6) { have = r3(have - need); continue; }
    const got = Math.max(0, have), whole = (ds.products ?? []).find((p) => p.id === r.product)?.whole_units ?? true, ordered = r.ordered_qty ?? r.qty, more = (r.qty * got) / need;
    let rest = r3(need - got), complete_on: string | null = null;
    have = 0;
    while (coming.length && rest > 1e-6) {   // what comes later completes this order first
      const c = coming[0], n = Math.min(rest, c.qty);
      rest = r3(rest - n); c.qty = r3(c.qty - n);
      if (rest <= 1e-6) complete_on = c.on;
      if (c.qty <= 1e-6) coming.shift();
    }
    rows.push({ order: r.id, product: r.product, part, location, needs: need, available: got, can_make: r3(ordered - r.qty + (whole ? Math.floor(more + 1e-9) : more)), qty: ordered, starts: on, complete_on });
  }
  return rows;
}

/** What a posting did to other documents goes back with it, or the reversal is refused when it is too late for that. */
function undoDocuments(ds: Dataset, m: Moves[number], challan?: string): void {
  for (const c of ds.challans ?? []) {
    if (c.cancelled) continue;
    if (!challan && c.lines.some((l) => l.movements?.includes(m.id))) throw new PostingRefused(`${m.id} sent parts to a job worker on ${c.id}. Take them back there, under Outside work.`);
    const back = (c.returns ?? []).filter((r) => r.movements?.includes(m.id));
    if (back.length) Object.assign(c, { returns: c.returns!.filter((r) => !back.includes(r)), closed_on: null });   // the parts are at the job worker again
  }
  const billed = (ds.invoices ?? []).find((i) => !i.cancelled && i.lines.some((l) => l.movements?.includes(m.id)));
  if (billed) throw new PostingRefused(`${m.id} is on invoice ${billed.id}. Cancel the invoice first, or take the goods back as a customer return.`);
  for (const d of ds.deliveries ?? []) {
    if (!d.movements?.includes(m.id)) continue;
    d.movements = d.movements.filter((x) => x !== m.id);
    if (d.movements.length) {   // the rest did leave
      const left = r3((ds.movements ?? []).filter((x) => d.movements!.includes(x.id) && x.reference === m.reference).reduce((t, x) => t + x.qty, 0));
      d.lines = d.lines.flatMap((l) => (l.order !== m.reference ? [l] : left > 1e-6 ? [{ ...l, picked: left }] : []));
    }
    else Object.assign(d, { issued_on: null, pod_on: null, pod_by: "", pod_note: "" });
  }
  if (m.type !== "receipt") return;
  const back = (ds.supplier_returns ?? []).find((r) => r.order === m.reference);
  if (back) throw new PostingRefused(`Goods of ${m.reference} went back to the supplier (${back.id}). Reverse that return first.`);
  const ret = (ds.returns ?? []).find((r) => r.movements?.includes(m.id));
  if (ret?.credit_note) throw new PostingRefused(`${ret.id} is already credited (${ret.credit_note}). Cancel the credit note first.`);
  if (ret) Object.assign(ret, { received_on: null, received_qty: null, movements: [] });
}

/** Goods that came from another place of the company: taken out of there on the same order. */
const movedElsewhere = (ds: Dataset, m: Moves[number]) => m.type === "receipt" && (ds.movements ?? []).some((x) => x.type === "transfer_out" && x.reference === m.reference && x.product === m.product);

/** A reversed receipt, delivery or issue leaves that much open on its order again; an order it had closed comes back. */
function reopen(ds: Dataset, m: Moves[number]): void {
  const sale = m.type === "sale";
  if (!m.reference || !(sale || m.type === "receipt" || m.type === "issue" || m.type === "transfer_out")) return;
  const list = (sale ? (ds.demand ??= []) : (ds.receipts ??= [])) as (OpenReceipt & { id?: string | null })[];
  const main = (o: { product: string; location: string }) => o.product === m.product && (sale || o.location === m.location);
  let order = list.find((o) => o.id === m.reference), extra = 0;
  if (!order && (sale || m.type === "receipt")) {
    const at = (ds.closed_orders ?? []).findIndex((c) => c.id === m.reference && c.source_order && main(c));
    if (at < 0) {
      if (movedElsewhere(ds, m)) throw new PostingRefused(`${m.reference}, the transfer these goods came on, is not on record any more, so they would be neither here nor on the way. Post what is really in stock as a count instead. Nothing was posted.`);
      return;
    }
    const c = ds.closed_orders![at], left = cameIn(ds).get(`${c.id}|${c.product}`) ?? 0;   // the reversal is in the journal already
    if (!sale) extra = Math.max(0, r3(Math.max(c.delivered_qty, left + m.qty) - c.ordered_qty));
    if (extra >= m.qty - 1e-6) { c.delivered_qty = r3(c.ordered_qty + extra - m.qty); return; }   // as much as was ordered is still here
    order = ds.closed_orders!.splice(at, 1)[0].source_order as unknown as OpenReceipt;
    list.push(order);
  }
  if (!order) return;
  if ((sale || m.type === "receipt") && main(order)) order.qty = r3(order.qty + m.qty - extra);
  else if (!sale && m.type !== "receipt") drawReservation(order, m.location, m.product, -m.qty);
  if (sale) {
    // what was confirmed for these goods stays confirmed for the day it was: only the goods are back
    const ship_date = m.date, d = order as unknown as Demand, left: Confirmation[] = [];
    let was: string | null = null, back = m.qty;
    for (const c of [...(d.fulfilled_confirmations ?? [])].reverse()) {
      const off = Math.min(back, c.qty);
      if (off > 1e-6 && (!was || c.date > was)) was = c.date;
      back -= off;
      if (c.qty - off > 1e-6) left.unshift({ ...c, qty: r3(c.qty - off) });
    }
    if (was) { if (left.length) d.fulfilled_confirmations = left; else delete d.fulfilled_confirmations; }
    ds.confirmations = [...(ds.confirmations ?? []), { order: m.reference, ship_from: m.location, ship_date, date: was ?? addDays(ship_date, daysThere(ds, m.location, d.location, m.product)), qty: m.qty, method: "atp", goods_issue: ship_date }];
    const row = (ds.history ?? []).filter((h) => h.from_journal && h.location === (order as { location: string }).location && h.product === m.product && h.date === m.date && h.qty + 1e-6 >= m.qty).pop();
    if (row && row.qty <= m.qty + 1e-6) ds.history!.splice(ds.history!.indexOf(row), 1);
    else if (row) row.qty = r3(row.qty - m.qty);
  }
}

/** What a sales order line was confirmed for, as kept with it when it closes: the day all of it was to be there, and how
 *  much of it by the day the customer asked for. */
export function promisedFor(d: Demand): { promised_date?: string; confirmed_on_time_qty?: number } {
  const all = d.fulfilled_confirmations ?? [];
  return all.length ? { promised_date: all.map((c) => c.date).sort().at(-1)!, confirmed_on_time_qty: r3(all.filter((c) => c.date <= d.date).reduce((t, c) => t + c.qty, 0)) } : {};
}

/** Post what happened in the warehouse or on the line. What cannot be true (more taken than is there) is refused whole. */
export function postActual(ds: Dataset, req: Parameters<typeof post>[1], own: Internal = {}): S["PoActionResponse"] {
  try {
    const r = post(ds, req, own), rework = r.dataset ? settleRework(ds, r.dataset, req.date && isDay(req.date) ? req.date : undefined) : [];
    if (rework.length) r.report.message += ` ${rework.join(" ")}`;
    return r;
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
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

/** Forecasts of closed weeks are remembered this long: an order wanted then may still be open. */
const FORECAST_KEPT_DAYS = 90;

/** The week is over: the plan starts from a later day. What was posted is in the stock and on the orders already, so what
 *  changes is the forecast (elapsed days go, a period under way keeps the share of its working days still to come), how it compared with what was
 *  sold, week by week, and the promises of orders that are gone. */
export function rollForward(ds: Dataset, asOf: string): S["RollResponse"] {
  if (isDay(asOf) && asOf < (ds.settings?.planning_start ?? "")) return rollBack(ds, asOf);
  const from = ds.settings?.planning_start ?? "", to = asOf;
  const report: S["RollReport"] = { ok: true, from_date: from, to_date: to, stock: [], orders: [], closed: [], accuracy: [], forecast_dropped: 0, forecast_prorated: 0, history_added: 0, confirmations_trimmed: 0, warnings: [], firmed: [], purchase_orders: [] };
  if (!isDay(to)) throw new Refused("Pick the day the plan starts from.", 422);
  if (to <= from) throw new Refused(`The plan starts on ${from} already. Pick another day.`, 422);
  const next = JSON.parse(JSON.stringify(ds)) as Dataset, key = (l: string, p: string) => `${l}\u0001${p}`, add = (m: Map<string, number>, k: string, q: number) => m.set(k, (m.get(k) ?? 0) + q);
  const weeks: { start: string; end: string; forecast: Map<string, number>; actual: Map<string, number> }[] = [];
  for (let d = from; d < to; d = addDays(d, 7)) weeks.push({ start: d, end: addDays(d, 7) < to ? addDays(d, 7) : to, forecast: new Map(), actual: new Map() });

  const over: NonNullable<S["RolledWeek"]["forecast"]> = [];
  next.demand = (next.demand ?? []).flatMap((d) => {
    if (d.kind !== "forecast" || d.date >= to) return [d];
    const days = Math.max(1, d.period_days ?? 1), end = addDays(d.date, days), whole = leftOfForecast(ds, d);
    for (const w of weeks) {
      const share = shareOfPeriod(ds, d.location, d.date, days, w.start, w.end);
      if (share > 0) add(w.forecast, key(d.location, d.product), whole * share);
    }
    const left = shareOfPeriod(ds, d.location, d.date, days, to, end);
    // as first planned: what was ordered for these days came out of all of the period, not only of what is left of it
    const first = { date: d.original_date ?? d.date, period_days: d.original_period_days ?? days, qty: d.original_qty ?? d.qty };
    if (left <= 0) { report.forecast_dropped += 1; over.push({ location: d.location, product: d.product, ...first, was: d }); return []; }
    report.forecast_prorated += 1;
    return [{ ...d, date: to, qty: r3(whole * left), period_days: diffDays(to, end), original_date: first.date, original_period_days: first.period_days, original_qty: first.qty }];
  });
  // kept for as long as an order can still have been part of them
  const since = addDays(to, -FORECAST_KEPT_DAYS);
  next.rolled_weeks = [...(next.rolled_weeks ?? []).map((w) => ({ ...w, forecast: (w.forecast ?? []).filter((f) => addDays(f.date, f.period_days) > since) })), { start: from, end: to, forecast: over } as S["RolledWeek"]];
  const unsold: S["AccuracyRecord"][] = [];
  for (const h of next.history ?? []) {
    const w = weeks.find((x) => h.date >= x.start && h.date < x.end);
    if (!w) continue;
    add(w.actual, key(h.location, h.product), h.qty);
    if (h.from_journal) report.history_added += 1;
  }
  const unmeasured: string[] = [];
  for (const w of weeks) {
    if (!w.actual.size) { if (w.forecast.size) unmeasured.push(w.start); for (const [k, q] of w.forecast) { const [location, product] = k.split("\u0001"); unsold.push({ location, product, start: w.start, end: w.end, forecast: r3(q), actual: 0 }); } continue; }   // nobody entered what was sold: that is not a week without sales
    for (const k of new Set([...w.forecast.keys(), ...w.actual.keys()])) {
      const [location, product] = k.split("\u0001");
      report.accuracy.push({ location, product, start: w.start, end: w.end, forecast: r3(w.forecast.get(k) ?? 0), actual: r3(w.actual.get(k) ?? 0) });
    }
  }
  if (unsold.length) next.rolled_weeks.at(-1)!.waiting = unsold;
  // a week measured before, and opened again since, is measured once
  next.accuracy = [...(next.accuracy ?? []).filter((r) => r.start < from || r.start >= to), ...report.accuracy];
  if (unmeasured.length) report.warnings.push(`No sales are recorded for ${unmeasured.length === 1 ? `the week of ${unmeasured[0]}` : `${unmeasured.length} weeks from ${unmeasured[0]}`}, so the forecast was not measured against them.`);

  // what happened in these days, for the report: the postings are in the stock and on the orders already
  const moved = new Map<string, number>(), delivered = new Map<string, number>(), back = reversedMoves(next);
  for (const m of next.movements ?? []) {
    if (m.date < from || m.date >= to || back.has(m.id)) continue;
    add(moved, key(m.location, m.product), signedQty(m));
    if (m.reference && (m.type === "receipt" || m.type === "sale")) add(delivered, `${m.type === "sale" ? "sale" : "receipt"}\u0001${key(m.reference, m.product)}`, m.qty);
  }
  for (const lp of next.location_products ?? []) {
    const d = r3(moved.get(key(lp.location, lp.product)) ?? 0);
    if (Math.abs(d) > 1e-6) report.stock.push({ location: lp.location, product: lp.product, before: r3((lp.on_hand ?? 0) - d), after: lp.on_hand ?? 0 });
  }
  const change = (kind: string, o: { id: string; location: string; product: string }, open: number, closed: boolean) => {
    const got = r3(delivered.get(`${kind === "sales" ? "sale" : "receipt"}\u0001${key(o.id, o.product)}`) ?? 0);
    if (got > 1e-6) report.orders.push({ kind, id: o.id, location: o.location, product: o.product, open_before: r3(open + got), open_after: open, closed });
  };
  for (const r of next.receipts ?? []) change(r.kind, r, r.qty, false);
  for (const d of next.demand) if (d.kind === "sales_order" && d.id) change("sales", { ...d, id: d.id }, d.qty, false);
  report.closed = (next.closed_orders ?? []).filter((c) => c.closed_on >= from && c.closed_on < to);
  for (const c of report.closed) if (!c.cancelled) change(c.kind, c, 0, true);

  const open = new Set(next.demand.filter((d) => d.kind === "sales_order").map((d) => d.id)), kept = (next.confirmations ?? []).filter((c) => open.has(c.order));
  report.confirmations_trimmed = (next.confirmations ?? []).length - kept.length;
  if (next.confirmations) next.confirmations = kept;
  next.settings.planning_start = to;

  const late = (next.receipts ?? []).filter((r) => r.due_date < to && r.qty > 1e-6).length, waiting = next.demand.filter((d) => d.kind === "sales_order" && d.date < to && d.qty > 1e-6).length;
  if (late) report.warnings.push(`${late} ${late === 1 ? "order was" : "orders were"} due in before ${to} and ${late === 1 ? "has" : "have"} not arrived in full. The plan expects ${late === 1 ? "it" : "them"} on the first day: give ${late === 1 ? "it a new date" : "them new dates"} if that is not so.`);
  if (waiting) report.warnings.push(`${waiting} customer ${waiting === 1 ? "order is" : "orders are"} past ${waiting === 1 ? "its" : "their"} date and still open.`);
  const last = next.demand.reduce((m, d) => (d.kind === "forecast" && addDays(d.date, Math.max(1, d.period_days ?? 1)) > m ? addDays(d.date, Math.max(1, d.period_days ?? 1)) : m), "");
  if (last && last < addDays(to, next.settings.horizon_days ?? 0)) report.warnings.push(`The forecast ends on ${addDays(last, -1)}, before the end of the plan. Forecast again to plan the weeks after it.`);
  return { dataset: next, patch: null, report };
}

/** The plan starts from an earlier day again: the weeks closed since are open, with the forecast they had. A week that is
 *  closed only in part by that day is closed again up to it. What was posted stays posted. */
function rollBack(ds: Dataset, to: string): S["RollResponse"] {
  const from = ds.settings.planning_start, next = JSON.parse(JSON.stringify(ds)) as Dataset, warnings: string[] = [];
  const closed = (next.rolled_weeks ?? []).filter((w) => w.end > to).sort((a, b) => b.start.localeCompare(a.start));
  next.rolled_weeks = (next.rolled_weeks ?? []).filter((w) => !closed.includes(w));
  const demand = (next.demand ??= []), meets = (a: { date: string; period_days?: number | null }, b: { date: string; period_days?: number | null }) =>
    a.date < addDays(b.date, Math.max(1, b.period_days ?? 1)) && b.date < addDays(a.date, Math.max(1, a.period_days ?? 1));
  let back = 0, lost = 0, first = from;
  for (const w of closed) {
    // what somebody has forecast for its days since it was closed is what counts now
    const held = demand.filter((d) => d.kind === "forecast" && d.date < w.end);
    // a period under way when the week was closed goes back to what it was on the week's first day
    for (const d of demand) {
      if (d.kind !== "forecast" || !d.original_date || d.original_date >= d.date || d.date !== w.end) continue;
      const days = Math.max(1, d.original_period_days ?? 1), end = addDays(d.original_date, days), date = d.original_date > w.start ? d.original_date : w.start;
      const now = shareOfPeriod(next, d.location, d.original_date, days, d.date, end), then = shareOfPeriod(next, d.location, d.original_date, days, date, end);
      Object.assign(d, { qty: r3(now > 0 ? (leftOfForecast(next, d) * then) / now : d.original_qty ?? d.qty), date, period_days: diffDays(date, end) });
      if (date === d.original_date) { delete d.original_date; delete d.original_period_days; delete d.original_qty; }
    }
    for (const f of w.forecast ?? []) {
      if (!f.was) lost += 1;
      else if (!held.some((d) => d.location === f.location && d.product === f.product && meets(d, f.was!))) { demand.push(f.was); back += 1; }
    }
    if (w.start < first) first = w.start;
  }
  next.accuracy = (next.accuracy ?? []).filter((r) => r.start < first || r.start >= from);
  next.settings.planning_start = first < to ? first : to;
  if (lost || first > to) warnings.push(`${lost ? `The forecast of ${lost} ${lost === 1 ? "period" : "periods"} that ended before ${from}` : `Any forecast for the days before ${first}`} is not kept any more. Forecast again, or type it, to plan with it.`);
  const again = first < to ? rollForward(next, to) : null;
  const report: S["RollReport"] = again?.report ?? { ok: true, from_date: from, to_date: to, stock: [], orders: [], closed: [], accuracy: [], forecast_dropped: 0, forecast_prorated: 0, history_added: 0, confirmations_trimmed: 0, warnings: [], firmed: [], purchase_orders: [] };
  // a period under way that goes back to more of its days has more left of it: 28.6 of a week's 40 are 40 again
  const key = (d: Demand) => `${d.location}\u0001${d.product}\u0001${addDays(d.date, Math.max(1, d.period_days ?? 1))}`, was = new Map((ds.demand ?? []).filter((d) => d.kind === "forecast").map((d) => [key(d), d.qty]));
  const forecast_regrown = ((again?.dataset ?? next).demand ?? []).filter((d) => d.kind === "forecast" && Math.abs(d.qty - (was.get(key(d)) ?? d.qty)) > 1e-6).length;
  return { dataset: again?.dataset ?? next, patch: null, report: { ...report, from_date: from, to_date: to, forecast_regrown, forecast_back: Math.max(0, back - (again?.report.forecast_dropped ?? 0)), forecast_dropped: 0, warnings: [...warnings, ...report.warnings] } };
}
