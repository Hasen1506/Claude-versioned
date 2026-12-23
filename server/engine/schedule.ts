import {
  addDays,
  computePlanBundle,
  diffDays,
  isWorkday,
  resourceHoursPerDay,
  weekdayMon0,
} from "./core.ts";
import { memoizeEngine } from "./cache.ts";
import { freeNumber, reservationsOf } from "./firm.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { needs } from "./plan/structure.ts";
import type {
  Dataset,
  S,
  ScheduleComparison,
  ScheduleResult,
} from "../types.ts";

// ---------------------------------------------------------------------------
// PP/DS Finite-Capacity Shop-Floor Scheduler
// - Shift-window & holiday/calendar-aware machine clock (with optional overtime)
// - Parallel identical machine units (r.units) & alternative routing resources
// - Sequence-dependent changeover matrix (ds.changeovers + setup_group + minor_setup_factor)
// - Material / component readiness gating (wait_for_parts)
// - 6 dispatching rules (edd, spt, slack, cr, campaign, backward) + manual sequence/hold
// - Multi-pass Iterated Local Search (swap + insertion + campaign clustering)
// - Live schedule apply back to firm/planned production orders
// ---------------------------------------------------------------------------

type StartRule = "edd" | "spt" | "slack" | "cr" | "campaign" | "backward";

interface ShiftWindow {
  start: number; // hours from origin 00:00
  end: number;
  overtimeEnd: number;
}

interface MachineClock {
  resourceId: string;
  units: number;
  efficiency: number;
  finite: boolean;
  windows: ShiftWindow[];
  otRate: number;
  availableRegularHours: number;
}

