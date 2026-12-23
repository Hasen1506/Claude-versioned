// One sequence worked out: when each operation runs, and what that costs.
import { addDays, diffDays, isWorkday, resourceHoursPerDay } from "../core.ts";
import type { Dataset, ScheduleResult } from "../../types.ts";
import type { SchedOrderSpec } from "./orders.ts";
import { type MachineClock, advanceOnClock } from "./clock.ts";

export interface EvalOutput {
  ops: ScheduleResult["ops"];
  orders: ScheduleResult["orders"];
  resources: ScheduleResult["resources"];
  labour: ScheduleResult["labour"];
  kpis: ScheduleResult["kpis"];
  otHoursByRes: Record<string, number>;
  otCost: number;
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

export function evaluateSequence(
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
