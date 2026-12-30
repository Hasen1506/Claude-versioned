import { addDays, computePlanBundle, diffDays } from "./core.ts";
import { memoizeEngine } from "./cache.ts";
import { freeNumber, reservationsOf, splitOff } from "./firm.ts";
import { suggested } from "./suggestions.ts";
import { canonicalPlanInput } from "./plan/input.ts";
import { toDay } from "./plan/time.ts";
import { needs } from "./plan/structure.ts";
import type { Dataset, S, ScheduleComparison, ScheduleResult } from "../types.ts";
import { type StartRule, orderByRule, runMetaheuristicOptimize } from "./schedule/improve.ts";
import { Shifts } from "./plan/crews.ts";
import { buildResourceClock, dayTurn } from "./schedule/clock.ts";
import { buildOrderSpecs, type SchedOrderSpec } from "./schedule/orders.ts";
import { evaluateSequence } from "./schedule/evaluate.ts";

interface ScheduleOptions {
  sequence?: Record<string, string[]> | null;
  hold?: Record<string, number> | null;
  asRun?: ScheduleResult["as_run"] | null;
  forceRule?: StartRule | null;
  forceOptimize?: boolean | null;
}

export function runSchedule(ds: Dataset, opts?: ScheduleOptions): ScheduleResult {
  if (!opts?.sequence && !opts?.hold && !opts?.forceRule && !opts?.forceOptimize) return memoizeEngine("schedule", ds, "", () => runScheduleUncached(ds));
  return runScheduleUncached(ds, opts);
}

/** The machines' schedule. As the plan made it, unless somebody asks for more: `sequence`, runs moved by hand; `forceRule`, every run in
 *  the turn a rule gives; `forceOptimize`, a search over many orders of the runs, kept only when it beats the plan's. */
