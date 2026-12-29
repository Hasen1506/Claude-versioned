import { addDays } from "./core.ts";
import { isDay, nameOf } from "./say.ts";
import { sendBack } from "./buying.ts";
import { purchaseLines } from "./purchases.ts";
import { Refused } from "../refused.ts";
import type { Dataset } from "../types.ts";
import { changeKind, lotsAt, pieceFields, putIn, readyStock, receivedBatch, record, recordKind, takeOut, type Kind, type Piece, type TakeOptions } from "./stocklots.ts";
import { unitValues } from "./unitvalue.ts";

// ---------------------------------------------------------------------------
// Quality Management (QM) Inspection Lots & Usage Decisions
// Implements S/4HANA Guide Phase 7 §10.3:
//   - Inspection Lot auto-creation on Goods Receipt / Production Receipt
//     (for products with inspect_on_receipt === true) or manual QA audit lot
//   - Structured Inspection Characteristics (Visual, Dimension, Weight/Spec, Packaging)
//   - Split Usage Decisions:
//       * pass_qty     → moves from Quality Inspection to Unrestricted stock
//       * rework_qty   → moves to Blocked stock & spawns firm Rework Production Order
//       * scrap_qty    → writes off stock & posts "scrap" movement
//       * return_qty   → deducts stock & posts vendor return movement
// ---------------------------------------------------------------------------

export type QmLotOrigin = "purchase_receipt" | "production_receipt" | "stock_audit" | "customer_return";
export type QmLotStatus = "open" | "partial" | "closed";

export interface QmCharacteristic {
  code: string;
  name: string;
  spec: string;
  measured?: string;
  result: "pending" | "pass" | "fail";
}

export interface QmDecisionRecord {
  date: string;
  inspector: string;
  pass_qty: number;
  rework_qty: number;
  scrap_qty: number;
  return_qty: number;
  defect_code?: string;
  rework_order_id?: string | null;
  note?: string;
}

export interface QmInspectionLot {
  id: string;
  created_on: string;
  origin: QmLotOrigin;
  order_ref?: string | null;
  counterparty?: string | null;
  location: string;
  product: string;
  batch?: string | null;
  lot_qty: number;
  remaining_qty: number;
  passed_qty: number;
  rework_qty: number;
  scrapped_qty: number;
  returned_qty: number;
  status: QmLotStatus;
  inspector?: string;
  defect_code?: string;
  characteristics: QmCharacteristic[];
  decisions: QmDecisionRecord[];
  note?: string;
}

export interface QmDefectStat {
  code: string;
  qty: number;
  lots: number;
  share_pct: number;
}

export interface QmView {
  as_of: string;
  currency: string;
  kpis: {
    open_lots: number;
    closed_lots: number;
    units_in_qa: number;
    qa_value: number;
    blocked_rework_units: number;
    first_pass_yield_pct: number | null;
    scrap_rate_pct: number | null;
    total_inspected_units: number;
  };
  lots: (QmInspectionLot & {
    location_name: string;
    product_name: string;
    unit_cost: number;
    qa_value: number;
  })[];
  defect_pareto: QmDefectStat[];
  inspect_enabled_products: string[];
}

export interface QmCreateInput {
  location: string;
  product: string;
  qty: number;
  origin?: QmLotOrigin;
  order_ref?: string | null;
  counterparty?: string | null;
  batch?: string | null;
  date?: string | null;
  inspector?: string;
  note?: string;
  /** If true, adds qty to on_hand as new incoming receipt; otherwise holds existing stock in QA. */
  add_stock?: boolean;
}

export interface QmDecisionInput {
  lot_id: string;
  pass_qty?: number;
  rework_qty?: number;
  scrap_qty?: number;
  return_qty?: number;
  /** The purchase order line goods from stock go back on; "" when they came on none. */
  return_order?: string | null;
  /** The day the reworked goods are expected back; three days on when nobody says. */
  rework_ready?: string | null;
  defect_code?: string;
  inspector?: string;
  date?: string | null;
  note?: string;
  characteristics?: QmCharacteristic[];
}

