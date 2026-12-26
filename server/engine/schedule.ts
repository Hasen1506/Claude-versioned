import { addDays, computePlanBundle } from "./core.ts";
import { memoizeEngine } from "./cache.ts";
import { freeNumber, reservationsOf } from "./firm.ts";
import { suggested } from "./suggestions.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { toDay } from "./plan/time.ts";
import { needs } from "./plan/structure.ts";
import type { Dataset, S, ScheduleComparison, ScheduleResult } from "../types.ts";
import { type StartRule, orderByReadiness, orderByRule, runMetaheuristicOptimize, runLocalSearch } from "./schedule/improve.ts";
import { type MachineClock, buildResourceClock, dayTurn } from "./schedule/clock.ts";
import { buildOrderSpecs, type SchedOrderSpec } from "./schedule/orders.ts";
import { evaluateSequence } from "./schedule/evaluate.ts";

export function runSchedule(
  ds: Dataset,
  opts?: {
    sequence?: Record<string, string[]> | null;
    hold?: Record<string, number> | null;
    asRun?: ScheduleResult["as_run"] | null;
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
    asRun?: ScheduleResult["as_run"] | null;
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
  const asRun = opts?.asRun ?? null, orderOf = (key: string) => key.slice(0, key.lastIndexOf(":"));
  const lists = Object.entries(opts?.sequence ?? {}), inTurn = (ids: string[]) => new Map([...new Set(ids)].map((id, i) => [id, i]));
  if (lists.length > 0) {
    manualOpMachine = new Map(lists.flatMap(([resId, keys]) => keys.map((k): [string, string] => [k, resId])));
    manualSeqOrder = inTurn(lists.flatMap(([, keys]) => keys.map(orderOf)));
  }

  const clocks = new Map<string, MachineClock>(), data = canonicalPlanInput(ds);
  for (const r of ds.resources ?? []) {
    clocks.set(r.id, buildResourceClock(data, r, toDay(origin), horizonDays, dayStart));
  }

  const { specs: asPlanned, beyondHorizon, withoutRouting } = buildOrderSpecs(
    ds,
    origin,
    dayStart,
    horizonDays,
    frozenDays,
    waitForParts,
    clocks,
  );

  const sooner = (x: SchedOrderSpec): SchedOrderSpec => ({ ...x, releaseHr: x.couldHr, early: true });
  const specs = manualSeqOrder && asRun ? asPlanned.map((x) => (asRun.early.includes(x.id) ? sooner(x) : x)) : asPlanned;

  // Baseline evaluation using requested start rule (or manual sequence)
  const first = () => evaluateSequence(
    ds,
    baseOrder,
    clocks,
    origin,
    dayStart,
    minorFactor,
    weights,
    !!manualSeqOrder && !!asRun?.overtime,
    holds,
    manualSeqOrder && asRun ? asRun.backward : startRule === "backward",
    backwardBufferDays,
    undefined,
    manualOpMachine,
  );
  // The schedule on the page is sent back as it was made: what started before its release may do so again, and the runs are
  // placed in the same turn. Without this the same order of runs comes out with other dates.
  if (manualSeqOrder && asRun) manualSeqOrder = inTurn([...asRun.order, ...manualSeqOrder.keys()]);
  let baseOrder = orderByRule(specs, startRule, backwardBufferDays, manualSeqOrder), baseEvalNoOt = first();
  const wanted = opts?.sequence ?? {};
  if (manualSeqOrder && asRun && baseEvalNoOt.resources.some((r) => wanted[r.id] && r.sequence.join() !== wanted[r.id].join())) {
    // somebody moved a step: next is always a run that is first on every machine it needs. A run goes over all its machines in
    // one turn, so where the others still list it as it was, the machine it was moved on decides, and what is made from a run moved back waits for it; else in the turn it had
    const makers = new Map(specs.map((x) => [x.id, x.steps.flatMap((st) => st.parts.flatMap((q) => q.made.map((m) => m.id)))]));
    const moved = baseEvalNoOt.resources.flatMap((r) => (wanted[r.id] && r.sequence.join() !== wanted[r.id].join() ? [lists.findIndex(([id]) => id === r.id)] : []));
    const left = new Set([...baseEvalNoOt.orders.map((o) => o.id), ...manualSeqOrder.keys()]), turn: string[] = [];
    while (left.size) {
      const waiting = lists.map(([, keys]) => keys.map(orderOf).filter((id) => left.has(id))), heads = new Set(waiting.map((ids) => ids[0]));
      const next = [...left].find((id) => waiting.every((ids) => ids[0] === id || !ids.includes(id)) && !makers.get(id)?.some((m) => left.has(m))) 
        ?? [...left].find((id) => moved.every((i) => waiting[i][0] === id || !waiting[i].includes(id)) && !makers.get(id)?.some((m) => left.has(m))) ?? [...left].find((id) => heads.has(id))!;
      turn.push(next);
      left.delete(next);
    }
    manualSeqOrder = inTurn(turn);
    baseOrder = orderByRule(specs, startRule, backwardBufferDays, manualSeqOrder);
    baseEvalNoOt = first();
  }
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

  // Work orders already dated by a schedule keep their dates unless something better was found: scheduling again never makes
  // more of them late than what was sent. What the plan has added since runs after them, or in between where that is no worse.
  // The order the plan itself starts them in is always tried.
  const dated = new Map((ds.receipts ?? []).filter((r) => r.kind === "production" && r.scheduled).map((r) => [r.id, r.due_date ?? ""]));
  if (!manualSeqOrder && !opts?.forceRule && (dated.size || doImprove || useOptimizer)) {
    const added = (x: SchedOrderSpec) => Number(!dated.has(x.id));
    // two sent for the same day run as they were sent: the one that was to finish first, then by number
    const finish = (x: SchedOrderSpec) => dated.get(x.id) ?? "";
    const sentAs = (x: SchedOrderSpec, y: SchedOrderSpec) => (added(x) ? 0 : finish(x).localeCompare(finish(y)) || x.id.localeCompare(y.id));
    const between = (x: SchedOrderSpec, y: SchedOrderSpec) => x.releaseHr - y.releaseHr || added(x) - added(y) || sentAs(x, y) || x.dueHr - y.dueHr;
    const evaluate = (order: SchedOrderSpec[]) => evaluateSequence(ds, order, clocks, origin, dayStart, minorFactor, weights, false, holds, false, backwardBufferDays, baselineCompMap, manualOpMachine);
    const candidates = [finalEval, evaluate([...baseOrder].sort(between))];
    // An order dated just in time can find its machine in the middle of a long run. What is late like that, what is made for
    // it and, in a second try, what runs before it may start as soon as its parts are there.
    const known = new Map(specs.map((x) => [x.id, x])), late = new Set(finalEval.orders.filter((o) => o.tardy).map((o) => o.id));
    const pull = () => {
      for (const id of late) for (const st of known.get(id)?.steps ?? []) for (const p of st.parts) for (const m of p.made) late.add(m.id);
      const pulled = specs.map((x) => (late.has(x.id) ? sooner(x) : x));
      candidates.push(evaluate(orderByRule(pulled, "edd", backwardBufferDays, null)), evaluate(orderByReadiness(pulled)));
    };
    if (late.size) {
      pull();
      const last = new Map<string, number>();
      for (const op of finalEval.ops) if (late.has(op.order)) last.set(op.resource, Math.max(last.get(op.resource) ?? 0, op.setup_start));
      for (const op of finalEval.ops) if (op.setup_start < (last.get(op.resource) ?? 0)) late.add(op.order);
      pull();
    }
    const least = (list: (typeof finalEval)[]) => list.reduce((best, e) => (e.kpis.objective < best.kpis.objective - 1e-6 ? e : best));
    if (dated.size) {
      const sentLate = (e: typeof finalEval) => e.orders.filter((o) => o.tardy && dated.has(o.id)).length;
      const asSent = evaluate([...baseOrder].sort((x, y) => added(x) - added(y) || between(x, y)));
      finalEval = least([asSent, ...candidates.filter((e) => sentLate(e) <= sentLate(asSent) && e.kpis.late_qty <= asSent.kpis.late_qty + 1e-6)]);
    } else finalEval = least(candidates);
    // what is late even so may start as soon as its parts are there, in the turn it has: its machine can be free just before it
    const { order, early } = finalEval.as_run, tardy = new Set(finalEval.orders.filter((o) => o.tardy).map((o) => o.id));
    if (tardy.size) finalEval = least([finalEval, evaluate(order.map((id) => (early.includes(id) || tardy.has(id) ? sooner(known.get(id)!) : known.get(id)!)))]);
  }

  const objWithoutOt = finalEval.kpis.objective;
  let otUsed = false;
  let otHours: Record<string, number> = {};
  let otCost = 0;
  if (manualSeqOrder && asRun) {
    otHours = finalEval.otHoursByRes;
    otCost = finalEval.otCost;
    otUsed = Object.keys(otHours).length > 0;
  } else if (allowOvertime) {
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
    as_run: finalEval.as_run,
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
    asRun?: ScheduleResult["as_run"] | null;
    ids?: string[] | null;
  },
): S["ScheduleApplyResponse"] {
  const sched = runSchedule(ds, { sequence: opts?.sequence, hold: opts?.hold, asRun: opts?.asRun });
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
  const { plan, requirements } = computePlanBundle(ds), planned = new Map(plan.orders.map((o) => [o.id, o])), from = suggested(plan.orders);
  const data = canonicalPlanInput(ds), dayStart = ds.scheduling?.day_start_hour ?? 6;
  const turn = dayTurn((ds.resources ?? []).map((r) => buildResourceClock(data, r, toDay(origin), 14, dayStart)), dayStart), dayOf = (hr: number) => Math.max(0, Math.floor((hr - turn) / 24));

  for (const ord of sched.orders) {
    if (idFilter && !idFilter.has(ord.id)) continue;
    const orderOps = opsByOrder.get(ord.id) ?? [];
    const firstStartHr = orderOps.length > 0 ? Math.min(...orderOps.map((o) => o.setup_start)) : ord.release;
    const newStartDate = addDays(origin, dayOf(firstStartHr));
    const newDueDate = ord.finish_date ?? ord.mrp_due_date;

    const existing = next.receipts.find((r) => r.id === ord.id), proposal = planned.get(ord.id);
    const source = data.productionSourceById.get(existing?.source ?? proposal?.source_id ?? "");
    if (!existing && !proposal) { skipped[ord.id] = "not in the current plan: plan again"; continue; }
    if (proposal && !proposal.convertible) { skipped[ord.id] = "it covers a forecast of a product assembled to order: the customer's order makes it firm"; continue; }
    // each part is drawn on the day the step that uses it starts
    const step = new Map((source ? needs(data, source) : []).map((n) => [n.product, n.operation]));
    const drawnOn = (product: string) => {
      const at = orderOps.filter((o) => o.seq === step.get(product)).map((o) => o.setup_start);
      return addDays(origin, dayOf(at.length ? Math.min(...at) : firstStartHr));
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
        ...from(proposal!),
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