function runScheduleUncached(ds: Dataset, opts?: ScheduleOptions): ScheduleResult {
  const t0 = Date.now();
  const origin = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const cfg = ds.scheduling, dayStart = cfg?.day_start_hour ?? 6, minorFactor = cfg?.minor_setup_factor ?? 0.2, backwardBufferDays = cfg?.backward_buffer_days ?? 1;
  const allowOvertime = !!(cfg?.overtime || ds.settings?.capacity_overtime), profile = cfg?.profile ?? "balanced", startRule: StartRule = opts?.forceRule ?? "edd";
  const weights = { tardiness: cfg?.tardiness_weight ?? 4, setup: cfg?.setup_weight ?? 1, earliness: cfg?.earliness_weight ?? 0, makespan: cfg?.makespan_weight ?? 0 };
  const holds = opts?.hold ?? {}, wanted = opts?.sequence ?? {}, asRun = opts?.asRun ?? null, lists = Object.entries(wanted);
  const orderOf = (key: string) => key.slice(0, key.lastIndexOf(":")), inTurn = (ids: string[]) => new Map([...new Set(ids)].map((id, i) => [id, i]));

  const data = canonicalPlanInput(ds), { placed } = computePlanBundle(ds);
  // the whole plan, to the last run
  const lastHr = Math.max(0, ...[...placed.values()].flatMap((p) => p.steps.map((s) => s.end)));
  const horizonDays = Math.max(ds.settings?.horizon_days ?? 182, Math.ceil(lastHr / 24));
  const clocks = new Map((ds.resources ?? []).map((r) => [r.id, buildResourceClock(data, r, toDay(origin), horizonDays, dayStart)]));
  const shifts = new Shifts(data, toDay(origin), dayTurn(clocks.values(), dayStart));
  const { specs, withoutRouting } = buildOrderSpecs(ds, origin, dayStart, cfg?.frozen_days ?? 0, clocks);
  const startOf = (x: SchedOrderSpec) => x.placed?.steps[0]?.start ?? Infinity;
  const inPlace = [...specs].sort((a, b) => startOf(a) - startOf(b) || a.id.localeCompare(b.id));
  const sooner = (x: SchedOrderSpec): SchedOrderSpec => ({ ...x, releaseHr: x.couldHr, early: true });
  const evaluate = (order: SchedOrderSpec[], o: { backward?: boolean; overtime?: boolean; machines?: Map<string, string> | null; compare?: Map<string, number>; plan?: boolean; strict?: boolean } = {}) =>
    evaluateSequence(ds, order, clocks, shifts, origin, dayStart, minorFactor, weights, o.overtime ?? allowOvertime, holds, o.backward ?? false, backwardBufferDays, o.compare, o.machines, o.plan ?? false, o.strict);

  const plan = evaluate(inPlace, { plan: true }), before = new Map(plan.orders.map((o) => [o.id, o.completion]));
  const held = Object.values(holds).some((hr) => hr > 0), same = plan.resources.every((r) => !wanted[r.id] || r.sequence.join() === wanted[r.id].join());
  let result = plan, mode: ScheduleResult["search"]["mode"] = "plan", tried = 0, accepted = 0, passes = 1, trace = [plan.kpis.objective];
  if (held || (lists.length && !(same && (!asRun || asRun.plan)))) {
    // A schedule on the page comes back as it was made: the runs in the same turn, and what started before its release may do so again.
    // Without this the same order of runs comes out with other dates.
    mode = "manual";
    const machines = lists.length ? new Map(lists.flatMap(([id, keys]) => keys.map((k): [string, string] => [k, id]))) : null, early = new Set(asRun?.early ?? []);
    const fromPlan = !asRun || !!(asRun.plan || asRun.moved); // started from the plan's own: a run may still start where the plan had it, also after a second move
    const runs = specs.map((x) => (early.has(x.id) ? sooner(x) : !fromPlan ? x : { ...x, releaseHr: Math.min(x.releaseHr, startOf(x)) })), known = new Map(runs.map((x) => [x.id, x]));
    const inOrder = (turn: Map<string, number>, strict = false) => evaluate([...runs].sort((a, b) => (turn.get(a.id) ?? 1e9) - (turn.get(b.id) ?? 1e9) || a.dueHr - b.dueHr), { backward: asRun?.backward, overtime: asRun ? asRun.overtime : allowOvertime, machines, compare: before, strict });
    const asked = (r: typeof result) => r.resources.every((x) => !wanted[x.id] || x.sequence.join() === wanted[x.id].join());
    const turn = inTurn([...(asRun?.order ?? inPlace.map((x) => x.id)), ...lists.flatMap(([, keys]) => keys.map(orderOf))].filter((id) => known.has(id)));
    result = inOrder(turn);
    if (!asked(result)) {
      // somebody moved a step: next is always a run that is first on every machine it needs. A run goes over all its machines in one turn, so where the
      // others still list it as it was, the machine it was moved on decides, and what is made from a run moved back waits for it; else in the turn it had
      const makers = new Map(runs.map((x) => [x.id, [...x.parts, ...x.steps.flatMap((st) => st.parts)].flatMap((q) => q.made.map((m) => m.id))])), shown = asRun && !asRun.plan ? result : plan, off = new Set(shown.resources.filter((r) => wanted[r.id] && r.sequence.join() !== wanted[r.id].join()).map((r) => r.id));
      const left = new Set(turn.keys()), next: string[] = [], moved = lists.flatMap(([id], i) => (off.has(id) ? [i] : []));
      while (left.size) {
        const waiting = lists.map(([, keys]) => keys.map(orderOf).filter((id) => left.has(id))), heads = new Set(waiting.map((ids) => ids[0]));
        const free = (x: string) => !makers.get(x)?.some((m) => left.has(m)), first = (ids: string[], x: string) => ids[0] === x || !ids.includes(x);
        const id = [...left].find((x) => waiting.every((ids) => first(ids, x)) && free(x)) ?? [...left].find((x) => moved.every((i) => first(waiting[i], x)) && free(x)) ?? [...left].find((x) => heads.has(x)) ?? [...left][0];
        next.push(id);
        left.delete(id);
      }
      result = inOrder(inTurn(next));
      // a run that another could use the goods of sooner went ahead of what was put before it: not if the order can be had without that
      const strict = asked(result) ? result : inOrder(inTurn(next), true);
      if (asked(strict)) result = strict;
    }
    if (fromPlan) result = { ...result, as_run: { ...result.as_run, moved: true } };
  } else if (opts?.forceRule) {
    mode = "rule";
    result = evaluate(orderByRule(specs, startRule, backwardBufferDays, null), { backward: startRule === "backward", compare: before });
  } else if (opts?.forceOptimize) {
    // the plan's own schedule stays unless customers gain: fewer units late, or as many that wait less. Less changing over alone is no reason to move everybody's dates
    const search = runMetaheuristicOptimize(ds, specs, clocks, shifts, origin, dayStart, minorFactor, weights, allowOvertime, holds, backwardBufferDays, before);
    mode = "optimized";
    ({ movesTried: tried, movesAccepted: accepted, passes } = search);
    const { kpis, waited } = search.bestEval, gain = plan.kpis.late_qty - kpis.late_qty;
    if (kpis.objective < plan.kpis.objective - 1e-4 && (gain > 1e-3 || (gain > -1e-3 && waited < plan.waited - 1e-3))) (result = search.bestEval, trace = [plan.kpis.objective, ...search.trace]);
    else accepted = 0;
  }

  // what the plan says customers get too late of what these runs make: the number on Home
  const lateFor = new Map(specs.flatMap((x) => x.pool.map((w): [string, number] => [w.of, w.late]))), late_qty = Math.round([...lateFor.values()].reduce((t, q) => t + q, 0) * 1e6) / 1e6;
  if (mode !== "plan") {
    let sent = whenSent(ds, result);
    // the plan may still fetch a run forward for a customer, or let it wait for a part: then its days are the ones shown and sent
    for (let i = 0, was = result; i < 3 && sent.orders.some((o, k) => o.completion !== was.orders[k].completion); i++) (was = sent, sent = whenSent(ds, sent));
    const board = (r: typeof result) => r.ops.map((o) => [o.key, o.resource, o.setup_start].join()).sort().join("|");
    // an order of the runs that would leave customers worse off once its dates are sent is not an improvement, nor is one the plan would turn back into its own
    if (mode === "optimized" && result !== plan && (sent.kpis.late_qty > late_qty + 1e-3 || board(sent) === board(plan))) (result = plan, accepted = 0, trace = [plan.kpis.objective]);
    else if (result !== plan) result = sent;
    if (mode === "optimized" && result !== plan) accepted = Math.max(1, accepted); // a better order it began from is one too
  }

  const seconds = Math.max(0.001, Math.round(((Date.now() - t0) / 1000) * 1000) / 1000), hours = result.otHoursByRes, used = Object.keys(hours).length > 0;
  const planRes = new Map(plan.ops.map((o) => [o.key, o.resource]));
  const machinesChanged = result.ops.filter((o) => planRes.has(o.key) && planRes.get(o.key) !== o.resource).length;
  const missingViolations = result.orders.filter((o) => o.missing_parts.length > 0).map((o) => `${o.id} (${o.product}) missing components: ${o.missing_parts.join(", ")}`);
  return {
    ok: true,
    origin,
    span_hours: Math.max(24, Math.ceil(Math.max(0, ...result.ops.map((o) => o.end)) / 24) * 24),
    day_start_hour: dayStart,
    ops: result.ops,
    orders: result.orders,
    resources: result.resources,
    labour: result.labour,
    as_run: result.as_run,
    baseline: { ...plan.kpis, late_qty },
    kpis: result === plan ? { ...plan.kpis, late_qty } : result.kpis,
    search: {
      mode,
      start_rule: startRule,
      moves_tried: tried,
      moves_accepted: accepted,
      passes,
      seconds,
      stopped: mode === "optimized" ? "converged" : "off",
      trace,
      optimizer: opts?.forceOptimize
        ? {
            status: accepted > 0 ? "improved" : "no_improvement",
            seconds,
            model_objective: result.kpis.objective,
            model_bound: null, // a search proves no bound
            steps: result.ops.length,
            machines_changed: machinesChanged,
            kept: accepted > 0,
            note: accepted ? `Better order found: ${tried} tried, ${accepted} improvement${accepted === 1 ? "" : "s"}` : `No better order found in ${tried} tries: the plan's own stays`,
          }
        : null,
    },
    profile,
    holds,
    violations: [...missingViolations, ...result.violations],
    beyond_horizon: 0,
    without_routing: withoutRouting,
    overtime: {
      allowed: allowOvertime,
      used,
      hours,
      cost: result.otCost,
      objective_without: result.kpis.objective,
      note: !allowOvertime ? "Kept within regular shifts" : used ? `Overtime where a run would be late without it: ${Object.values(hours).reduce((a, b) => a + b, 0).toFixed(1)} h` : "Overtime is allowed, and none was needed",
    },
    issues: [],
  };
}

