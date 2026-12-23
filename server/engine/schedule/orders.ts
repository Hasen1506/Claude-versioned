// The orders to put in sequence, with their operations, dates and parts.
import { computePlanBundle, diffDays } from "../core.ts";
import { canonicalPlanInput } from "../plan/input.ts";
import { grAfter, grBefore, schedule as leadSchedule, scheduleMake } from "../plan/leadtime.ts";
import { nodeKey } from "../plan/model.ts";
import type { SupplyOption } from "../plan/network.ts";
import { entering, needs } from "../plan/structure.ts";
import { NoWorkingTime, toDay, toIso, type Day } from "../plan/time.ts";
import type { Dataset, S } from "../../types.ts";

/** What a customer waits for from an order, straight from it or through what is made and shipped with it: how much of the
 *  order it takes, the hour it has to be off the line by, and which `units` of whose demand (`leaf`) it is. */
export interface Want { byHr: number; qty: number; priority: number; leaf: string; units: number }

export interface SchedOrderSpec {
  id: string;
  location: string;
  product: string;
  group: string;
  qty: number;
  releaseHr: number;
  couldHr: number; // the first hour its bought parts allow: before its release, when starting then saves a customer
  dueHr: number; // when the first of it is wanted
  whole: boolean; // comes in whole units only
  pool: Want[]; // everything wanted from this product's runs here, soonest first: the run that is done first serves it first
  priority: number;
  readyFrom: ((startHr: number) => number) | null; // when it is ready if it starts then, where the recipe gives a lead time in days
  afterHr: number; // hours between the end of the run and the goods being ready to use
  mrpStartDate: string;
  mrpDueDate: string;
  firm: boolean;
  frozen: boolean;
  partsReadyHr: number;
  heldForParts: number;
  partsFrom: (S["PartSupply"] & { needHr: number })[];
  missingParts: string[];
  totalWorkHours: number;
  steps: {
    seq: number;
    qty: number; // what enters the step
    partsHr: number; // when the parts it uses are there
    after: string[]; // the orders in this schedule that make its parts
    inOneGo: boolean; // a batch: nothing is ready before all of it is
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
  const { plan, requirements, pegs, reqCoverage } = computePlanBundle(ds), data = canonicalPlanInput(ds);
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const psById = new Map((ds.production_sources ?? []).map((p) => [p.id, p]));
  const reqById = new Map(requirements.map((r) => [r.id, r]));
  const day = (iso: string) => Math.max(0, diffDays(origin, iso));

  // Who waits for each order, and by when: the plan's own links, followed to the customers. A customer at the plant has
  // the whole of the day asked for; a run or a shipment that draws on the order starts in the morning, in time to be there.
  const pegsFrom = new Map<string, typeof pegs>();
  for (const p of pegs) {
    if ((p.supply_kind !== "order" && p.supply_kind !== "receipt") || p.qty <= 1e-9) continue;
    if (!pegsFrom.has(p.supply_id)) pegsFrom.set(p.supply_id, []);
    pegsFrom.get(p.supply_id)!.push(p);
  }
  const planned = new Map(plan.orders.map((o) => [o.id, o])), firm = new Map(data.receipts.map((r) => [r.id, r]));
  type Wait = Omit<Want, "byHr"> & { on: Day; allDay: boolean };
  const waits = new Map<string, Wait[]>();
  /** What `id` draws on the day `drawn`: the day it is drawn when `id` is to be there on `on`. */
  const drawnBy = (id: string, drawn: Day, on: Day): Day => {
    const o = planned.get(id), rc = firm.get(id);
    try {
      if (o) return drawn - toDay(o.start_date) + leadSchedule(data, { kind: o.kind, source_id: o.source_id, node: nodeKey(o.location, o.product) } as SupplyOption, o.qty, { available: on }).start_date;
      const ps = rc?.kind === "production" ? data.productionSourceById.get(rc.source ?? "") : undefined;
      if (rc && ps && rc.start_date !== null) return drawn - rc.start_date + scheduleMake(data, ps, rc.qty, { available: on }).start_date;
    } catch (e) {
      if (!(e instanceof NoWorkingTime)) throw e;
    }
    return drawn + on - (rc ? rc.confirmed_date ?? rc.due_date : o ? toDay(o.available_date) : on);
  };
  const pegsOn = new Map<string, typeof pegs>();
  for (const p of pegs) if (p.qty > 1e-9) (pegsOn.get(p.requirement_id) ?? pegsOn.set(p.requirement_id, []).get(p.requirement_id)!).push(p);
  /** Who waits for what an order draws, shared out over the supplies it draws from: the first to come serves the first. */
  const shares = new Map<string, Map<string, Wait[]>>();
  const shareOf = (r: (typeof requirements)[number], supply: string): Wait[] => {
    let by = shares.get(r.id);
    if (!by) {
      shares.set(r.id, (by = new Map()));
      const parent = r.parent_order!, total = planned.get(parent)?.qty ?? firm.get(parent)?.qty ?? 0, each = total > 0 ? r.qty / total : 0;
      const queue = each > 0 ? waitsOf(parent).map((w) => ({ ...w, on: drawnBy(parent, toDay(r.date), w.on), allDay: false, qty: w.qty * each })) : [];
      let i = 0;
      for (const p of pegsOn.get(r.id) ?? []) {
        const mine = by.get(p.supply_id) ?? by.set(p.supply_id, []).get(p.supply_id)!;
        for (let left = p.qty; i < queue.length && left > 1e-9;) {
          const w = queue[i], qty = Math.min(left, w.qty), units = (w.units * qty) / w.qty;
          mine.push({ ...w, qty, units });
          left -= qty;
          w.qty -= qty;
          w.units -= units;
          if (w.qty <= 1e-9) i++;
        }
      }
    }
    return by.get(supply) ?? [];
  };
  const waitsOf = (id: string): Wait[] => {
    const known = waits.get(id);
    if (known) return known;
    const out: Wait[] = [], seen = new Set<string>();
    waits.set(id, out); // goods that come round again (repairs) are followed once
    for (const p of pegsFrom.get(id) ?? []) {
      const r = reqById.get(p.requirement_id);
      if (!r) continue;
      if (r.kind === "forecast" || r.kind === "sales_order") {
        out.push({ on: toDay(r.date), allDay: true, qty: p.qty, priority: r.priority, leaf: `${id}\u0001${r.id}`, units: p.qty });
      } else if (r.parent_order && !seen.has(r.id)) {
        seen.add(r.id);
        out.push(...shareOf(r, id));
      }
    }
    return out.sort((a, b) => a.on - b.on || Number(a.allDay) - Number(b.allDay) || a.priority - b.priority);
  };
  const wantsOf = (id: string, location: string, product: string): Want[] => waitsOf(id).map(({ on, allDay, ...w }) => {
    const off = grBefore(data, location, product, on); // off the line in time to be received and checked
    return { ...w, byHr: Math.max(0, off - toDay(origin)) * 24 + (allDay && off === on ? 24 : dayStart) };
  });
  // What each order draws, with the stock, purchase or order the plan sets aside for it, so nothing is counted on twice.
  const partsOf = new Map<string, typeof requirements>();
  for (const r of requirements) {
    if (r.kind !== "dependent" || !r.parent_order || r.qty <= 1e-9) continue;
    if (!partsOf.has(r.parent_order)) partsOf.set(r.parent_order, []);
    partsOf.get(r.parent_order)!.push(r);
  }
  const drawnFrom = new Map<string, string[]>();
  for (const p of pegs) {
    if (p.supply_kind === "on_hand") continue;
    if (!drawnFrom.has(p.requirement_id)) drawnFrom.set(p.requirement_id, []);
    drawnFrom.get(p.requirement_id)!.push(p.supply_id);
  }

  // Collect both firmed production receipts & planned make orders inside scheduling horizon
  const rawOrders: {
    id: string;
    location: string;
    product: string;
    qty: number;
    startDate: string;
    dueDate: string;
    needDate: string;
    sourceId: string;
    firm: boolean;
  }[] = [];

  for (const r of ds.receipts ?? []) {
    if (r.kind !== "production" || (r.qty ?? 0) <= 0) continue;
    const ps = (ds.production_sources ?? []).find((p) => p.id === r.source) ?? (ds.production_sources ?? []).find((p) => p.location === r.location && p.product === r.product);
    // when it was planned to start, else as long before its date as the run takes
    const source = data.productionSourceById.get(ps?.id ?? "");
    const estStart = r.start_date ?? (source ? toIso(scheduleMake(data, source, r.qty, { available: toDay(r.due_date) }).start_date) : r.due_date);
    rawOrders.push({
      id: r.id,
      location: r.location,
      product: r.product,
      qty: r.qty,
      startDate: estStart < origin ? origin : estStart,
      dueDate: r.due_date,
      needDate: r.due_date,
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
      needDate: o.need_date,
      sourceId: o.source_id,
      firm: false,
    });
  }

  const pools = new Map<string, Want[]>();
  const here = new Set(rawOrders.map((o) => o.id));
  let withoutRouting = 0;
  const specs: SchedOrderSpec[] = [];
  const defaultResId = ds.resources?.[0]?.id ?? "RES-1";

  for (const ord of rawOrders) {
    const ps = psById.get(ord.sourceId) ?? (ds.production_sources ?? []).find((p) => p.location === ord.location && p.product === ord.product);
    const routing = ps?.operations ?? [];
    if (routing.length === 0) withoutRouting += 1;

    const source = data.productionSourceById.get(ps?.id ?? ""), enter = source ? entering(source) : null;
    const steps = (
      routing.length > 0
        ? routing
        : [{ seq: 10, resource: defaultResId, alternatives: [], tools: [], setup_hours: 0.5, run_hours_per_unit: 0.002, labor_hours_per_unit: 0, batch_qty: null, batch_hours: 0 }]
    ).map((st) => {
      const rId = st.resource || defaultResId;
      // a step runs everything that enters it: the good units and what this step and the ones after it lose
      const enters = Math.round(ord.qty * (enter?.get(st.seq ?? 10) ?? 1) * 1e6) / 1e6;
      let runH = (st.run_hours_per_unit ?? 0) * enters;
      if (st.batch_qty && st.batch_qty > 0 && st.batch_hours > 0) {
        const batches = Math.ceil(enters / st.batch_qty - 1e-9);
        runH += batches * st.batch_hours;
      }
      runH = Math.max(0.25, Math.round(runH * 1000) / 1000);
      const laborH = Math.max(0, Math.round((st.labor_hours_per_unit ?? 0) * enters * 1000) / 1000);
      return {
        seq: st.seq ?? 10,
        qty: enters,
        partsHr: 0,
        after: [] as string[],
        inOneGo: !!st.batch_qty,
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
    const releaseDay = day(ord.startDate);
    const releaseHr = releaseDay * 24 + dayStart;
    const wants = wantsOf(ord.id, ord.location, ord.product);
    const reserved = planned.get(ord.id)?.sales_order ?? firm.get(ord.id)?.sales_order ?? "", pooled = [ord.location, ord.product, reserved].join("\u0001");
    const pool = pools.get(pooled) ?? pools.set(pooled, []).get(pooled)!;
    pool.push(...wants);
    const dueHr = wants[0]?.byHr ?? day(ord.needDate) * 24 + 24;

    // Parts: each is there when the supply the plan gives it to this order arrives. The step that uses it waits.
    const partsFrom: SchedOrderSpec["partsFrom"] = [];
    const missingParts: string[] = [];
    let heldForParts = 0, couldHr = ord.firm ? releaseHr : dayStart;
    if (waitForParts) {
      const usedAt = new Map((source ? needs(data, source) : []).map((n) => [n.product, n.operation]));
      for (const r of partsOf.get(ord.id) ?? []) {
        const cover = reqCoverage.get(r.id), from = drawnFrom.get(r.id) ?? [];
        if (!cover) continue;
        if (cover.arrives === null) {
          missingParts.push(r.product);
          continue;
        }
        const hr = day(cover.arrives) * 24 + dayStart, step = steps.find((x) => x.seq === usedAt.get(r.product)) ?? steps[0];
        const needHr = Math.max(releaseHr, day(r.date) * 24 + dayStart), made = [...new Set(from.filter((x) => here.has(x)))];
        // made in this same schedule: there once that order is done
        for (const id of made) {
          step.after.push(id);
          partsFrom.push({ supply: id, product: r.product, available: hr, scheduled: true, needHr });
        }
        if (made.length && from.every((x) => here.has(x))) continue;
        couldHr = Math.max(couldHr, hr);
        if (hr <= releaseHr) continue;
        step.partsHr = Math.max(step.partsHr, hr);
        heldForParts = Math.max(heldForParts, hr - needHr);
        const supply = from.filter((x) => !here.has(x)).at(-1);
        if (supply) partsFrom.push({ supply, product: r.product, available: hr, scheduled: false, needHr });
      }
    }
    const partsReadyHr = Math.max(releaseHr, ...steps.map((x) => x.partsHr));

    const totalWorkHours = steps.reduce((s, st) => s + st.setupHours + st.runHours, 0);
    const known = new Map<number, number>();
    const readyFrom = source && source.fixed_lead_time_workdays !== null ? (startHr: number) => {
      const on = Math.floor(startHr / 24);
      if (!known.has(on)) {
        let end = startHr;
        try {
          end = (scheduleMake(data, source, ord.qty, { start: toDay(origin) + on }).due_date - toDay(origin)) * 24 + dayStart;
        } catch (e) {
          if (!(e instanceof NoWorkingTime)) throw e;
        }
        known.set(on, end);
      }
      return known.get(on)!;
    } : null;
    const frozen = ord.firm && frozenDays > 0 && releaseDay <= frozenDays;

    specs.push({
      id: ord.id,
      location: ord.location,
      product: ord.product,
      group,
      qty: ord.qty,
      releaseHr,
      couldHr: Math.min(releaseHr, couldHr),
      dueHr,
      mrpStartDate: ord.startDate,
      mrpDueDate: ord.dueDate,
      firm: ord.firm,
      frozen,
      whole: data.whole(ord.product),
      pool,
      priority: Math.min(9, ...wants.map((w) => w.priority)),
      readyFrom,
      afterHr: Math.max(0, grAfter(data, ord.location, ord.product, toDay(ord.dueDate)) - toDay(ord.dueDate)) * 24,
      partsReadyHr,
      heldForParts,
      partsFrom,
      missingParts,
      totalWorkHours,
      steps,
    });
  }

  for (const p of pools.values()) p.sort((a, b) => a.byHr - b.byHr || a.priority - b.priority);
  return { specs, beyondHorizon, withoutRouting };
}
