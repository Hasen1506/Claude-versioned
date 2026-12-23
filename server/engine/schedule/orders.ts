// The orders to put in sequence, with their operations, dates and parts.
import { addDays, computePlanBundle, diffDays } from "../core.ts";
import type { Dataset, S } from "../../types.ts";

export interface SchedOrderSpec {
  id: string;
  location: string;
  product: string;
  group: string;
  qty: number;
  releaseHr: number;
  dueHr: number;
  mrpStartDate: string;
  mrpDueDate: string;
  firm: boolean;
  frozen: boolean;
  partsReadyHr: number;
  heldForParts: number;
  partsFrom: S["PartSupply"][];
  missingParts: string[];
  totalWorkHours: number;
  steps: {
    seq: number;
    resource: string;
    alternatives: string[];
    tools: string[];
    setupHours: number;
    runHours: number;
    laborHours: number;
  }[];
}

export function buildOrderSpecs(
  ds: Dataset,
  origin: string,
  dayStart: number,
  horizonDays: number,
  frozenDays: number,
  waitForParts: boolean,
): { specs: SchedOrderSpec[]; beyondHorizon: number; withoutRouting: number } {
  const bundle = computePlanBundle(ds);
  const plan = bundle.plan;
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const psById = new Map((ds.production_sources ?? []).map((p) => [p.id, p]));
  const lpByKey = new Map((ds.location_products ?? []).map((lp) => [`${lp.location}|${lp.product}`, lp]));

  // Build component availability timeline per (location|product): earliest day when cumulative stock+supply covers qty
  const compSupplyEvents = new Map<string, { day: number; qty: number; ref: string }[]>();
  const addSupply = (loc: string, prod: string, day: number, qty: number, ref: string) => {
    const k = `${loc}|${prod}`;
    if (!compSupplyEvents.has(k)) compSupplyEvents.set(k, []);
    compSupplyEvents.get(k)!.push({ day, qty, ref });
  };
  for (const lp of ds.location_products ?? []) {
    if ((lp.on_hand ?? 0) > 0) addSupply(lp.location, lp.product, 0, lp.on_hand ?? 0, "stock");
  }
  for (const r of ds.receipts ?? []) {
    if ((r.qty ?? 0) > 0) {
      addSupply(r.location, r.product, Math.max(0, diffDays(origin, r.confirmed_date || r.due_date)), r.qty, r.id);
    }
  }
  for (const o of plan.orders) {
    addSupply(o.location, o.product, Math.max(0, diffDays(origin, o.due_date)), o.qty, o.id);
  }
  for (const list of compSupplyEvents.values()) {
    list.sort((a, b) => a.day - b.day);
  }

  // Collect both firmed production receipts & planned make orders inside scheduling horizon
  const rawOrders: {
    id: string;
    location: string;
    product: string;
    qty: number;
    startDate: string;
    dueDate: string;
    sourceId: string;
    firm: boolean;
  }[] = [];

  for (const r of ds.receipts ?? []) {
    if (r.kind !== "production" || (r.qty ?? 0) <= 0) continue;
    const ps = (ds.production_sources ?? []).find((p) => p.id === r.source || (p.location === r.location && p.product === r.product));
    const lt = Math.max(1, ps?.fixed_lead_time_workdays ?? 2);
    const estStart = addDays(r.due_date, -lt);
    rawOrders.push({
      id: r.id,
      location: r.location,
      product: r.product,
      qty: r.qty,
      startDate: estStart < origin ? origin : estStart,
      dueDate: r.due_date,
      sourceId: ps?.id ?? r.source ?? "",
      firm: true,
    });
  }

  const allMakePlanned = plan.orders.filter((o) => o.kind === "make");
  let beyondHorizon = 0;
  for (const o of allMakePlanned) {
    if (diffDays(origin, o.start_date) > horizonDays) {
      beyondHorizon += 1;
      continue;
    }
    rawOrders.push({
      id: o.id,
      location: o.location,
      product: o.product,
      qty: o.qty,
      startDate: o.start_date,
      dueDate: o.due_date,
      sourceId: o.source_id,
      firm: false,
    });
  }

  let withoutRouting = 0;
  const specs: SchedOrderSpec[] = [];
  const defaultResId = ds.resources?.[0]?.id ?? "RES-1";

  for (const ord of rawOrders) {
    const ps = psById.get(ord.sourceId) ?? (ds.production_sources ?? []).find((p) => p.location === ord.location && p.product === ord.product);
    const routing = ps?.operations ?? [];
    if (routing.length === 0) withoutRouting += 1;

    const steps = (
      routing.length > 0
        ? routing
        : [{ seq: 10, resource: defaultResId, alternatives: [], tools: [], setup_hours: 0.5, run_hours_per_unit: 0.002, labor_hours_per_unit: 0, batch_qty: null, batch_hours: 0 }]
    ).map((st) => {
      const rId = st.resource || defaultResId;
      let runH = (st.run_hours_per_unit ?? 0) * ord.qty;
      if (st.batch_qty && st.batch_qty > 0 && st.batch_hours > 0) {
        const batches = Math.ceil(ord.qty / st.batch_qty);
        runH += batches * st.batch_hours;
      }
      runH = Math.max(0.25, Math.round(runH * 1000) / 1000);
      const laborH = Math.max(0, Math.round((st.labor_hours_per_unit ?? 0) * ord.qty * 1000) / 1000);
      return {
        seq: st.seq ?? 10,
        resource: rId,
        alternatives: (st.alternatives ?? []).filter((a) => a && a !== rId),
        tools: (st.tools ?? []).filter(Boolean),
        setupHours: Math.max(0, st.setup_hours ?? 0),
        runHours: runH,
        laborHours: laborH,
      };
    });

    const prod = prodById.get(ord.product);
    const group = prod?.setup_group || prod?.family || ord.product;
    const releaseDay = Math.max(0, diffDays(origin, ord.startDate));
    const dueDay = Math.max(releaseDay, diffDays(origin, ord.dueDate));
    const releaseHr = releaseDay * 24 + dayStart;
    const dueHr = dueDay * 24 + dayStart + 16; // end of working day

    // Component / material readiness check using production_source.components BOM
    let partsReadyHr = releaseHr;
    const partsFrom: S["PartSupply"][] = [];
    const missingParts: string[] = [];
    if (waitForParts && ps) {
      const outQty = Math.max(1e-6, ps.output_qty ?? 1);
      for (const b of ps.components ?? []) {
        const scrapMult = 1 / Math.max(0.01, 1 - Math.max(0, b.scrap ?? 0));
        const reqQty = Math.max(0, (ord.qty / outQty) * (b.qty ?? 1) * scrapMult);
        if (reqQty <= 0) continue;
        const events = compSupplyEvents.get(`${ord.location}|${b.product}`) ?? [];
        const lp = lpByKey.get(`${ord.location}|${b.product}`);
        let cum = 0;
        let readyDay: number | null = null;
        let sourceRef = "";
        for (const ev of events) {
          cum += ev.qty;
          sourceRef = ev.ref;
          if (cum >= reqQty - 1e-6) {
            readyDay = ev.day;
            break;
          }
        }
        if (readyDay !== null) {
          const hr = readyDay * 24 + dayStart;
          if (hr > partsReadyHr) {
            partsReadyHr = hr;
            if (sourceRef && sourceRef !== "stock" && !partsFrom.some((pf) => pf.supply === sourceRef && pf.product === b.product)) {
              partsFrom.push({
                supply: sourceRef,
                product: b.product,
                available: Math.round(hr * 100) / 100,
                scheduled: false,
              });
            }
          }
        } else if ((lp?.on_hand ?? 0) < reqQty) {
          missingParts.push(b.product);
        }
      }
    }

    const heldForParts = Math.max(0, Math.round((partsReadyHr - releaseHr) * 100) / 100);
    const totalWorkHours = steps.reduce((s, st) => s + st.setupHours + st.runHours, 0);
    const frozen = ord.firm && frozenDays > 0 && releaseDay <= frozenDays;

    specs.push({
      id: ord.id,
      location: ord.location,
      product: ord.product,
      group,
      qty: ord.qty,
      releaseHr,
      dueHr,
      mrpStartDate: ord.startDate,
      mrpDueDate: ord.dueDate,
      firm: ord.firm,
      frozen,
      partsReadyHr,
      heldForParts,
      partsFrom,
      missingParts,
      totalWorkHours,
      steps,
    });
  }

  return { specs, beyondHorizon, withoutRouting };
}