/** Who is late by these dates: the plan is made once more with them, so the page says what Home says once they are sent. */
function whenSent<R extends Pick<ScheduleResult, "ops" | "orders" | "kpis" | "resources" | "labour">>(ds: Dataset, result: R): R {
  const { dataset, report } = send(ds, result, null, false); // (its hours come from the plan here: a run moved by hand may begin sooner than it was drawn)
  if (!dataset || !report.applied.length) return result;
  const after = runSchedule(dataset), then = new Map(after.orders.map((o) => [o.id, o])), as = new Map(report.applied.map((a) => [a.order, a.receipt]));
  const orders = result.orders.map((o) => {
    const x = then.get(as.get(o.id) ?? "");
    if (!x || o.finish_date === null) return o;
    return { ...o, due: x.due, tardy: x.tardy, late_qty: x.late_qty, lateness_hours: x.lateness_hours, completion: x.completion, finish_date: x.finish_date, available_date: x.available_date, days_late: Math.max(0, diffDays(o.mrp_due_date, x.finish_date ?? o.mrp_due_date)) };
  });
  const tardy = new Set(orders.filter((o) => o.tardy).map((o) => o.id)), { late_qty, objective, tardiness_hours } = after.kpis;
  const steps = new Map<string, typeof after.ops>();
  for (const o of after.ops) steps.set(o.order, [...(steps.get(o.order) ?? []), o]);
  const ops = orders.flatMap((o) => {
    const own = result.ops.filter((x) => x.order === o.id), then = steps.get(as.get(o.id) ?? "");
    return (then ? then.map((x) => ({ ...x, order: o.id, key: `${o.id}:${x.seq}` })) : own).map((x) => ({ ...x, late: tardy.has(o.id) }));
  });
  const all = after.orders.length === orders.length ? after : result; // the hours and changeovers of the same runs
  return { ...result, orders, ops, labour: all.labour, resources: all.resources.map((r) => ({ ...r, sequence: result.resources.find((x) => x.id === r.id)!.sequence })),
    kpis: { ...all.kpis, late_qty, objective, tardiness_hours, late_orders: tardy.size, max_lateness_hours: Math.max(0, ...orders.map((o) => o.lateness_hours)) } };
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

  const own = runSchedule(ds), rows: ScheduleComparison["rows"] = [{ method: "plan", name: "As planned", kpis: own.kpis, seconds: own.search.seconds, best: false }];
  for (const r of ruleSpecs) {
    const res = runSchedule(ds, { forceRule: r.id });
    rows.push({
      method: r.id,
      name: r.name,
      kpis: res.kpis,
      seconds: res.search.seconds,
      best: false,
    });
  }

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
  return send(ds, runSchedule(ds, { sequence: opts?.sequence, hold: opts?.hold, asRun: opts?.asRun }), opts?.ids);
}