interface SchedOrderSpec {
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

interface EvalOutput {
  ops: ScheduleResult["ops"];
  orders: ScheduleResult["orders"];
  resources: ScheduleResult["resources"];
  labour: ScheduleResult["labour"];
  kpis: ScheduleResult["kpis"];
  otHoursByRes: Record<string, number>;
  otCost: number;
}

function buildResourceClock(
  ds: Dataset,
  res: NonNullable<Dataset["resources"]>[number],
  origin: string,
  horizonDays: number,
  dayStartHour: number,
): MachineClock {
  const units = Math.max(1, Math.round(res.units ?? 1));
  const eff = Math.max(0.1, res.efficiency ?? 1);
  const finite = res.finite !== false;
  const otRate = res.overtime_cost_per_hour ?? 0;
  const otPerDay = Math.max(0, res.overtime_hours_per_day ?? 0);
  const totalDays = horizonDays + 60; // extra buffer so late jobs always complete cleanly
  const windows: ShiftWindow[] = [];
  let availReg = 0;

  const shiftWeekdays = res.shifts?.[0]?.weekdays ?? null;
  const calId = res.calendar ?? null;

  for (let d = 0; d < totalDays; d++) {
    const iso = addDays(origin, d);
    // Determine effective units / shifts for this date via capacity_changes
    let dayUnits = units;
    let dayShiftsPerDay = res.shifts_per_day ?? 1;
    let dayEff = eff;
    for (const ch of res.capacity_changes ?? []) {
      if (iso >= ch.valid_from && (!ch.valid_to || iso <= ch.valid_to)) {
        if (ch.units != null) dayUnits = ch.units;
        if (ch.shifts_per_day != null) dayShiftsPerDay = ch.shifts_per_day;
        if (ch.efficiency != null) dayEff = Math.max(0.1, ch.efficiency);
      }
    }
    if (dayUnits <= 0) continue;

    // Check calendar / weekdays
    const dow = weekdayMon0(iso);
    let working = true;
    if (shiftWeekdays && shiftWeekdays.length > 0) {
      working = shiftWeekdays.includes(dow);
    } else {
      working = isWorkday(ds, calId, iso);
    }
    if (!working) continue;

    const baseHrsPerUnit = Math.min(24, Math.max(1, (res.hours_per_shift ?? 8) * Math.max(1, dayShiftsPerDay)));
    const wStart = d * 24 + dayStartHour;
    const wEnd = Math.min((d + 1) * 24, wStart + baseHrsPerUnit);
    const wOtEnd = Math.min((d + 1) * 24, wEnd + otPerDay);
    if (wEnd > wStart) {
      windows.push({ start: wStart, end: wEnd, overtimeEnd: wOtEnd });
      if (d < horizonDays) {
        availReg += (wEnd - wStart) * dayUnits * dayEff;
      }
    }
  }

  return {
    resourceId: res.id,
    units,
    efficiency: eff,
    finite,
    windows,
    otRate,
    availableRegularHours: Math.round(availReg * 100) / 100,
  };
}

/**
 * Advance `workHours` on a machine's shift clock starting at or after `earliestHr`.
 * Returns exact `{ startHr, endHr, overtimeUsed }` respecting non-working night/weekend/holiday gaps.
 */
function advanceOnClock(
  clock: MachineClock | undefined,
  earliestHr: number,
  workHours: number,
  allowOvertime: boolean,
): { startHr: number; endHr: number; overtimeUsed: number } {
  if (!clock || !clock.finite || clock.windows.length === 0) {
    const startHr = Math.max(0, earliestHr);
    return { startHr, endHr: startHr + workHours, overtimeUsed: 0 };
  }
  const effWork = workHours / Math.max(0.1, clock.efficiency);
  if (effWork <= 1e-9) {
    // Snap to next working window start if currently outside shift
    for (const w of clock.windows) {
      const capEnd = allowOvertime ? w.overtimeEnd : w.end;
      if (capEnd > earliestHr + 1e-9) {
        const s = Math.max(earliestHr, w.start);
        return { startHr: s, endHr: s, overtimeUsed: 0 };
      }
    }
    return { startHr: earliestHr, endHr: earliestHr, overtimeUsed: 0 };
  }

  let rem = effWork;
  let actualStart: number | null = null;
  let endHr = earliestHr;
  let otUsed = 0;

  for (const w of clock.windows) {
    const capEnd = allowOvertime ? w.overtimeEnd : w.end;
    if (capEnd <= earliestHr + 1e-9) continue;
    const segStart = Math.max(earliestHr, w.start);
    if (segStart >= capEnd - 1e-9) continue;

    if (actualStart === null) actualStart = segStart;

    const regAvail = Math.max(0, w.end - segStart);
    if (rem <= regAvail + 1e-9) {
      endHr = segStart + rem;
      rem = 0;
      break;
    }
    rem -= regAvail;
    endHr = w.end;

    if (allowOvertime && w.overtimeEnd > w.end + 1e-9) {
      const otStart = Math.max(segStart, w.end);
      const otAvail = Math.max(0, w.overtimeEnd - otStart);
      if (rem <= otAvail + 1e-9) {
        otUsed += rem;
        endHr = otStart + rem;
        rem = 0;
        break;
      }
      rem -= otAvail;
      otUsed += otAvail;
      endHr = w.overtimeEnd;
    }
  }

  if (actualStart === null) actualStart = earliestHr;
  if (rem > 1e-9) {
    endHr = Math.max(endHr, actualStart) + rem;
  }
  return { startHr: actualStart, endHr, overtimeUsed: otUsed };
}

function lookupChangeoverHours(
  ds: Dataset,
  resourceId: string,
  prevProduct: string | null,
  prevGroup: string | null,
  nextProduct: string,
  nextGroup: string,
  defaultSetup: number,
  minorFactor: number,
): number {
  if (prevProduct === null) return defaultSetup;
  if (prevProduct === nextProduct) return 0;

  // Check explicit sequence-dependent changeover matrix on ds.changeovers
  const mat = ds.changeovers ?? [];
  const exactRes = mat.find(
    (c) => c.resource === resourceId && c.from_group === prevGroup && c.to_group === nextGroup,
  );
  if (exactRes) return Math.max(0, exactRes.hours);

  const generic = mat.find(
    (c) => (!c.resource || c.resource === "") && c.from_group === prevGroup && c.to_group === nextGroup,
  );
  if (generic) return Math.max(0, generic.hours);

  // Same setup group -> minor setup
  if (prevGroup && nextGroup && prevGroup === nextGroup) {
    return Math.round(defaultSetup * minorFactor * 1000) / 1000;
  }
  return defaultSetup;
}

function buildOrderSpecs(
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

function orderByRule(
  specs: SchedOrderSpec[],
  rule: StartRule,
  backwardBufferDays: number,
  manualSeqOrder: Map<string, number> | null,
): SchedOrderSpec[] {
  const list = [...specs];
  if (manualSeqOrder && manualSeqOrder.size > 0) {
    return list.sort((a, b) => {
      const ia = manualSeqOrder.get(a.id) ?? 999999;
      const ib = manualSeqOrder.get(b.id) ?? 999999;
      if (ia !== ib) return ia - ib;
      return a.dueHr - b.dueHr;
    });
  }

  switch (rule) {
    case "spt":
      return list.sort((a, b) => a.totalWorkHours - b.totalWorkHours || a.dueHr - b.dueHr);
    case "slack":
      return list.sort(
        (a, b) => (a.dueHr - a.partsReadyHr - a.totalWorkHours) - (b.dueHr - b.partsReadyHr - b.totalWorkHours),
      );
    case "cr":
      return list.sort((a, b) => {
        const cra = (a.dueHr - a.partsReadyHr) / Math.max(0.5, a.totalWorkHours);
        const crb = (b.dueHr - b.partsReadyHr) / Math.max(0.5, b.totalWorkHours);
        return cra - crb || a.dueHr - b.dueHr;
      });
    case "campaign": {
      // Group by setup group within rolling 10-day due buckets, nearest changeover first
      return list.sort((a, b) => {
        const ba = Math.floor(a.dueHr / (10 * 24));
        const bb = Math.floor(b.dueHr / (10 * 24));
        if (ba !== bb) return ba - bb;
        const gCmp = a.group.localeCompare(b.group);
        if (gCmp !== 0) return gCmp;
        const pCmp = a.product.localeCompare(b.product);
        if (pCmp !== 0) return pCmp;
        return a.dueHr - b.dueHr;
      });
    }
    case "backward": {
      const bufHr = Math.max(0, backwardBufferDays) * 24;
      return list.sort(
        (a, b) => (a.dueHr - a.totalWorkHours - bufHr) - (b.dueHr - b.totalWorkHours - bufHr),
      );
    }
    case "edd":
    default:
      return list.sort((a, b) => a.dueHr - b.dueHr || a.releaseHr - b.releaseHr || a.id.localeCompare(b.id));
  }
}

function evaluateSequence(
  ds: Dataset,
  orderedSpecs: SchedOrderSpec[],
  clocks: Map<string, MachineClock>,
  origin: string,
  dayStart: number,
  minorFactor: number,
  weights: { tardiness: number; setup: number; earliness: number; makespan: number },
  allowOvertime: boolean,
  holds: Record<string, number>,
  backwardMode: boolean,
  backwardBufferDays: number,
  baselineCompletionMap?: Map<string, number>,
  manualOpMachine?: Map<string, string> | null,
): EvalOutput {
  // Per (resourceId, unitIdx) cursor & last product/group
  const unitCursor = new Map<string, number[]>();
  const unitLastProd = new Map<string, (string | null)[]>();
  const unitLastGroup = new Map<string, (string | null)[]>();
  const resBusy = new Map<string, number>();
  const resSetup = new Map<string, number>();
  const resChangeovers = new Map<string, number>();
  const resSeq = new Map<string, string[]>();
  const otHoursByRes: Record<string, number> = {};
  let totalOtCost = 0;

  // Secondary resource constraints: Tooling exclusivity intervals & Labour pools
  const toolIntervals = new Map<string, [number, number][]>();
  const toolUnits = new Map<string, number>();
  const resById = new Map((ds.resources ?? []).map((r) => [r.id, r]));
  const laborResources = (ds.resources ?? []).filter((r) => r.kind === "labor");
  const laborLoadByResDay = new Map<string, Map<number, number>>();
  for (const r of ds.resources ?? []) {
    if (r.kind === "tool") {
      toolUnits.set(r.id, Math.max(1, Math.round(r.units ?? 1)));
    }
  }

  const addLaborLoad = (laborResId: string, startHr: number, endHr: number, totalHrs: number) => {
    if (totalHrs <= 1e-6) return;
    if (!laborLoadByResDay.has(laborResId)) laborLoadByResDay.set(laborResId, new Map());
    const dayMap = laborLoadByResDay.get(laborResId)!;
    const d0 = Math.max(0, Math.floor(startHr / 24));
    const d1 = Math.max(d0, Math.floor(Math.max(startHr, endHr - 1e-6) / 24));
    const spanDays = Math.max(1, d1 - d0 + 1);
    const perDay = totalHrs / spanDays;
    for (let d = d0; d <= d1; d++) {
      dayMap.set(d, (dayMap.get(d) ?? 0) + perDay);
    }
  };

  const ensureRes = (rId: string) => {
    if (!unitCursor.has(rId)) {
      const u = clocks.get(rId)?.units ?? 1;
      unitCursor.set(rId, new Array(u).fill(dayStart));
      unitLastProd.set(rId, new Array(u).fill(null));
      unitLastGroup.set(rId, new Array(u).fill(null));
      resBusy.set(rId, 0);
      resSetup.set(rId, 0);
      resChangeovers.set(rId, 0);
      resSeq.set(rId, []);
    }
  };

  for (const r of ds.resources ?? []) ensureRes(r.id);

  const ops: ScheduleResult["ops"] = [];
  const ordersOut: ScheduleResult["orders"] = [];
  let lateOrders = 0;
  let waitingForParts = 0;
  let totalTardiness = 0;
  let totalEarliness = 0;
  let totalSetup = 0;
  let totalChangeovers = 0;
  let makespan = 0;

  for (const spec of orderedSpecs) {
    const holdHr = holds[spec.id] ?? 0;
    let earliestStart = Math.max(spec.releaseHr, spec.partsReadyHr, holdHr);
    if (backwardMode) {
      const jitTarget = spec.dueHr - spec.totalWorkHours - backwardBufferDays * 24;
      if (jitTarget > earliestStart) earliestStart = jitTarget;
    }

    let orderCursor = earliestStart;
    if (spec.heldForParts > 0.1 || spec.missingParts.length > 0) waitingForParts += 1;

    for (const st of spec.steps) {
      const opKey = `${spec.id}:${st.seq}`;
      const allCandidates = [st.resource, ...st.alternatives];
      const pinned = manualOpMachine?.get(opKey);
      const candidates = pinned && allCandidates.includes(pinned) ? [pinned] : allCandidates;
      let bestChoice: {
        rId: string;
        unitIdx: number;
        setupStart: number;
        runStart: number;
        endHr: number;
        setupH: number;
        runH: number;
        prevProd: string | null;
        otUsed: number;
      } | null = null;

      for (const candRes of candidates) {
        ensureRes(candRes);
        const clk = clocks.get(candRes);
        const cursors = unitCursor.get(candRes)!;
        const lastProds = unitLastProd.get(candRes)!;
        const lastGroups = unitLastGroup.get(candRes)!;

        for (let u = 0; u < cursors.length; u++) {
          const prevP = lastProds[u];
          const prevG = lastGroups[u];
          const setupH = lookupChangeoverHours(
            ds,
            candRes,
            prevP,
            prevG,
            spec.product,
            spec.group,
            st.setupHours,
            minorFactor,
          );
          let readyAt = Math.max(orderCursor, cursors[u]);
          let setupAdv = advanceOnClock(clk, readyAt, setupH, allowOvertime);
          let runAdv = advanceOnClock(clk, setupAdv.endHr, st.runHours, allowOvertime);

          // Enforce secondary tooling exclusivity: two operations needing the same tool never overlap
          if (st.tools.length > 0) {
            for (let guard = 0; guard < 200; guard++) {
              const occStart = setupAdv.startHr;
              const occEnd = runAdv.endHr;
              let pushTo: number | null = null;
              for (const tId of st.tools) {
                const cap = toolUnits.get(tId) ?? 1;
                const ivs = toolIntervals.get(tId) ?? [];
                const overlapping = ivs.filter(([a, b]) => a < occEnd - 1e-6 && b > occStart + 1e-6);
                if (overlapping.length >= cap) {
                  // Advance to the earliest end among the top `cap` overlapping intervals
                  const sortedEnds = overlapping.map(([, b]) => b).sort((a, b) => a - b);
                  const freeAt = sortedEnds[overlapping.length - cap];
                  if (pushTo === null || freeAt > pushTo) pushTo = freeAt;
                }
              }
              if (pushTo === null || pushTo <= readyAt + 1e-6) break;
              readyAt = pushTo;
              setupAdv = advanceOnClock(clk, readyAt, setupH, allowOvertime);
              runAdv = advanceOnClock(clk, setupAdv.endHr, st.runHours, allowOvertime);
            }
          }

          const candEnd = runAdv.endHr;

          if (
            !bestChoice ||
            candEnd < bestChoice.endHr - 1e-6 ||
            (Math.abs(candEnd - bestChoice.endHr) <= 1e-6 && setupH < bestChoice.setupH)
          ) {
            bestChoice = {
              rId: candRes,
              unitIdx: u,
              setupStart: setupAdv.startHr,
              runStart: setupH > 1e-6 ? setupAdv.endHr : runAdv.startHr,
              endHr: candEnd,
              setupH,
              runH: st.runHours,
              prevProd: prevP,
              otUsed: setupAdv.overtimeUsed + runAdv.overtimeUsed,
            };
          }
        }
      }

      const chosen = bestChoice!;
      const key = `${spec.id}:${st.seq}`;
      ops.push({
        id: key,
        key,
        order: spec.id,
        seq: st.seq,
        sub: 0,
        product: spec.product,
        group: spec.group,
        resource: chosen.rId,
        unit: chosen.unitIdx,
        qty: spec.qty,
        setup_start: Math.round(chosen.setupStart * 100) / 100,
        run_start: Math.round(chosen.runStart * 100) / 100,
        end: Math.round(chosen.endHr * 100) / 100,
        setup_hours: Math.round(chosen.setupH * 100) / 100,
        run_hours: Math.round(chosen.runH * 100) / 100,
        setup_from: chosen.prevProd,
        late: chosen.endHr > spec.dueHr + 0.1,
        machines: candidates,
      });

      // Book secondary tool intervals & tool resource utilization
      for (const tId of st.tools) {
        if (!toolIntervals.has(tId)) toolIntervals.set(tId, []);
        toolIntervals.get(tId)!.push([chosen.setupStart, chosen.endHr]);
        if (resBusy.has(tId)) {
          resBusy.set(tId, (resBusy.get(tId) ?? 0) + chosen.runH + chosen.setupH);
          resSeq.get(tId)?.push(key);
        }
      }

      // Track daily labour pool utilization
      const chosenResObj = resById.get(chosen.rId);
      if (chosenResObj?.kind === "labor") {
        addLaborLoad(chosen.rId, chosen.setupStart, chosen.endHr, chosen.setupH + chosen.runH);
      } else if (st.laborHours > 0) {
        const pool =
          laborResources.find((lr) => lr.location === spec.location) ??
          laborResources[0];
        if (pool) {
          addLaborLoad(pool.id, chosen.runStart, chosen.endHr, st.laborHours);
          resBusy.set(pool.id, (resBusy.get(pool.id) ?? 0) + st.laborHours);
        }
      }

      unitCursor.get(chosen.rId)![chosen.unitIdx] = chosen.endHr;
      unitLastProd.get(chosen.rId)![chosen.unitIdx] = spec.product;
      unitLastGroup.get(chosen.rId)![chosen.unitIdx] = spec.group;
      resBusy.set(chosen.rId, (resBusy.get(chosen.rId) ?? 0) + chosen.runH);
      resSetup.set(chosen.rId, (resSetup.get(chosen.rId) ?? 0) + chosen.setupH);
      if (chosen.setupH > 1e-6) {
        resChangeovers.set(chosen.rId, (resChangeovers.get(chosen.rId) ?? 0) + 1);
        totalChangeovers += 1;
      }
      resSeq.get(chosen.rId)!.push(key);
      if (chosen.otUsed > 1e-6) {
        otHoursByRes[chosen.rId] = Math.round(((otHoursByRes[chosen.rId] ?? 0) + chosen.otUsed) * 100) / 100;
        totalOtCost += chosen.otUsed * (clocks.get(chosen.rId)?.otRate ?? 0);
      }

      totalSetup += chosen.setupH;
      if (chosen.endHr > makespan) makespan = chosen.endHr;
      orderCursor = chosen.endHr;
    }

    const tard = Math.max(0, orderCursor - spec.dueHr);
    const early = Math.max(0, spec.dueHr - orderCursor);
    if (tard > 0.1) lateOrders += 1;
    totalTardiness += tard;
    totalEarliness += early;

    const finishDate = addDays(origin, Math.floor(orderCursor / 24));
    const baseComp = baselineCompletionMap?.get(spec.id) ?? orderCursor;

    ordersOut.push({
      id: spec.id,
      location: spec.location,
      product: spec.product,
      group: spec.group,
      qty: spec.qty,
      release: Math.round(spec.releaseHr * 100) / 100,
      due: Math.round(spec.dueHr * 100) / 100,
      completion: Math.round(orderCursor * 100) / 100,
      lateness_hours: Math.round(tard * 100) / 100,
      tardy: tard > 0.1,
      baseline_completion: Math.round(baseComp * 100) / 100,
      mrp_start_date: spec.mrpStartDate,
      mrp_due_date: spec.mrpDueDate,
      firm: spec.firm,
      parts_ready: Math.round(spec.partsReadyHr * 100) / 100,
      held_for_parts: spec.heldForParts,
      parts_from: spec.partsFrom,
      missing_parts: spec.missingParts,
      finish_date: finishDate,
      available_date: finishDate,
      days_late: Math.max(0, diffDays(spec.mrpDueDate, finishDate)),
      frozen: spec.frozen,
      hold: holds[spec.id] ?? null,
    });
  }

  const objective =
    weights.tardiness * totalTardiness +
    weights.setup * totalSetup +
    weights.earliness * totalEarliness +
    weights.makespan * makespan;

  const resources: ScheduleResult["resources"] = (ds.resources ?? []).map((r) => {
    const clk = clocks.get(r.id);
    const busy = Math.round((resBusy.get(r.id) ?? 0) * 100) / 100;
    const setup = Math.round((resSetup.get(r.id) ?? 0) * 100) / 100;
    const avail = clk?.availableRegularHours ?? Math.round(resourceHoursPerDay(r) * 30 * 100) / 100;
    const seq = resSeq.get(r.id) ?? [];
    const visWindows: [number, number][] = (clk?.windows ?? []).slice(0, 60).map((w) => [w.start, w.end]);
    return {
      id: r.id,
      name: r.name || r.id,
      kind: r.kind ?? "machine",
      units: r.units ?? 1,
      finite: r.finite ?? true,
      efficiency: r.efficiency ?? 1,
      windows: visWindows.length > 0 ? visWindows : [[dayStart, dayStart + 8]],
      busy_hours: busy,
      setup_hours: setup,
      available_hours: avail,
      utilization: avail > 0 ? Math.round(((busy + setup) / avail) * 1000) / 1000 : 0,
      changeovers: resChangeovers.get(r.id) ?? 0,
      sequence: seq,
    };
  });

  const kpis: ScheduleResult["kpis"] = {
    orders: ordersOut.length,
    operations: ops.length,
    late_orders: lateOrders,
    waiting_for_parts: waitingForParts,
    tardiness_hours: Math.round(totalTardiness * 100) / 100,
    earliness_hours: Math.round(totalEarliness * 100) / 100,
    max_lateness_hours: Math.max(0, ...ordersOut.map((o) => o.lateness_hours)),
    setup_hours: Math.round(totalSetup * 100) / 100,
    changeovers: totalChangeovers,
    makespan_hours: Math.round(makespan * 100) / 100,
    objective: Math.round(objective * 100) / 100,
  };

  // Assemble daily labour pool utilization table
  const labour: ScheduleResult["labour"] = [];
  for (const [resId, dayMap] of laborLoadByResDay.entries()) {
    const lr = resById.get(resId);
    const dailyAvailBase = lr ? resourceHoursPerDay(lr) : 8;
    const calId = lr?.calendar ?? null;
    for (const [dayIdx, reqRaw] of dayMap.entries()) {
      const date = addDays(origin, dayIdx);
      const working = isWorkday(ds, calId, date);
      const avail = working ? Math.round(dailyAvailBase * 100) / 100 : 0;
      const req = Math.round(reqRaw * 100) / 100;
      labour.push({
        resource: resId,
        date,
        required: req,
        available: avail,
        overload: req > avail + 1e-6,
      });
    }
  }
  labour.sort((a, b) => a.date.localeCompare(b.date) || a.resource.localeCompare(b.resource));

  return {
    ops,
    orders: ordersOut,
    resources,
    labour,
    kpis,
    otHoursByRes,
    otCost: Math.round(totalOtCost * 100) / 100,
  };
}

function runLocalSearch(
  ds: Dataset,
  initialOrder: SchedOrderSpec[],
  clocks: Map<string, MachineClock>,
  origin: string,
  dayStart: number,
  minorFactor: number,
  weights: { tardiness: number; setup: number; earliness: number; makespan: number },
  allowOvertime: boolean,
  holds: Record<string, number>,
  backwardMode: boolean,
  backwardBufferDays: number,
  extraOptimizerPass: boolean,
  baselineCompletionMap: Map<string, number>,
): {
  bestOrder: SchedOrderSpec[];
  bestEval: EvalOutput;
  movesTried: number;
  movesAccepted: number;
  passes: number;
  trace: number[];
} {
  let bestOrder = [...initialOrder];
  let bestEval = evaluateSequence(
    ds,
    bestOrder,
    clocks,
    origin,
    dayStart,
    minorFactor,
    weights,
    allowOvertime,
    holds,
    backwardMode,
    backwardBufferDays,
    baselineCompletionMap,
  );
  const trace: number[] = [bestEval.kpis.objective];
  let movesTried = 0;
  let movesAccepted = 0;
  let passes = 0;

  const n = bestOrder.length;
  if (n <= 1) {
    return { bestOrder, bestEval, movesTried, movesAccepted, passes: 1, trace };
  }

  // Also test alternate rule starts (campaign, edd, slack, spt) as warm candidates!
  if (extraOptimizerPass || n <= 80) {
    for (const altRule of ["edd", "campaign", "slack", "spt", "cr"] as StartRule[]) {
      const cand = orderByRule(initialOrder, altRule, backwardBufferDays, null);
      movesTried += 1;
      const ev = evaluateSequence(
        ds,
        cand,
        clocks,
        origin,
        dayStart,
        minorFactor,
        weights,
        allowOvertime,
        holds,
        altRule === "backward",
        backwardBufferDays,
        baselineCompletionMap,
      );
      if (ev.kpis.objective < bestEval.kpis.objective - 1e-4) {
        bestOrder = cand;
        bestEval = ev;
        movesAccepted += 1;
        trace.push(bestEval.kpis.objective);
      }
    }
  }

  const maxPasses = extraOptimizerPass ? 6 : 3;
  const maxWindow = Math.min(n - 1, extraOptimizerPass ? 12 : 6);
  const maxMoves = extraOptimizerPass ? 600 : 250;

  for (let pass = 0; pass < maxPasses && movesTried < maxMoves; pass++) {
    passes += 1;
    let improvedInPass = false;

    // 1. Windowed pair swaps (respecting frozen orders)
    for (let i = 0; i < n - 1 && movesTried < maxMoves; i++) {
      if (bestOrder[i].frozen) continue;
      for (let gap = 1; gap <= maxWindow && i + gap < n && movesTried < maxMoves; gap++) {
        const j = i + gap;
        if (bestOrder[j].frozen) continue;
        // Skip swapping identical product/due orders with no change
        if (bestOrder[i].product === bestOrder[j].product && Math.abs(bestOrder[i].dueHr - bestOrder[j].dueHr) < 1) {
          continue;
        }
        movesTried += 1;
        const cand = [...bestOrder];
        const tmp = cand[i];
        cand[i] = cand[j];
        cand[j] = tmp;

        const ev = evaluateSequence(
          ds,
          cand,
          clocks,
          origin,
          dayStart,
          minorFactor,
          weights,
          allowOvertime,
          holds,
          backwardMode,
          backwardBufferDays,
          baselineCompletionMap,
        );
        if (ev.kpis.objective < bestEval.kpis.objective - 1e-4) {
          bestOrder = cand;
          bestEval = ev;
          movesAccepted += 1;
          improvedInPass = true;
          trace.push(bestEval.kpis.objective);
        }
      }
    }

    // 2. Campaign relocation (move matching setup-group order next to its sibling)
    for (let i = 0; i < n && movesTried < maxMoves; i++) {
      if (bestOrder[i].frozen) continue;
      for (let j = i + 2; j < Math.min(n, i + maxWindow + 2) && movesTried < maxMoves; j++) {
        if (bestOrder[j].frozen) continue;
        if (bestOrder[j].group !== bestOrder[i].group) continue;
        movesTried += 1;
        const cand = [...bestOrder];
        const [moved] = cand.splice(j, 1);
        cand.splice(i + 1, 0, moved);
        const ev = evaluateSequence(
          ds,
          cand,
          clocks,
          origin,
          dayStart,
          minorFactor,
          weights,
          allowOvertime,
          holds,
          backwardMode,
          backwardBufferDays,
          baselineCompletionMap,
        );
        if (ev.kpis.objective < bestEval.kpis.objective - 1e-4) {
          bestOrder = cand;
          bestEval = ev;
          movesAccepted += 1;
          improvedInPass = true;
          trace.push(bestEval.kpis.objective);
        }
      }
    }

    if (!improvedInPass) break;
  }

  return { bestOrder, bestEval, movesTried, movesAccepted, passes, trace };
}

/** Deterministic PRNG for reproducible Simulated Annealing metaheuristic optimization. */
function saRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Multi-Start Simulated Annealing + Critical-Tardy Relocation + Steepest-Descent Polish.
 * Evaluates all 6 dispatch rules as initial seeds, runs SA across swap / critical-tardy
 * promotion / campaign-cluster / 2-opt segment-reversal neighborhoods, and guarantees
 * an objective <= every individual greedy dispatch rule.
 */
function runMetaheuristicOptimize(
  ds: Dataset,
  specs: SchedOrderSpec[],
  clocks: Map<string, MachineClock>,
  origin: string,
  dayStart: number,
  minorFactor: number,
  weights: { tardiness: number; setup: number; earliness: number; makespan: number },
  allowOvertime: boolean,
  holds: Record<string, number>,
  backwardBufferDays: number,
  baselineCompletionMap: Map<string, number>,
): {
  bestOrder: SchedOrderSpec[];
  bestEval: EvalOutput;
  movesTried: number;
  movesAccepted: number;
  passes: number;
  trace: number[];
  bestSeedRule: StartRule;
} {
  const allRules: StartRule[] = ["edd", "spt", "slack", "cr", "campaign", "backward"];
  let bestSeedRule: StartRule = "edd";
  let bestOrder = orderByRule(specs, "edd", backwardBufferDays, null);
  let bestEval = evaluateSequence(
    ds,
    bestOrder,
    clocks,
    origin,
    dayStart,
    minorFactor,
    weights,
    allowOvertime,
    holds,
    false,
    backwardBufferDays,
    baselineCompletionMap,
  );
  let movesTried = 1;
  let movesAccepted = 0;
  const trace = [bestEval.kpis.objective];

  // Phase A: Multi-start across all 6 priority dispatching rules
  for (const r of allRules.slice(1)) {
    const ord = orderByRule(specs, r, backwardBufferDays, null);
    const ev = evaluateSequence(
      ds,
      ord,
      clocks,
      origin,
      dayStart,
      minorFactor,
      weights,
      allowOvertime,
      holds,
      r === "backward",
      backwardBufferDays,
      baselineCompletionMap,
    );
    movesTried += 1;
    if (ev.kpis.objective < bestEval.kpis.objective - 1e-4) {
      bestSeedRule = r;
      bestOrder = ord;
      bestEval = ev;
      movesAccepted += 1;
      trace.push(bestEval.kpis.objective);
    }
  }

  const n = bestOrder.length;
  if (n < 2) {
    return { bestOrder, bestEval, movesTried, movesAccepted, passes: 1, trace, bestSeedRule };
  }

  // Phase B: Simulated Annealing over 4 complementary neighborhoods
  let curOrder = [...bestOrder];
  let curEval = bestEval;
  const rng = saRng(1337 + n * 31);
  const maxSaIter = Math.min(240, Math.max(90, n * 6));
  const tStart = Math.max(2.0, curEval.kpis.objective * 0.08);
  const tEnd = 0.05;
  const cool = Math.pow(tEnd / tStart, 1 / Math.max(1, maxSaIter));
  let temp = tStart;

  const movableIdx: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!curOrder[i].frozen) movableIdx.push(i);
  }
  if (movableIdx.length >= 2) {
    for (let it = 0; it < maxSaIter; it++) {
      const cand = [...curOrder];
      const opType = rng();

      if (opType < 0.35) {
        // Neighborhood 1: Critical-tardy order promotion (pick a late order and pull it earlier)
        const lateIds = new Set(curEval.orders.filter((o) => o.tardy || o.lateness_hours > 0.01).map((o) => o.id));
        const latePositions = movableIdx.filter((idx) => lateIds.has(cand[idx].id) && idx > 0);
        if (latePositions.length > 0) {
          const from = latePositions[Math.floor(rng() * latePositions.length)];
          const jump = 1 + Math.floor(rng() * Math.min(from, 8));
          const to = Math.max(0, from - jump);
          if (!cand[to].frozen) {
            const [item] = cand.splice(from, 1);
            cand.splice(to, 0, item);
          } else continue;
        } else {
          const a = movableIdx[Math.floor(rng() * movableIdx.length)];
          const b = movableIdx[Math.floor(rng() * movableIdx.length)];
          if (a === b) continue;
          const tmp = cand[a];
          cand[a] = cand[b];
          cand[b] = tmp;
        }
      } else if (opType < 0.65) {
        // Neighborhood 2: Random pair swap among movable orders
        const a = movableIdx[Math.floor(rng() * movableIdx.length)];
        const b = movableIdx[Math.floor(rng() * movableIdx.length)];
        if (a === b) continue;
        const tmp = cand[a];
        cand[a] = cand[b];
        cand[b] = tmp;
      } else if (opType < 0.85) {
        // Neighborhood 3: Campaign clustering (pull a matching setup-group sibling adjacent)
        const a = movableIdx[Math.floor(rng() * movableIdx.length)];
        const grp = cand[a].group;
        const siblings = movableIdx.filter((idx) => idx !== a && cand[idx].group === grp);
        if (siblings.length > 0) {
          const b = siblings[Math.floor(rng() * siblings.length)];
          const [moved] = cand.splice(b, 1);
          const insertAt = Math.min(cand.length, b < a ? a : a + 1);
          cand.splice(insertAt, 0, moved);
        } else continue;
      } else {
        // Neighborhood 4: 2-opt short window reversal (only if no frozen items inside window)
        const a = movableIdx[Math.floor(rng() * movableIdx.length)];
        const len = 2 + Math.floor(rng() * Math.min(4, n - a));
        const end = Math.min(n - 1, a + len - 1);
        let hasFrozen = false;
        for (let k = a; k <= end; k++) {
          if (cand[k].frozen) {
            hasFrozen = true;
            break;
          }
        }
        if (hasFrozen || end <= a) continue;
        let l = a;
        let r = end;
        while (l < r) {
          const tmp = cand[l];
          cand[l] = cand[r];
          cand[r] = tmp;
          l += 1;
          r -= 1;
        }
      }

      movesTried += 1;
      const ev = evaluateSequence(
        ds,
        cand,
        clocks,
        origin,
        dayStart,
        minorFactor,
        weights,
        allowOvertime,
        holds,
        false,
        backwardBufferDays,
        baselineCompletionMap,
      );
      const delta = ev.kpis.objective - curEval.kpis.objective;
      if (delta < -1e-4 || rng() < Math.exp(-delta / Math.max(1e-6, temp))) {
        curOrder = cand;
        curEval = ev;
        if (ev.kpis.objective < bestEval.kpis.objective - 1e-4) {
          bestOrder = cand;
          bestEval = ev;
          movesAccepted += 1;
          trace.push(bestEval.kpis.objective);
        }
      }
      temp *= cool;
    }
  }