export interface QmActionResult {
  ok: boolean;
  message: string;
  lot: QmInspectionLot | null;
  rework_order_id?: string | null;
  movements: string[];
  dataset: Dataset;
  view: QmView;
}

export function defaultCharacteristics(): QmCharacteristic[] {
  return [
    { code: "VIS-01", name: "Look and finish", spec: "No scratches, dents or stains", result: "pending" },
    { code: "DIM-02", name: "Size or weight", spec: "Within the tolerance on the drawing", result: "pending" },
    { code: "SPEC-03", name: "Does its job", spec: "As the drawing or the certificate says", result: "pending" },
    { code: "PKG-04", name: "Label and packing", spec: "Sealed, and the label can be read", result: "pending" },
  ];
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

type DatasetWithQm = Dataset & {
  quality_lots?: QmInspectionLot[];
};

type LpWithBlocked = NonNullable<Dataset["location_products"]>[number] & {
  blocked_qty?: number;
};

export function getQualityLots(ds: Dataset): QmInspectionLot[] {
  const raw = (ds as DatasetWithQm).quality_lots;
  return Array.isArray(raw) ? raw : [];
}

function nextLotId(lots: QmInspectionLot[]): string {
  const used = new Set(lots.map((l) => l.id));
  let seq = lots.length + 1;
  while (used.has(`QL-${String(seq).padStart(4, "0")}`)) seq += 1;
  return `QL-${String(seq).padStart(4, "0")}`;
}

function nextReworkId(ds: Dataset): string {
  const existing = new Set((ds.receipts ?? []).map((r) => r.id));
  let seq = 1;
  while (existing.has(`RWK-${String(seq).padStart(4, "0")}`)) seq += 1;
  return `RWK-${String(seq).padStart(4, "0")}`;
}

/** Mutates `ds` in place (used both by `postActual` auto-lot trigger and `createQmLot`). */
export function attachQmLotInPlace(ds: Dataset, input: QmCreateInput): QmInspectionLot {
  const dqm = ds as DatasetWithQm;
  if (!Array.isArray(dqm.quality_lots)) dqm.quality_lots = [];
  const asOf = input.date || ds.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const qty = Math.max(0, round3(Number(input.qty) || 0));
  const id = nextLotId(dqm.quality_lots);

  const lot: QmInspectionLot = {
    id,
    created_on: asOf,
    origin: input.origin ?? "stock_audit",
    order_ref: input.order_ref ?? null,
    counterparty: input.counterparty ?? null,
    location: input.location,
    product: input.product,
    batch: input.batch ?? "",
    lot_qty: qty,
    remaining_qty: qty,
    passed_qty: 0,
    rework_qty: 0,
    scrapped_qty: 0,
    returned_qty: 0,
    status: "open",
    inspector: input.inspector || "",
    characteristics: defaultCharacteristics(),
    decisions: [],
    note: input.note || "",
  };
  dqm.quality_lots.push(lot);
  return lot;
}

/** The purchase order lines goods held out of stock can have come on, the latest first: only on one of them is a credit due. */
function boughtOn(ds: Dataset, lot: QmInspectionLot): string[] {
  if (lot.order_ref || lot.origin !== "stock_audit") return [];
  const lines = purchaseLines(ds);
  return [...new Set((ds.movements ?? []).filter((m) => m.type === "receipt" && m.location === lot.location && m.product === lot.product && (!lot.batch || m.batch === lot.batch))
    .sort((a, b) => b.date.localeCompare(a.date)).flatMap((m) => (m.reference && (lines.get(m.reference)?.received ?? 0) > 1e-6 ? [m.reference] : [])))];
}

export function buildQmView(ds: Dataset): QmView {
  const asOf = ds.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const currency = ds.settings?.currency || "INR";
  const locNames = new Map((ds.locations ?? []).map((l) => [l.id, l.name || l.id]));
  const prodNames = new Map((ds.products ?? []).map((p) => [p.id, p.name || p.id]));

  const lots = getQualityLots(ds);
  const worth = unitValues(ds);
  const enriched = lots
    .map((lot) => {
      const unitCost = worth(lot.location, lot.product).value;
      const qaVal = round2(lot.remaining_qty * unitCost);
      return {
        ...lot,
        location_name: locNames.get(lot.location) ?? lot.location,
        product_name: prodNames.get(lot.product) ?? lot.product,
        unit_cost: round2(unitCost),
        qa_value: qaVal,
        ...(lot.status === "closed" ? {} : { return_orders: boughtOn(ds, lot) }),
      };
    })
    .sort((a, b) => {
      if (a.status === "closed" && b.status !== "closed") return 1;
      if (a.status !== "closed" && b.status === "closed") return -1;
      return b.created_on.localeCompare(a.created_on) || b.id.localeCompare(a.id);
    });

  let openLots = 0;
  let closedLots = 0;
  let unitsInQa = 0;
  let qaValue = 0;
  let totalPassed = 0;
  let totalRework = 0;
  let totalScrapped = 0;
  let totalReturned = 0;
  const defectMap = new Map<string, { qty: number; lots: number }>();

  for (const l of enriched) {
    if (l.status === "closed") closedLots += 1;
    else openLots += 1;
    unitsInQa += l.remaining_qty;
    qaValue += l.qa_value;
    totalPassed += l.passed_qty;
    totalRework += l.rework_qty;
    totalScrapped += l.scrapped_qty;
    totalReturned += l.returned_qty;

    if (l.decisions.length) {
      const seenCodes = new Set<string>();
      for (const d of l.decisions) {
        const failed = round3(d.rework_qty + d.scrap_qty + d.return_qty);
        if (failed <= 0) continue;
        const code = d.defect_code || l.defect_code || "UNSPECIFIED";
        const cur = defectMap.get(code) ?? { qty: 0, lots: 0 };
        cur.qty = round3(cur.qty + failed);
        if (!seenCodes.has(code)) { cur.lots += 1; seenCodes.add(code); }
        defectMap.set(code, cur);
      }
    } else {
      const failedQty = round3(l.rework_qty + l.scrapped_qty + l.returned_qty);
      if (failedQty > 0) {
        const code = l.defect_code || "UNSPECIFIED";
        const cur = defectMap.get(code) ?? { qty: 0, lots: 0 };
        cur.qty = round3(cur.qty + failedQty);
        cur.lots += 1;
        defectMap.set(code, cur);
      }
    }
  }

  const totalInspected = round3(totalPassed + totalRework + totalScrapped + totalReturned);
  const totalFailed = round3(totalRework + totalScrapped + totalReturned);
  const defect_pareto: QmDefectStat[] = Array.from(defectMap.entries())
    .map(([code, v]) => ({
      code,
      qty: v.qty,
      lots: v.lots,
      share_pct: totalFailed > 0 ? round2((v.qty / totalFailed) * 100) : 0,
    }))
    .sort((a, b) => b.qty - a.qty);

  const blockedReworkUnits = round3(
    (ds.location_products ?? []).reduce((sum, lp) => sum + Math.max(0, Number((lp as LpWithBlocked).blocked_qty) || 0), 0),
  );

  return {
    as_of: asOf,
    currency,
    kpis: {
      open_lots: openLots,
      closed_lots: closedLots,
      units_in_qa: round3(unitsInQa),
      qa_value: round2(qaValue),
      blocked_rework_units: blockedReworkUnits,
      first_pass_yield_pct: totalInspected > 0 ? round2((totalPassed / totalInspected) * 100) : null,
      scrap_rate_pct: totalInspected > 0 ? round2((totalScrapped / totalInspected) * 100) : null,
      total_inspected_units: totalInspected,
    },
    lots: enriched,
    defect_pareto,
    inspect_enabled_products: (ds.products ?? []).filter((p) => p.inspect_on_receipt).map((p) => p.id),
  };
}

export function createQmLot(ds: Dataset, input: QmCreateInput): QmActionResult {
  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  const rawQty = Number(input.qty);
  const qty = Number.isFinite(rawQty) ? round3(rawQty) : 0;
  if (!input.location || !input.product || !Number.isFinite(rawQty) || qty <= 0) {
    return {
      ok: false,
      message: "Choose a place, a product and how many to check.",
      lot: null,
      movements: [],
      dataset: ds,
      view: buildQmView(ds),
    };
  }
  const asOf = input.date || next.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const refused = (message: string): QmActionResult => ({ ok: false, message, lot: null, movements: [], dataset: ds, view: buildQmView(ds) });
  const { location, product } = input, movements: string[] = [], pieces: Piece[] = [], line = { date: asOf, location, product, reference: input.order_ref ?? null };
  try {
    if (input.add_stock) {
      const p: Piece = { batch: receivedBatch(next, product, asOf, { batch: input.batch }), stock_type: "quality", qty };
      putIn(next, location, product, qty, "quality");
      movements.push(record(next, { ...line, type: "receipt", qty, ...pieceFields(p), note: `Held for inspection${input.note ? `: ${input.note}` : ""}` }));
      pieces.push(p);
    } else {
      const s = readyStock(next, location, product);
      if (s.stock + 1e-6 < qty) return refused(`Only ${s.stock} of ${nameOf(next, product)} are in stock at ${nameOf(next, location)}.`);
      const wantedBatch = input.batch ? (lotsAt(next, location, product, asOf).some((l) => l.batch && l.batch === input.batch) ? input.batch : undefined) : undefined;
      pieces.push(...changeKind(next, location, product, qty, "unrestricted", "quality", { batch: wantedBatch, on: asOf }));
      movements.push(...recordKind(next, pieces, "quality", { ...line, note: `Held for inspection${input.note ? `: ${input.note}` : ""}` }));
    }
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    return refused(e.message);
  }
  // a lot is one batch: stock of several batches gets a lot for each
  const lots = pieces.map((p) => attachQmLotInPlace(next, { ...input, batch: p.batch ?? null, qty: p.qty, date: asOf })), lot = lots[0];
  return {
    ok: true,
    message: `${qty} of ${nameOf(next, product)} at ${nameOf(next, location)} are held for a check: ${lots.map((l) => l.id).join(", ")}.`,
    lot,
    movements,
    dataset: next,
    view: buildQmView(next),
  };
}

export function recordQmDecision(ds: Dataset, input: QmDecisionInput): QmActionResult {
  const next = JSON.parse(JSON.stringify(ds)) as DatasetWithQm;
  if (!Array.isArray(next.quality_lots)) next.quality_lots = [];
  const lot = next.quality_lots.find((l) => l.id === input.lot_id);
  if (!lot) {
    return {
      ok: false,
      message: `There is no lot ${input.lot_id}.`,
      lot: null,
      movements: [],
      dataset: ds,
      view: buildQmView(ds),
    };
  }
  if (lot.remaining_qty <= 1e-6 || lot.status === "closed") {
    return {
      ok: false,
      message: `${lot.id} is already decided.`,
      lot,
      movements: [],
      dataset: ds,
      view: buildQmView(ds),
    };
  }

  const rawVals = [input.pass_qty, input.rework_qty, input.scrap_qty, input.return_qty];
  if (rawVals.some((v) => v != null && (!Number.isFinite(Number(v)) || Number(v) < 0))) {
    return {
      ok: false,
      message: "The quantities must be numbers of zero or more.",
      lot,
      movements: [],
      dataset: ds,
      view: buildQmView(ds),
    };
  }
  const passQty = round3(Number(input.pass_qty) || 0);
  const reworkQty = round3(Number(input.rework_qty) || 0);
  const scrapQty = round3(Number(input.scrap_qty) || 0);
  const returnQty = round3(Number(input.return_qty) || 0);
  const totalDecided = round3(passQty + reworkQty + scrapQty + returnQty);

  if (totalDecided <= 0) {
    return {
      ok: false,
      message: "Say how many are good, to rework, to scrap or to send back.",
      lot,
      movements: [],
      dataset: ds,
      view: buildQmView(ds),
    };
  }
  if (totalDecided > lot.remaining_qty + 1e-4) {
    return {
      ok: false,
      message: `That is ${totalDecided}, and only ${lot.remaining_qty} are waiting for a decision.`,
      lot,
      movements: [],
      dataset: ds,
      view: buildQmView(ds),
    };
  }

  const stock = next.location_products?.find((x) => x.location === lot.location && x.product === lot.product)?.on_hand;
  if (stock != null && round3(scrapQty + returnQty) > stock + 1e-6) {
    return {
      ok: false,
      message: `Only ${stock} of ${lot.product} are in stock at ${lot.location}, and this takes ${round3(scrapQty + returnQty)} out. Nothing was posted: count the stock first, or enter less.`,
      lot,
      movements: [],
      dataset: ds,
      view: buildQmView(ds),
    };
  }

  const asOf = input.date || next.settings?.planning_start || new Date().toISOString().slice(0, 10);
  if (!next.movements) next.movements = [];
  const movements: string[] = [], left = lot.remaining_qty, { location, product } = lot;
  let reworkOrderId: string | null = null;
  const reworkReady = input.rework_ready || addDays(asOf, 3);
  if (reworkQty > 0 && (!isDay(reworkReady) || addDays(reworkReady, 0) !== reworkReady || reworkReady < asOf)) return { ok: false, message: `Say on which day the rework is ready, ${asOf} or later.`, lot, movements: [], dataset: ds, view: buildQmView(ds) };
  const line = { date: asOf, location, product, reference: lot.id };
  const from = (): TakeOptions => ({ from: ["quality"], lot: lot.id, expired: true, on: asOf, batch: lotsAt(next, location, product, asOf).some((l) => l.stock_type === "quality" && l.batch && l.batch === lot.batch) ? lot.batch : undefined });
  const held = (kind: Kind, qty: number, note: string): Piece[] => {
    // stock typed lower than the lot: only what is there changes
    const n = Math.min(qty, readyStock(next, location, product).inspection);
    if (n <= 1e-6) return [];
    const pieces = changeKind(next, location, product, n, "quality", kind, from());
    movements.push(...recordKind(next, pieces, kind, { ...line, note }));
    return pieces;
  };
  const leaves = (type: "scrap" | "return", qty: number, note: string) => { for (const p of takeOut(next, location, product, qty, from())) movements.push(record(next, { ...line, type, qty: p.qty, ...pieceFields(p), note })); };
  try {
    if (passQty > 0) held("unrestricted", passQty, `Passed inspection ${lot.id}`);
    if (reworkQty > 0) {
      // rework makes goods good again, not younger: they stay the batch they are, one order for each
      const id = nextReworkId(next), byBatch = new Map<string | null, number>();
      reworkOrderId = id;
      for (const p of held("blocked", reworkQty, `To be reworked (${id}), from inspection ${lot.id}`)) byBatch.set(p.batch, round3((byBatch.get(p.batch) ?? 0) + p.qty));
      const missing = round3(reworkQty - [...byBatch.values()].reduce((t, q) => t + q, 0));
      if (missing > 1e-6) byBatch.set(null, round3((byBatch.get(null) ?? 0) + missing));
      const createdReworkIds: string[] = [];
      let firstRwk = true;
      for (const [batch, qty] of byBatch) {
        const rwkId = firstRwk ? id : nextReworkId(next);
        firstRwk = false;
        createdReworkIds.push(rwkId);
        (next.receipts ??= []).push({
          id: rwkId, kind: "production", location, product, qty, ordered_qty: qty, due_date: reworkReady, start_date: asOf, source: lot.order_ref ?? null, ...(batch ? { batch } : {}),
          note: `Rework from inspection ${lot.id}${input.defect_code ? ` [${input.defect_code}]` : ""}`,
        } as unknown as NonNullable<Dataset["receipts"]>[number]);
      }
      if (createdReworkIds.length > 1) {
        for (const mid of movements) {
          const mv = next.movements.find((x) => x.id === mid);
          if (mv && mv.note?.includes(`To be reworked (${id})`)) {
            mv.note = mv.note.replace(`(${id})`, `(${createdReworkIds.join(", ")})`);
          }
        }
      }
    }
    if (scrapQty > 0) leaves("scrap", scrapQty, `Scrapped in inspection ${lot.id}${input.defect_code ? ` · ${input.defect_code}` : ""}`);
    const could = returnQty > 0 ? boughtOn(next, lot) : [], chosen = lot.order_ref || (input.return_order ?? (could.length === 1 && purchaseLines(next).get(could[0])!.received >= returnQty - 1e-6 ? could[0] : could.length > 1 ? null : ""));
    if (chosen === null || (chosen && !lot.order_ref && !could.includes(chosen))) throw new Refused(`These goods came on ${could.join(", ")}: say on which order they go back, so that its credit is asked for.`);
    const bought = returnQty > 0 && chosen && purchaseLines(next).has(chosen) ? chosen : null;
    if (bought) movements.push(...sendBack(next, { order: bought, qty: returnQty }, { day: asOf, reason: input.note || `Rejected in inspection ${lot.id}${input.defect_code ? ` (${input.defect_code})` : ""}`, replace: false, stock_type: "quality", take: from() }).movements);
    else if (returnQty > 0) leaves("return", returnQty, `Returned to ${lot.counterparty || "the supplier"} from inspection ${lot.id}${input.defect_code ? ` · ${input.defect_code}` : ""}`);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    return { ok: false, message: e.message, lot, movements: [], dataset: ds, view: buildQmView(ds) };
  }

  lot.passed_qty = round3(lot.passed_qty + passQty);
  lot.rework_qty = round3(lot.rework_qty + reworkQty);
  lot.scrapped_qty = round3(lot.scrapped_qty + scrapQty);
  lot.returned_qty = round3(lot.returned_qty + returnQty);
  lot.remaining_qty = Math.max(0, round3(left - totalDecided));
  lot.status = lot.remaining_qty <= 1e-4 ? "closed" : "partial";
  if (input.inspector) lot.inspector = input.inspector;
  if (input.defect_code) lot.defect_code = input.defect_code;
  if (input.characteristics && input.characteristics.length > 0) {
    lot.characteristics = input.characteristics;
  }   // a check nobody answered stays "pending": it isn't on record as passed

  lot.decisions.push({
    date: asOf,
    inspector: input.inspector || lot.inspector || "",
    pass_qty: passQty,
    rework_qty: reworkQty,
    scrap_qty: scrapQty,
    return_qty: returnQty,
    defect_code: input.defect_code || undefined,
    rework_order_id: reworkOrderId,
    note: input.note || "",
  });

  const parts: string[] = [];
  if (passQty > 0) parts.push(`${passQty} into stock`);
  if (reworkQty > 0) parts.push(`${reworkQty} to rework (${reworkOrderId})`);
  if (scrapQty > 0) parts.push(`${scrapQty} scrapped`);
  if (returnQty > 0) parts.push(`${returnQty} sent back`);

  return {
    ok: true,
    message: `${lot.id}: ${parts.join(", ")}.`,
    lot,
    rework_order_id: reworkOrderId,
    movements,
    dataset: next,
    view: buildQmView(next),
  };
}

export function toggleProductInspection(ds: Dataset, productId: string, enabled: boolean): QmActionResult {
  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  const prod = (next.products ?? []).find((p) => p.id === productId);
  if (!prod) {
    return {
      ok: false,
      message: `There is no product ${productId}.`,
      lot: null,
      movements: [],
      dataset: ds,
      view: buildQmView(ds),
    };
  }
  prod.inspect_on_receipt = enabled;
  return {
    ok: true,
    message: enabled
      ? `${prod.name || prod.id} is now held for a check when it arrives.`
      : `${prod.name || prod.id} goes straight into stock when it arrives.`,
    lot: null,
    movements: [],
    dataset: next,
    view: buildQmView(next),
  };
}