/** The company with the dates of a schedule made firm. */
function send(ds: Dataset, sched: Pick<ScheduleResult, "ops" | "orders"> & { ok?: boolean; origin?: string | null }, ids?: string[] | null, withHours = true): S["ScheduleApplyResponse"] {
  if (sched.ok === false) {
    return {
      dataset: null,
      patch: null,
      report: { ok: false, applied: [], skipped: { schedule: "Schedule failed to run." } },
    };
  }

  const next = JSON.parse(JSON.stringify(ds)) as Dataset;
  if (!next.receipts) next.receipts = [];
  const idFilter = ids && ids.length > 0 ? new Set(ids) : null;
  const origin = next.settings?.planning_start ?? sched.origin ?? new Date().toISOString().slice(0, 10);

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

  // a firm order that is worked in more than one go is split: each run is sent with dates of its own, as an order of its own
  const runs = new Map<string, string>(), family = (id: string) => sched.orders.filter((o) => o.id === id || o.run_of === id);
  for (const root of new Set(sched.orders.flatMap((o) => (o.run_of && (!idFilter || family(o.run_of).some((x) => idFilter.has(x.id))) ? [o.run_of] : [])))) {
    const rec = next.receipts.find((r) => r.id === root), all = family(root);
    if (rec && all.every((o) => o.finish_date !== null)) for (const o of all) if (o.run_of) runs.set(o.id, splitOff(next, rec, o.qty));
    for (const o of all) idFilter?.add(o.id);
  }
  for (const ord of sched.orders) {
    if (idFilter && !idFilter.has(ord.id)) continue;
    const orderOps = opsByOrder.get(ord.id) ?? [];
    const firstStartHr = orderOps.length > 0 ? Math.min(...orderOps.map((o) => o.setup_start)) : ord.release;
    const newStartDate = addDays(origin, dayOf(firstStartHr)), start_hour = Math.round((firstStartHr - dayOf(firstStartHr) * 24) * 1e4) / 1e4;
    if (ord.finish_date === null) { skipped[ord.id] = "could not be scheduled: crew or tool unavailable"; continue; }
    const step_hours = Object.fromEntries((withHours ? orderOps : []).map((o) => [o.seq, [...[o.setup_start, o.end].map((hr) => Math.round((hr - dayOf(firstStartHr) * 24) * 1e8) / 1e8), o.unit]]));
    const newDueDate = ord.finish_date;

    if (ord.run_of && !runs.has(ord.id)) { skipped[ord.id] = `a part of ${ord.run_of} never comes: that run can't be given dates yet`; continue; }
    const existing = next.receipts.find((r) => r.id === (runs.get(ord.id) ?? ord.id)), proposal = planned.get(ord.id);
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
      existing.start_hour = start_hour;
      existing.step_hours = step_hours;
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
        new: runs.has(ord.id),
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
        start_hour,
        step_hours,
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