  // Phase C: Deterministic local-search steepest-descent polish from best SA state
  const polish = runLocalSearch(
    ds,
    bestOrder,
    clocks,
    origin,
    dayStart,
    minorFactor,
    weights,
    allowOvertime,
    holds,
    false,
    backwardBufferDays,
    false,
    baselineCompletionMap,
  );
  movesTried += polish.movesTried;
  if (polish.bestEval.kpis.objective < bestEval.kpis.objective - 1e-4) {
    bestOrder = polish.bestOrder;
    bestEval = polish.bestEval;
    movesAccepted += polish.movesAccepted;
    trace.push(...polish.trace.slice(1));
  }

  return {
    bestOrder,
    bestEval,
    movesTried,
    movesAccepted,
    passes: 2 + polish.passes,
    trace,
    bestSeedRule,
  };
}

export function runSchedule(
  ds: Dataset,
  opts?: {
    sequence?: Record<string, string[]> | null;
    hold?: Record<string, number> | null;
    forceRule?: StartRule | null;
    forceImprove?: boolean | null;
    forceOptimize?: boolean | null;
  },
): ScheduleResult {
  if (!opts?.sequence && !opts?.hold && !opts?.forceRule && opts?.forceImprove == null && opts?.forceOptimize == null) {
    return memoizeEngine("schedule", ds, "", () => runScheduleUncached(ds));
  }
  return runScheduleUncached(ds, opts);
}

