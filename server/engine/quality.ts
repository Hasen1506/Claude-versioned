import { addDays } from "./core.ts";
import { sendBack } from "./buying.ts";
import { purchaseLines } from "./purchases.ts";
import type { Dataset } from "../types.ts";
import { unitValueOf, unitValues } from "./unitvalue.ts";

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

export const DEFECT_CODES = [
  { code: "DIM-OOT", label: "Dimension out of tolerance" },
  { code: "VIS-DMG", label: "Visual surface / cosmetic defect" },
  { code: "PKG-SEAL", label: "Packaging / sealing failure" },
  { code: "MAT-CONTAM", label: "Material contamination / grade mismatch" },
  { code: "FUNC-FAIL", label: "Functional / electrical test failure" },
  { code: "DOC-COA", label: "Missing COA / compliance certificate" },
] as const;

export function defaultCharacteristics(): QmCharacteristic[] {
  return [
    { code: "VIS-01", name: "Visual & Surface Finish", spec: "No scratches, dents, or stains", result: "pending" },
    { code: "DIM-02", name: "Dimensional / Weight Check", spec: "Within ±1.0% nominal tolerance", result: "pending" },
    { code: "SPEC-03", name: "Functional / Spec Verification", spec: "Matches drawing & COA spec", result: "pending" },
    { code: "PKG-04", name: "Labeling & Packaging", spec: "Intact seal, batch label legible", result: "pending" },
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

/** What stands at a place: all of it, what waits for inspection or is blocked, and what is ready to use or sell. */
export function readyStock(ds: Dataset, location: string, product: string) {
  const lp = (ds.location_products ?? []).find((x) => x.location === location && x.product === product) as LpWithBlocked | undefined;
  const stock = Math.max(0, lp?.on_hand ?? 0), blocked = Math.min(stock, Math.max(0, Number(lp?.blocked_qty) || 0));
  const waiting = getQualityLots(ds).filter((l) => l.location === location && l.product === product && l.status !== "closed").reduce((s, l) => s + Math.max(0, l.remaining_qty), 0);
  const inspection = Math.min(stock - blocked, waiting);
  return { stock, inspection: round3(inspection), blocked: round3(blocked), ready: round3(stock - blocked - inspection) };
}

function nextLotId(lots: QmInspectionLot[]): string {
  const used = new Set(lots.map((l) => l.id));
  let seq = lots.length + 1;
  while (used.has(`QL-${String(seq).padStart(4, "0")}`)) seq += 1;
  return `QL-${String(seq).padStart(4, "0")}`;
}

function nextMovementId(ds: Dataset): string {
  const existing = new Set((ds.movements ?? []).map((m) => m.id));
  let seq = (ds.movements?.length ?? 0) + 1;
  while (existing.has(`MOV-${String(seq).padStart(5, "0")}`)) seq += 1;
  return `MOV-${String(seq).padStart(5, "0")}`;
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
    batch: input.batch ?? `B-${asOf.replace(/-/g, "")}-${id.slice(-2)}`,
    lot_qty: qty,
    remaining_qty: qty,
    passed_qty: 0,
    rework_qty: 0,
    scrapped_qty: 0,
    returned_qty: 0,
    status: "open",
    inspector: input.inspector || "QA Team",
    characteristics: defaultCharacteristics(),
    decisions: [],
    note: input.note || "",
  };
  dqm.quality_lots.push(lot);
  return lot;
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

    const failedQty = l.rework_qty + l.scrapped_qty + l.returned_qty;
    if (failedQty > 0) {
      const code = l.defect_code || l.decisions.find((d) => d.defect_code)?.defect_code || "UNSPECIFIED";
      const cur = defectMap.get(code) ?? { qty: 0, lots: 0 };
      cur.qty = round3(cur.qty + failedQty);
      cur.lots += 1;
      defectMap.set(code, cur);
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
      message: "Select a location, product, and positive inspection quantity.",
      lot: null,
      movements: [],
      dataset: ds,
      view: buildQmView(ds),
    };
  }
  const asOf = input.date || next.settings?.planning_start || new Date().toISOString().slice(0, 10);
  if (!next.location_products) next.location_products = [];
  let lp = next.location_products.find((x) => x.location === input.location && x.product === input.product);
  if (!lp) {
    lp = {
      location: input.location,
      product: input.product,
      on_hand: 0,
      role: "stocking",
      strategy: "MTS_CONSUME",
    } as unknown as NonNullable<Dataset["location_products"]>[number];
    next.location_products.push(lp);
  }

  const movements: string[] = [];
  if (!input.add_stock && (lp.on_hand ?? 0) < qty) {
    return {
      ok: false,
      message: `Only ${lp.on_hand ?? 0} of ${input.product} are in stock at ${input.location}. Inspect that many, or say the goods have just arrived.`,
      lot: null, movements: [], dataset: ds, view: buildQmView(ds),
    };
  }
  if (input.add_stock) {
    const add = qty;
    lp.on_hand = round3((lp.on_hand ?? 0) + add);
    if (!next.movements) next.movements = [];
    const movId = nextMovementId(next);
    next.movements.push({
      id: movId,
      date: asOf,
      type: "receipt",
      location: input.location,
      product: input.product,
      qty: add,
      standard_price: unitValueOf(next, input.location, input.product).value,
      reference: input.order_ref ?? null,
      note: `Held for QM inspection${input.note ? `: ${input.note}` : ""}`,
    } as unknown as NonNullable<Dataset["movements"]>[number]);
    movements.push(movId);
  }

  const lot = attachQmLotInPlace(next, { ...input, qty, date: asOf });
  return {
    ok: true,
    message: `Created inspection lot ${lot.id} for ${qty} units of ${input.product} at ${input.location}.`,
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
      message: `Inspection lot '${input.lot_id}' not found.`,
      lot: null,
      movements: [],
      dataset: ds,
      view: buildQmView(ds),
    };
  }
  if (lot.remaining_qty <= 1e-6 || lot.status === "closed") {
    return {
      ok: false,
      message: `Inspection lot ${lot.id} is already closed.`,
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
      message: "Usage decision quantities must be finite non-negative numbers.",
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
      message: "Enter at least one positive quantity (Pass, Rework, Scrap, or Return to Vendor).",
      lot,
      movements: [],
      dataset: ds,
      view: buildQmView(ds),
    };
  }
  if (totalDecided > lot.remaining_qty + 1e-4) {
    return {
      ok: false,
      message: `Decision total (${totalDecided}) exceeds remaining inspection lot quantity (${lot.remaining_qty}).`,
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
  if (!next.location_products) next.location_products = [];
  let lp = next.location_products.find((x) => x.location === lot.location && x.product === lot.product) as LpWithBlocked | undefined;
  if (!lp) {
    lp = {
      location: lot.location,
      product: lot.product,
      on_hand: lot.remaining_qty,
      role: "stocking",
      strategy: "MTS_CONSUME",
    } as unknown as LpWithBlocked;
    next.location_products.push(lp);
  }

  const stdPrice = unitValueOf(next, lot.location, lot.product).value;
  const movements: string[] = [];
  let reworkOrderId: string | null = null;

  const pushMov = (type: NonNullable<Dataset["movements"]>[number]["type"], qty: number, note: string) => {
    const id = nextMovementId(next);
    next.movements!.push({
      id,
      date: asOf,
      type,
      location: lot.location,
      product: lot.product,
      qty: round3(qty),
      standard_price: stdPrice,
      reference: lot.id,
      note,
    } as unknown as NonNullable<Dataset["movements"]>[number]);
    movements.push(id);
    return id;
  };

  if (passQty > 0) {
    // Stock is already in on_hand (held in QA); releasing it moves it into unrestricted planning stock.
    pushMov("adjustment", 0, `QM Usage Decision PASS (${passQty} units released to unrestricted stock)`);
  }

  if (reworkQty > 0) {
    lp.blocked_qty = round3((Number(lp.blocked_qty) || 0) + reworkQty);
    if (!next.receipts) next.receipts = [];
    reworkOrderId = nextReworkId(next);
    next.receipts.push({
      id: reworkOrderId,
      kind: "production",
      location: lot.location,
      product: lot.product,
      qty: reworkQty,
      ordered_qty: reworkQty,
      due_date: addDays(asOf, 3),
      start_date: asOf,
      source: lot.order_ref ?? null,
      note: `QM Rework from lot ${lot.id}${input.defect_code ? ` [${input.defect_code}]` : ""}`,
    } as unknown as NonNullable<Dataset["receipts"]>[number]);
    pushMov("adjustment", 0, `QM Usage Decision REWORK (${reworkQty} held in blocked stock; spawned ${reworkOrderId})`);
  }

  if (scrapQty > 0) {
    lp.on_hand = Math.max(0, round3((lp.on_hand ?? 0) - scrapQty));
    pushMov("scrap", scrapQty, `QM Usage Decision SCRAP (${lot.id}${input.defect_code ? ` · ${input.defect_code}` : ""})`);
  }

  const bought = returnQty > 0 && lot.order_ref && purchaseLines(next).has(lot.order_ref) ? lot.order_ref : null;
  if (bought) movements.push(sendBack(next, { order: bought, qty: returnQty }, { day: asOf, reason: input.note || `Rejected in inspection ${lot.id}${input.defect_code ? ` (${input.defect_code})` : ""}`, replace: false, stock_type: "quality" }).movement);
  else if (returnQty > 0) {
    lp.on_hand = Math.max(0, round3((lp.on_hand ?? 0) - returnQty));
    pushMov("return", returnQty, `QM Return to Vendor (${lot.counterparty || "supplier"} · ${lot.id}${input.defect_code ? ` · ${input.defect_code}` : ""})`);
  }

  lot.passed_qty = round3(lot.passed_qty + passQty);
  lot.rework_qty = round3(lot.rework_qty + reworkQty);
  lot.scrapped_qty = round3(lot.scrapped_qty + scrapQty);
  lot.returned_qty = round3(lot.returned_qty + returnQty);
  lot.remaining_qty = Math.max(0, round3(lot.remaining_qty - totalDecided));
  lot.status = lot.remaining_qty <= 1e-4 ? "closed" : "partial";
  if (input.inspector) lot.inspector = input.inspector;
  if (input.defect_code) lot.defect_code = input.defect_code;
  if (input.characteristics && input.characteristics.length > 0) {
    lot.characteristics = input.characteristics;
  } else if (lot.status === "closed") {
    const anyFail = reworkQty + scrapQty + returnQty > 0;
    lot.characteristics = lot.characteristics.map((c, idx) => ({
      ...c,
      result: c.result === "pending" ? (anyFail && idx === 0 ? "fail" : "pass") : c.result,
    }));
  }

  lot.decisions.push({
    date: asOf,
    inspector: input.inspector || lot.inspector || "QA Team",
    pass_qty: passQty,
    rework_qty: reworkQty,
    scrap_qty: scrapQty,
    return_qty: returnQty,
    defect_code: input.defect_code || undefined,
    rework_order_id: reworkOrderId,
    note: input.note || "",
  });

  const parts: string[] = [];
  if (passQty > 0) parts.push(`${passQty} passed`);
  if (reworkQty > 0) parts.push(`${reworkQty} rework (${reworkOrderId})`);
  if (scrapQty > 0) parts.push(`${scrapQty} scrapped`);
  if (returnQty > 0) parts.push(`${returnQty} returned`);

  return {
    ok: true,
    message: `Usage decision recorded on ${lot.id}: ${parts.join(", ")}.`,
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
      message: `Product '${productId}' not found.`,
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
      ? `Enabled automatic QM inspection on goods receipt for ${prod.name || prod.id}.`
      : `Disabled automatic QM inspection on goods receipt for ${prod.name || prod.id}.`,
    lot: null,
    movements: [],
    dataset: next,
    view: buildQmView(next),
  };
}