function runScheduleUncached(
  ds: Dataset,
  opts?: {
    sequence?: Record<string, string[]> | null;
    hold?: Record<string, number> | null;
    forceRule?: StartRule | null;
    forceImprove?: boolean | null;
    forceOptimize?: boolean | null;
  },
): ScheduleResult {
  const t0 = Date.now();
  const origin = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const cfg = ds.scheduling;
  const horizonDays = cfg?.horizon_days ?? 42;
  const dayStart = cfg?.day_start_hour ?? 6;
  const minorFactor = cfg?.minor_setup_factor ?? 0.2;
  const startRule: StartRule = opts?.forceRule ?? (cfg?.start_rule ?? "edd");
  const backwardBufferDays = cfg?.backward_buffer_days ?? 1;
  const frozenDays = cfg?.frozen_days ?? 0;
  const waitForParts = cfg?.wait_for_parts ?? true;
  const doImprove = opts?.forceImprove !== undefined && opts?.forceImprove !== null ? opts.forceImprove : (cfg?.improve ?? true);
  const useOptimizer = opts?.forceOptimize !== undefined && opts?.forceOptimize !== null ? opts.forceOptimize : (cfg?.optimizer ?? false);
  const allowOvertime = cfg?.overtime ?? false;
  const profile = cfg?.profile ?? "balanced";
  const weights = {
    tardiness: cfg?.tardiness_weight ?? 4,
    setup: cfg?.setup_weight ?? 1,
    earliness: cfg?.earliness_weight ?? 0,
    makespan: cfg?.makespan_weight ?? 0,
  };
  const holds = opts?.hold ?? {};

  // Flatten optional manual sequence (resource -> [opKey...]) into order rank + pinned machine map
  let manualSeqOrder: Map<string, number> | null = null;
  let manualOpMachine: Map<string, string> | null = null;
  if (opts?.sequence && Object.keys(opts.sequence).length > 0) {
    manualSeqOrder = new Map();
    manualOpMachine = new Map();
    let rank = 0;
    for (const [resId, opKeys] of Object.entries(opts.sequence)) {
      for (const k of opKeys) {
        manualOpMachine.set(k, resId);
        const orderId = k.split(":")[0];
        if (!manualSeqOrder.has(orderId)) {
          manualSeqOrder.set(orderId, rank++);
        }
      }
    }
  }

  const clocks = new Map<string, MachineClock>();
  for (const r of ds.resources ?? []) {
    clocks.set(r.id, buildResourceClock(ds, r, origin, horizonDays, dayStart));
  }

  const { specs, beyondHorizon, withoutRouting } = buildOrderSpecs(
    ds,
    origin,
    dayStart,
    horizonDays,
    frozenDays,
    waitForParts,
  );

  // Baseline evaluation using requested start rule (or manual sequence)
  const baseOrder = orderByRule(specs, startRule, backwardBufferDays, manualSeqOrder);
  const baseEvalNoOt = evaluateSequence(
    ds,
    baseOrder,
    clocks,
    origin,
    dayStart,
    minorFactor,
    weights,
    false,
    holds,
    startRule === "backward",
    backwardBufferDays,
    undefined,
    manualOpMachine,
  );
  const baselineCompMap = new Map(baseEvalNoOt.orders.map((o) => [o.id, o.completion]));

  let finalEval = baseEvalNoOt;
  let movesTried = 0;
  let movesAccepted = 0;
  let passes = 1;
  let trace = [baseEvalNoOt.kpis.objective];
  let mode: ScheduleResult["search"]["mode"] = manualSeqOrder ? "manual" : "rule";
  let optSeedRule: StartRule = startRule;

  if (!manualSeqOrder && useOptimizer) {
    const opt = runMetaheuristicOptimize(
      ds,
      specs,
      clocks,
      origin,
      dayStart,
      minorFactor,
      weights,
      false,
      holds,
      backwardBufferDays,
      baselineCompMap,
    );
    finalEval = opt.bestEval;
    movesTried = opt.movesTried;
    movesAccepted = opt.movesAccepted;
    passes = opt.passes;
    trace = opt.trace;
    optSeedRule = opt.bestSeedRule;
    mode = "optimized";
  } else if (!manualSeqOrder && doImprove) {
    const ls = runLocalSearch(
      ds,
      baseOrder,
      clocks,
      origin,
      dayStart,
      minorFactor,
      weights,
      false,
      holds,
      startRule === "backward",
      backwardBufferDays,
      false,
      baselineCompMap,
    );
    finalEval = ls.bestEval;
    movesTried = ls.movesTried;
    movesAccepted = ls.movesAccepted;
    passes = ls.passes;
    trace = ls.trace;
    mode = "improved";
  }

  const objWithoutOt = finalEval.kpis.objective;
  let otUsed = false;
  let otHours: Record<string, number> = {};
  let otCost = 0;
  if (allowOvertime) {
    const otEval = evaluateSequence(
      ds,
      orderByRule(specs, startRule, backwardBufferDays, manualSeqOrder),
      clocks,
      origin,
      dayStart,
      minorFactor,
      weights,
      true,
      holds,
      startRule === "backward",
      backwardBufferDays,
      baselineCompMap,
      manualOpMachine,
    );
    const otBest =
      !manualSeqOrder && (doImprove || useOptimizer)
        ? runLocalSearch(
            ds,
            baseOrder,
            clocks,
            origin,
            dayStart,
            minorFactor,
            weights,
            true,
            holds,
            startRule === "backward",
            backwardBufferDays,
            useOptimizer,
            baselineCompMap,
          ).bestEval
        : otEval;
    if (otBest.kpis.objective < finalEval.kpis.objective - 1e-4) {
      finalEval = otBest;
      otHours = otBest.otHoursByRes;
      otCost = otBest.otCost;
      otUsed = Object.keys(otHours).length > 0;
    }
  }

  const seconds = Math.max(0.001, Math.round(((Date.now() - t0) / 1000) * 1000) / 1000);
  const violations: ScheduleResult["violations"] = [];
  for (const o of finalEval.orders) {
    if (o.missing_parts.length > 0) {
      violations.push(`${o.id} (${o.product}) missing components: ${o.missing_parts.join(", ")}`);
    }
  }

  return {
    ok: true,
    origin,
    span_hours: horizonDays * 24,
    day_start_hour: dayStart,
    ops: finalEval.ops,
    orders: finalEval.orders,
    resources: finalEval.resources,
    labour: finalEval.labour,
    baseline: baseEvalNoOt.kpis,
    kpis: finalEval.kpis,
    search: {
      mode,
      start_rule: startRule,
      moves_tried: movesTried,
      moves_accepted: movesAccepted,
      passes,
      seconds,
      stopped: "converged",
      trace,
      optimizer: useOptimizer
        ? {
            status: "best_found",
            seconds,
            model_objective: finalEval.kpis.objective,
            model_bound: null, // a search proves no bound
            steps: finalEval.ops.length,
            machines_changed: 0,
            kept: true,
            note: `Multi-start Simulated Annealing + critical-tardy relocation + polish (best seed: ${optSeedRule.toUpperCase()}, ${movesTried} evaluations, ${movesAccepted} improvements)`,
          }
        : null,
    },
    profile,
    holds,
    violations,
    beyond_horizon: beyondHorizon,
    without_routing: withoutRouting,
    overtime: {
      allowed: allowOvertime,
      used: otUsed,
      hours: otHours,
      cost: otCost,
      objective_without: objWithoutOt,
      note: allowOvertime
        ? otUsed
          ? `Used overtime (${Object.values(otHours).reduce((a, b) => a + b, 0).toFixed(1)}h) to cut objective from ${objWithoutOt.toFixed(1)} to ${finalEval.kpis.objective.toFixed(1)}.`
          : "Overtime allowed but regular shifts already achieved best objective."
        : "Kept within regular shifts",
    },
    issues: [],
  };
}

export function compareSchedules(ds: Dataset): ScheduleComparison {
  const cfg = ds.scheduling;
  const weights = {
    tardiness: cfg?.tardiness_weight ?? 4,
    setup: cfg?.setup_weight ?? 1,
    earliness: cfg?.earliness_weight ?? 0,
    makespan: cfg?.makespan_weight ?? 0,
  };

  const ruleSpecs: { id: StartRule; name: string }[] = [
    { id: "edd", name: "Earliest due date (EDD)" },
    { id: "spt", name: "Shortest job first (SPT)" },
    { id: "slack", name: "Least slack" },
    { id: "cr", name: "Critical ratio (CR)" },
    { id: "campaign", name: "Campaign by setup group" },
    { id: "backward", name: "Backward (just in time)" },
  ];

  const rows: ScheduleComparison["rows"] = [];
  for (const r of ruleSpecs) {
    const res = runSchedule(ds, { forceRule: r.id, forceImprove: false });
    rows.push({
      method: r.id,
      name: r.name,
      kpis: res.kpis,
      seconds: res.search.seconds,
      best: false,
    });
  }

  const improved = runSchedule(ds, { forceRule: cfg?.start_rule ?? "edd", forceImprove: true });
  rows.push({
    method: "improved",
    name: `Local search (${cfg?.profile ?? "balanced"})`,
    kpis: improved.kpis,
    seconds: improved.search.seconds,
    best: false,
  });

  // Mark lowest-objective row as best
  let bestIdx = 0;
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].kpis.objective < rows[bestIdx].kpis.objective - 1e-6) {
      bestIdx = i;
    }
  }
  if (rows[bestIdx]) rows[bestIdx].best = true;

  return {
    ok: true,
    weights,
    rows,
    issues: [],
  };
}

export function applySchedule(
  ds: Dataset,
  opts?: {
    sequence?: Record<string, string[]> | null;
    hold?: Record<string, number> | null;
    ids?: string[] | null;
  },
): S["ScheduleApplyResponse"] {
  const sched = runSchedule(ds, { sequence: opts?.sequence, hold: opts?.hold });
  if (!sched.ok) {
    return {
      dataset: null,
      patch: null,
      report: { ok: false, applied: [], skipped: { schedule: "Schedule failed to run." } },
    };
  }

  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  if (!next.receipts) next.receipts = [];
  const idFilter = opts?.ids && opts.ids.length > 0 ? new Set(opts.ids) : null;
  const origin = next.settings?.planning_start ?? sched.origin;

  const opsByOrder = new Map<string, ScheduleResult["ops"]>();
  for (const op of sched.ops) {
    if (!opsByOrder.has(op.order)) opsByOrder.set(op.order, []);
    opsByOrder.get(op.order)!.push(op);
  }

  const applied: S["AppliedOrder"][] = [];
  const skipped: Record<string, string> = {};
  const { plan, requirements } = computePlanBundle(ds), planned = new Map(plan.orders.map((o) => [o.id, o]));
  const data = canonicalPlanInput(ds);

  for (const ord of sched.orders) {
    if (idFilter && !idFilter.has(ord.id)) continue;
    const orderOps = opsByOrder.get(ord.id) ?? [];
    const firstStartHr = orderOps.length > 0 ? Math.min(...orderOps.map((o) => o.setup_start)) : ord.release;
    const newStartDate = addDays(origin, Math.floor(firstStartHr / 24));
    const newDueDate = ord.finish_date ?? ord.mrp_due_date;

    const existing = next.receipts.find((r) => r.id === ord.id || r.planned_as === ord.id), proposal = planned.get(ord.id);
    const source = data.productionSourceById.get(existing?.source ?? proposal?.source_id ?? "");
    if (!existing && !proposal) { skipped[ord.id] = "not in the current plan: plan again"; continue; }
    if (proposal && !proposal.convertible) { skipped[ord.id] = "it covers a forecast of a product assembled to order: the customer's order makes it firm"; continue; }
    // each part is drawn on the day the step that uses it starts
    const step = new Map((source ? needs(data, source) : []).map((n) => [n.product, n.operation]));
    const drawnOn = (product: string) => {
      const at = orderOps.filter((o) => o.seq === step.get(product)).map((o) => o.setup_start);
      return addDays(origin, Math.floor((at.length ? Math.min(...at) : firstStartHr) / 24));
    };
    const step_resources = Object.fromEntries(orderOps.filter((o) => source?.operations.some((s) => s.seq === o.seq && s.resource !== o.resource)).map((o) => [o.seq, o.resource]));
    if (existing) {
      const wasDue = existing.due_date;
      for (const v of existing.reservations ?? []) v.date = drawnOn(v.product);
      existing.step_resources = step_resources;
      existing.due_date = newDueDate;
      existing.start_date = newStartDate;
      existing.scheduled = true;
      applied.push({
        order: ord.id,
        receipt: existing.id,
        product: ord.product,
        location: ord.location,
        qty: ord.qty,
        start_date: newStartDate,
        due_date: newDueDate,
        was_start: ord.mrp_start_date,
        was_due: wasDue,
        new: false,
      });
    } else {
      // Firm the planned make order with exact scheduled dates
      const recId = freeNumber(next, "WO");
      next.receipts.push({
        id: recId,
        kind: "production",
        location: ord.location,
        product: ord.product,
        qty: ord.qty,
        ordered_qty: ord.qty,
        start_date: newStartDate,
        due_date: newDueDate,
        source: proposal!.source_id,
        reservations: reservationsOf(requirements, ord.id, (r) => drawnOn(r.product), origin),
        step_resources,
        sales_order: proposal!.sales_order ?? null,
        planned_as: ord.id,
        scheduled: true,
        erp_ref: "",
        erp_sent: "",
        erp_generation: "",
      });

      applied.push({
        order: ord.id,
        receipt: recId,
        product: ord.product,
        location: ord.location,
        qty: ord.qty,
        start_date: newStartDate,
        due_date: newDueDate,
        was_start: ord.mrp_start_date,
        was_due: ord.mrp_due_date,
        new: true,
      });
    }
  }

  return {
    dataset: next,
    patch: null,
    report: {
      ok: true,
      applied,
      skipped,
    },
  };
}
