// One sequence worked out: when each operation runs, and what that costs.
import { addDays, diffDays, resourceHoursPerDay } from "../core.ts";
import type { Dataset, S, ScheduleResult } from "../../types.ts";
import type { PartNeed, SchedOrderSpec, Want } from "./orders.ts";
import { byDay, Crews, doneBy, type Asks, type Days, type Shifts } from "../plan/crews.ts";
import { earliestToolSlot } from "../plan/hours.ts";
import { type MachineClock, advanceOnClock, dayTurn, shareDone } from "./clock.ts";

export interface EvalOutput {
  ops: ScheduleResult["ops"];
  orders: ScheduleResult["orders"];
  resources: ScheduleResult["resources"];
  labour: ScheduleResult["labour"];
  kpis: ScheduleResult["kpis"];
  waited: number; // units late to customers, each by the hours it is late
  otHoursByRes: Record<string, number>;
  otCost: number;
  violations: string[];
  as_run: ScheduleResult["as_run"];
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
  shifts: Shifts,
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
  asPlanned = false, // every run where the plan put it
  strict = false, // no run goes ahead of its turn on a machine to be used by another than the one it was made for
): EvalOutput {
  // Per (resourceId, unitIdx) cursor & last product/group
  const unitCursor = new Map<string, number[]>();
  const unitLastProd = new Map<string, (string | null)[]>();
  const unitLastGroup = new Map<string, (string | null)[]>();
  const resBusy = new Map<string, number>();
  const resSetup = new Map<string, number>();
  const resInPeriod = new Map<string, number>();   // of that, what is done in the days whose hours are counted
  const resChangeovers = new Map<string, number>();
  const resSeq = new Map<string, string[]>();
  const otHoursByRes: Record<string, number> = {};
  let totalOtCost = 0;

  // Secondary resource constraints: Tooling exclusivity intervals & Labour pools
  const toolIntervals = new Map<string, [number, number][]>();
  const crews = new Crews(shifts), until = allowOvertime ? Infinity : 0;
  const resById = new Map((ds.resources ?? []).map((r) => [r.id, r]));
  const laborResources = (ds.resources ?? []).filter((r) => r.kind === "labor");
  const laborLoadByResDay = new Map<string, Map<number, number>>();

  const turn = dayTurn(clocks.values(), dayStart);
  /** A crew's hours, on the days its run is worked. */
  const addLaborLoad = (id: string, days: Days, hours: number) => {
    const on = laborLoadByResDay.get(id) ?? laborLoadByResDay.set(id, new Map()).get(id)!, all = days.reduce((sum, [, h]) => sum + h, 0);
    if (hours > 1e-6 && all > 1e-9) for (const [d, h] of days) on.set(d, (on.get(d) ?? 0) + (hours * h) / all);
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
  const violations: string[] = [];
  let lateOrders = 0;
  let waitingForParts = 0;
  let totalTardiness = 0;
  let weighedTardiness = 0, waited = 0;
  let totalEarliness = 0;
  let totalSetup = 0;
  let totalChangeovers = 0;
  let makespan = 0;

  const lateLeaves = new Map<string, number>(); // the units of each customer's demand that some order here makes late
  const lineOf = new Map<string, Want>();
  type Run = { spec: SchedOrderSpec; row: ScheduleResult["orders"][number]; done: number; ready: (at: number) => number };
  const runs = new Map<Want[], Run[]>();
  const specById = new Map(orderedSpecs.map((s) => [s.id, s]));
  const doneAt = new Map<string, number>(), under = new Set<string>();
  /** How many units of a run are there to be used by which hour: what a day finishes the next morning, the last when it is done. */
  const handsOver = new Map<string, [hr: number, upTo: number][]>();
  const slice = (id: string, from: number, qty: number): [number, number][] => {
    const out: [number, number][] = [];
    let had = from;
    for (const [hr, upTo] of handsOver.get(id) ?? [[doneAt.get(id) ?? 0, Infinity]]) {
      const got = Math.min(upTo, from + qty) - had;
      if (got > 1e-9) (out.push([hr, got]), (had += got));
    }
    if (from + qty - had > 1e-9) out.push([doneAt.get(id) ?? 0, from + qty - had]);
    return out;
  };

  // The parts set aside for each run, by the pool runs may exchange them in: whichever goes first can have what is there first
  // and leaves its own for the other, unless that one is for a customer of higher priority.
  type There = { hr: number; qty: number; supply: string | null; made: boolean; run: string; priority: number };
  const shelves = new Map<string, { there: There[]; toCome: { made: PartNeed["made"]; run: string; priority: number }[] }>();
  for (const { id: run, priority, steps, parts } of orderedSpecs) for (const p of [...parts, ...steps.flatMap((st) => st.parts)]) {
    if (p.pool === null) continue;
    const shelf = shelves.get(p.pool) ?? shelves.set(p.pool, { there: [], toCome: [] }).get(p.pool)!;
    for (const [hr, qty, supply] of p.comes) shelf.there.push({ hr, qty, supply, made: false, run, priority });
    if (p.made.length) shelf.toCome.push({ made: p.made, run, priority });
  }
  /** Pieces of the same goods for the same run are one piece, or a shelf that is swapped from often fills up with crumbs. */
  const put = (list: There[], from: There, qty: number, run: string, priority: number) => {
    const had = list.find((x) => x.hr === from.hr && x.supply === from.supply && x.run === run);
    if (had) had.qty += qty;
    else list.push({ hr: from.hr, supply: from.supply, made: from.made, qty, run, priority });
  };
  const ahead = (id: string, run: string) => {
    const on = new Set(specById.get(id)?.steps.map((st) => manualOpMachine?.get(`${id}:${st.seq}`) ?? st.resource)), at = orderedSpecs.findIndex((x) => x.id === id);
    return !doneAt.has(id) && orderedSpecs.slice(0, Math.max(0, at)).some((x) => x.id !== run && !doneAt.has(x.id) && x.steps.some((st) => on.has(manualOpMachine?.get(`${x.id}:${st.seq}`) ?? st.resource)));
  };
  /** What a run gets of a part, and from when. The runs that make it are placed first. */
  const take = (part: PartNeed, { id: run, priority, releaseHr: from }: SchedOrderSpec): There[] => {
    const made = (list: PartNeed["made"], of: { run: string; priority: number }): There[] => list.flatMap((m) => {
      if (specById.has(m.id)) place(specById.get(m.id)!);
      return slice(m.id, m.from, m.qty).map(([hr, qty]) => ({ hr, qty, supply: m.id, made: true, ...of }));
    });
    const shelf = part.pool === null || asPlanned ? null : shelves.get(part.pool)!;
    if (!shelf) return [...part.comes.map(([hr, qty, supply]) => ({ hr, qty, supply, made: false, run, priority })), ...made(part.made, { run, priority })];
    for (;;) {
      const own = shelf.toCome.findIndex((x) => x.run === run);
      if (own < 0) break;
      const [x] = shelf.toCome.splice(own, 1);
      shelf.there.push(...made(x.made, x));
    }
    // what is made for others may be done sooner than what it waits for: not if it could only start later, or on a machine that is
    // taken until later, because a run placed for nothing stands in the way of this one
    const last = () => shelf.there.reduce((hr, x) => (x.run === run ? Math.max(hr, x.hr) : hr), -Infinity);
    const soonest = ({ made }: { made: PartNeed["made"] }) => {
      let hr = 0;
      for (const m of made) {
        const x = doneAt.has(m.id) ? undefined : specById.get(m.id);
        if (!x) hr = Math.max(hr, doneAt.get(m.id) ?? 0);
        else {
          const first = x.steps[0], on = first ? [first.resource, ...first.alternatives] : [], free = on.length ? Math.min(...on.flatMap((r) => unitCursor.get(r) ?? [0])) : 0; // a run without a machine waits for none
          hr = Math.max(hr, Math.max(x.releaseHr, x.partsReadyHr, free) + x.totalWorkHours);
        }
      }
      return hr;
    };
    for (let need = part.qty; need > 1e-9; ) {
      const wait = last();
      if (wait <= from) break;
      need -= shelf.there.reduce((q, x) => (x.run !== run && x.priority >= priority && x.hr < wait ? q + x.qty : q), 0);
      const next = need > 1e-9 ? shelf.toCome.findIndex((x) => x.priority >= priority && soonest(x) < wait && !(strict && x.made.some((m) => ahead(m.id, run)))) : -1;
      if (next < 0) break;
      const [x] = shelf.toCome.splice(next, 1);
      need = part.qty;
      shelf.there.push(...made(x.made, x));
    }
    // It takes what is there soonest and leaves its own that comes last for the runs it takes from.
    const wait = last(), own: There[] = [], rest: There[] = [], others: There[] = [], got: There[] = [];
    for (const x of shelf.there) (x.run === run ? own : wait > from && x.priority >= priority && x.hr < wait ? others : rest).push(x);
    if (others.length) (own.sort((a, b) => b.hr - a.hr), others.sort((a, b) => a.hr - b.hr));
    let k = 0;
    for (const mine of own) {
      while (mine.hr > from && k < others.length && others[k].hr < mine.hr && mine.qty > 1e-9) {
        const other = others[k], q = Math.min(mine.qty, other.qty);
        put(got, other, q, run, priority);
        put(rest, mine, q, other.run, other.priority);
        mine.qty -= q;
        other.qty -= q;
        if (other.qty <= 1e-9) k++;
      }
      if (mine.qty > 1e-9) put(got, mine, mine.qty, run, priority);
    }
    for (; k < others.length; k++) rest.push(others[k]);
    shelf.there = rest;
    return got.sort((a, b) => a.hr - b.hr);
  };

  const place = (spec: SchedOrderSpec): void => {
    if (doneAt.has(spec.id) || under.has(spec.id)) return;
    under.add(spec.id);
    const partsFrom: (S["PartSupply"] & { needHr: number })[] = [];
    const given = (p: PartNeed): [number, number][] => {
      const got = take(p, spec);
      for (const g of got) {
        if (!g.supply || (!g.made && g.hr <= spec.releaseHr) || partsFrom.some((x) => x.supply === g.supply && x.product === p.product)) continue;
        const last = Math.max(...got.filter((x) => x.supply === g.supply).map((x) => x.hr));
        partsFrom.push({ supply: g.supply, product: p.product, available: Math.round((g.made ? doneAt.get(g.supply) ?? last : last) * 100) / 100, scheduled: g.made, needHr: p.needHr });
      }
      return got.map((g) => [g.hr, g.qty]);
    };
    const comes = new Map(spec.steps.map((st) => [st, st.parts.map(given)])), loose = Math.max(0, ...spec.parts.flatMap((p) => given(p).map(([hr]) => hr)));
    const allThere = loose > 0 ? Math.ceil((loose - turn) / 24 - 1e-6) * 24 + spec.dayStart : 0; // on no machine: it begins the morning all its parts are there
    let partsReady = Math.max(spec.releaseHr, allThere);
    const holdHr = holds[spec.id] ?? 0;
    let earliestStart = Math.max(spec.releaseHr, holdHr, allThere);
    if (backwardMode) {
      const jitTarget = spec.dueHr - spec.totalWorkHours - backwardBufferDays * 24;
      if (jitTarget > earliestStart) earliestStart = jitTarget;
    }

    let orderCursor = earliestStart;
    let unscheduled = false;
    let lastRun: { from: number; end: number; inOneGo: boolean; share: (at: number) => number } | null = null;

    const fixed = new Map((asPlanned ? spec.placed?.steps ?? [] : []).map((x) => [x.seq, x]));
    for (const st of spec.steps) {
      if (asPlanned && !fixed.has(st.seq)) continue; // never done: a part of it never comes
      if (st.before) orderCursor = Math.max(earliestStart, st.before(orderCursor));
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
        partsHr: number;
        asks: Asks | null;
        days?: Days; // the work of each day, where a crew or a tool limits it
        unavailable: boolean;
        toolConflict: boolean;
      } | null = null;

      const plannedAt = fixed.get(st.seq);
      if (plannedAt) {
        ensureRes(plannedAt.resource);
        bestChoice = { rId: plannedAt.resource, unitIdx: plannedAt.unit, setupStart: plannedAt.start, runStart: plannedAt.run, endHr: plannedAt.end, setupH: plannedAt.setup, runH: plannedAt.hours, prevProd: null, otUsed: plannedAt.ot, asks: plannedAt.asks ?? null, days: plannedAt.days,
          partsHr: Math.min(plannedAt.start, Math.max(0, ...comes.get(st)!.flatMap((c) => c.map(([hr]) => hr)))), unavailable: false, toolConflict: false };
      } else for (const candRes of candidates) {
        ensureRes(candRes);
        const clock = clocks.get(candRes);
        const cursors = unitCursor.get(candRes)!;
        const lastProds = unitLastProd.get(candRes)!;
        const lastGroups = unitLastGroup.get(candRes)!;

        for (let u = 0; u < cursors.length; u++) {
          const clk = clock?.unit(u);
          const queue = clock?.finite !== false; // without a limit, runs don't wait for each other
          const prevP = queue ? lastProds[u] : null;
          const prevG = queue ? lastGroups[u] : null;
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
          const partsHr = Math.max(0, ...comes.get(st)!.flatMap((c) => c.map(([hr]) => hr))); // all of them, before the machine is set up
          let readyAt = Math.max(orderCursor, queue ? cursors[u] : 0, partsHr);
          let setupAdv = advanceOnClock(clk, readyAt, setupH, allowOvertime);
          const asks = shifts.asks(candRes, st.labor, st.laborHours, st.runHours, st.tools);
          /** The run after its changeover: in the machine's hours, and where its crew and tools are there. */
          const runs = () => {
            if (!asks) return { ...advanceOnClock(clk, setupAdv.endHr, st.runHours, allowOvertime), days: undefined, unavailable: false };
            const crewed = crews.from(clock!.hours(u), setupAdv.endHr, st.runHours, asks, until);
            if (!crewed || !Number.isFinite(crewed.end)) {
              return { startHr: setupAdv.endHr, endHr: Infinity, overtimeUsed: 0, days: undefined, unavailable: true };
            }
            if (crewed.start > setupAdv.endHr + 1e-6) { // it isn't made ready days before the crew comes
              const at = setupH > 1e-6 ? Math.max(setupAdv.startHr, clock!.hours(u).back(crewed.start, setupH) ?? setupAdv.startHr) : crewed.start;
              setupAdv = { ...setupAdv, startHr: at, endHr: crewed.start };
            }
            return { startHr: crewed.start, endHr: crewed.end, overtimeUsed: crewed.ot, days: crewed.days, unavailable: false };
          };
          let runAdv = runs();
          let toolConflict = false;

          // Enforce multi-unit tooling exclusivity via shared O(k log k) sweep-line
          if (!runAdv.unavailable && st.tools.length > 0) {
            const maxIters = st.tools.reduce((sum, tId) => sum + (toolIntervals.get(tId)?.length ?? 0), 0) + 1000;
            let guard = 0;
            for (; guard < maxIters; guard++) {
              const occStart = setupAdv.startHr;
              const occEnd = runAdv.endHr;
              let pushTo: number | null = null;
              for (const tId of st.tools) {
                const cap = shifts.units(tId, occStart, occEnd);
                const ivs = (toolIntervals.get(tId) ?? []).map(([a, b]) => ({ start: a, end: b }));
                const freeAt = earliestToolSlot(ivs, occStart, occEnd, cap);
                if (freeAt > occStart + 1e-6 && (pushTo === null || freeAt > pushTo)) pushTo = freeAt;
              }
              if (pushTo === null || pushTo <= occStart + 1e-6) break;
              readyAt = pushTo;
              setupAdv = advanceOnClock(clk, readyAt, setupH, allowOvertime);
              runAdv = runs();
              if (runAdv.unavailable) break;
            }
            if (guard >= maxIters) toolConflict = true;
          }

          const candEnd = runAdv.endHr;
          const better = !bestChoice
            || (!runAdv.unavailable && bestChoice.unavailable)
            || (runAdv.unavailable === bestChoice.unavailable && (
              (!toolConflict && bestChoice.toolConflict)
              || (toolConflict === bestChoice.toolConflict && (
                candEnd < bestChoice.endHr - 1e-6
                || (Math.abs(candEnd - bestChoice.endHr) <= 1e-6 && setupH < bestChoice.setupH)
              ))
            ));

          if (better) {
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
              partsHr,
              asks,
              days: runAdv.days,
              unavailable: runAdv.unavailable,
              toolConflict,
            };
          }
        }
      }

      const chosen = bestChoice!, clk = clocks.get(chosen.rId);
      const key = `${spec.id}:${st.seq}`;
      if (chosen.unavailable) {
        const who = [...(chosen.asks?.crews.map((c) => c.id) ?? []), ...(chosen.asks?.tools ?? [])];
        violations.push(`${key} (${spec.product}) crew or tool unavailable${who.length ? `: ${who.join(", ")}` : ""}`);
        unscheduled = true;
        break;
      }
      if (chosen.toolConflict) {
        violations.push(`${key} (${spec.product}) could not find a conflict-free tooling slot for ${st.tools.join(", ")}`);
      }
      if (chosen.asks && chosen.days) crews.take(chosen.asks, chosen.days);
      const share = (at: number) => (chosen.days ? doneBy(clk!.hours(chosen.unitIdx), chosen.days, chosen.runStart, at, until, turn) : shareDone(clk, chosen.runStart, chosen.endHr, at, allowOvertime));
      const inPeriod = (id: string, work: number) => {
        const end = clocks.get(id)?.periodEnd ?? Infinity, done = chosen.days ? (chosen.setupH * shareDone(clk, chosen.setupStart, chosen.runStart, end, allowOvertime) + chosen.runH * share(end)) / (chosen.setupH + chosen.runH) : shareDone(clk, chosen.setupStart, chosen.endHr, end, allowOvertime);
        resInPeriod.set(id, (resInPeriod.get(id) ?? 0) + work * done);
      };
      partsReady = Math.max(partsReady, chosen.partsHr);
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
        qty: st.qty,
        // to the moment: it is what "Use the dates" gives the plan, and a rounded hour would overlap the run before
        setup_start: Math.round(chosen.setupStart * 1e8) / 1e8,
        run_start: Math.round(chosen.runStart * 1e8) / 1e8,
        end: Math.round(chosen.endHr * 1e8) / 1e8,
        setup_hours: Math.round(chosen.setupH * 100) / 100,
        run_hours: Math.round(chosen.runH * 100) / 100,
        setup_from: chosen.prevProd,
        late: false,
        machines: candidates,
      });

      // Book secondary tool intervals & tool resource utilization
      for (const tId of st.tools) {
        if (!toolIntervals.has(tId)) toolIntervals.set(tId, []);
        toolIntervals.get(tId)!.push([chosen.setupStart, chosen.endHr]);
        if (resBusy.has(tId)) {
          resBusy.set(tId, (resBusy.get(tId) ?? 0) + chosen.runH + chosen.setupH);
          inPeriod(tId, chosen.runH + chosen.setupH);
          resSeq.get(tId)?.push(key);
        }
      }

      // Track daily labour pool utilization (never fall back to an unrelated plant's laborResources[0])
      const chosenResObj = resById.get(chosen.rId);
      if (chosenResObj?.kind === "labor") {
        addLaborLoad(chosen.rId, [...byDay(clk!.hours(chosen.unitIdx), chosen.setupStart, chosen.runStart, until, turn), ...(chosen.days ?? byDay(clk!.hours(chosen.unitIdx), chosen.runStart, chosen.endHr, until, turn))], chosen.setupH + chosen.runH);
      } else if (st.laborHours > 0) {
        const pool = st.labor ? resById.get(st.labor) : laborResources.find((lr) => lr.location === spec.location);
        if (pool) {
          addLaborLoad(pool.id, chosen.days ?? byDay(clk!.hours(chosen.unitIdx), chosen.runStart, chosen.endHr, until, turn), st.laborHours);
          resBusy.set(pool.id, (resBusy.get(pool.id) ?? 0) + st.laborHours);
          inPeriod(pool.id, st.laborHours);
        } else {
          violations.push(`${key} (${spec.product}) missing labor resource${st.labor ? ` ${st.labor}` : ` at ${spec.location}`}`);
        }
      }

      unitCursor.get(chosen.rId)![chosen.unitIdx] = chosen.endHr;
      unitLastProd.get(chosen.rId)![chosen.unitIdx] = spec.product;
      unitLastGroup.get(chosen.rId)![chosen.unitIdx] = spec.group;
      resBusy.set(chosen.rId, (resBusy.get(chosen.rId) ?? 0) + chosen.runH);
      resSetup.set(chosen.rId, (resSetup.get(chosen.rId) ?? 0) + chosen.setupH);
      inPeriod(chosen.rId, chosen.runH + chosen.setupH);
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
      lastRun = { from: chosen.runStart, end: chosen.endHr, inOneGo: st.inOneGo, share };
    }

    if (unscheduled) {
      const baseComp = baselineCompletionMap?.get(spec.id) ?? orderCursor;
      const row: ScheduleResult["orders"][number] = {
        id: spec.id,
        ...(spec.order !== spec.id ? { run_of: spec.order } : {}),
        location: spec.location,
        product: spec.product,
        group: spec.group,
        qty: spec.qty,
        release: Math.round((spec.steps.length ? spec.releaseHr : earliestStart) * 100) / 100,
        due: Math.round(spec.dueHr * 100) / 100,
        completion: Math.round(orderCursor * 100) / 100,
        lateness_hours: 0,
        tardy: true,
        late_qty: Math.round(spec.qty * 1e6) / 1e6,
        baseline_completion: Math.round(baseComp * 100) / 100,
        mrp_start_date: spec.mrpStartDate,
        mrp_due_date: spec.mrpDueDate,
        firm: spec.firm,
        parts_ready: Math.round(partsReady * 100) / 100,
        held_for_parts: 0,
        parts_from: partsFrom.map(({ needHr: _, ...p }) => p),
        made_from: [...new Set([...[...spec.parts, ...spec.steps.flatMap((st) => st.parts)].flatMap((p) => p.made.map((m) => m.id)), ...partsFrom.flatMap((p) => (p.scheduled ? [p.supply] : []))])],
        missing_parts: spec.missingParts,
        finish_date: null,
        available_date: null,
        days_late: 0,
        frozen: spec.frozen,
        hold: holds[spec.id] ?? null,
      };
      ordersOut.push(row);
      lateOrders += 1;
      for (const w of spec.wants) lateLeaves.set(w.leaf, Math.max(lateLeaves.get(w.leaf) ?? 0, w.units)), lineOf.set(w.leaf, w);
      doneAt.set(spec.id, Infinity);
      return;
    }

    // a recipe with a lead time of its own is not ready before that, however short its steps are
    if (spec.after) orderCursor = spec.after(orderCursor);
    const leadHr = spec.readyFrom ? spec.readyFrom(ops[ops.length - spec.steps.length]?.setup_start ?? earliestStart) : 0;
    const idle = asPlanned && !spec.steps.length && spec.placed?.out ? spec.placed : null; // on no machine: the days the plan has for it
    const byLead = !!idle || spec.rests || (!spec.steps.length && !spec.after) || leadHr > orderCursor + 1e-6; // a lead time in days, or a wait after the last step, ends on the morning of a day, not with the night before
    orderCursor = idle ? diffDays(origin, idle.due) * 24 + spec.dayStart : Math.max(orderCursor, leadHr);
    const own = lastRun as { from: number; end: number; inOneGo: boolean; share: (at: number) => number } | null;
    const units = (x: number) => (spec.whole ? Math.floor(x + 1e-6) : x);
    // A run hands over what it finishes, so a long one can serve the first customers in time and be late for the rest;
    // without its parts nothing of it is on time.
    const ready = (at: number) => (spec.missingParts.length ? 0
      : at >= orderCursor - 1e-6 ? Infinity
      : !own || own.inOneGo || at < leadHr - 1e-6 ? 0
      : units(spec.qty * own.share(at)));
    const needHr = Math.min(Infinity, ...partsFrom.map((p) => p.needHr)), heldForParts = Math.max(0, Math.round((partsReady - (partsFrom.length ? needHr : partsReady)) * 100) / 100);
    if (heldForParts > 0.1 || spec.missingParts.length > 0) waitingForParts += 1;
    const finishDate = addDays(origin, Math.max(0, Math.floor((orderCursor - (byLead ? 0 : 1e-6) - turn) / 24)));
    const baseComp = baselineCompletionMap?.get(spec.id) ?? orderCursor;

    const row: ScheduleResult["orders"][number] = {
      id: spec.id,
      ...(spec.order !== spec.id ? { run_of: spec.order } : {}),
      location: spec.location,
      product: spec.product,
      group: spec.group,
      qty: spec.qty,
      release: idle ? diffDays(origin, idle.start) * 24 + spec.dayStart : Math.round((spec.steps.length ? spec.releaseHr : earliestStart) * 100) / 100, // on no machine, the hour it begins
      due: 0,
      completion: Math.round(orderCursor * 100) / 100,
      lateness_hours: 0,
      tardy: false,
      late_qty: 0,
      baseline_completion: Math.round(baseComp * 100) / 100,
      mrp_start_date: spec.mrpStartDate,
      mrp_due_date: spec.mrpDueDate,
      firm: spec.firm,
      parts_ready: Math.round(partsReady * 100) / 100,
      held_for_parts: heldForParts,
      parts_from: partsFrom.map(({ needHr: _, ...p }) => p),
      made_from: [...new Set([...[...spec.parts, ...spec.steps.flatMap((st) => st.parts)].flatMap((p) => p.made.map((m) => m.id)), ...partsFrom.flatMap((p) => (p.scheduled ? [p.supply] : []))])],
      missing_parts: spec.missingParts,
      finish_date: finishDate,
      available_date: (asPlanned && spec.placed?.out) || addDays(finishDate, Math.round(spec.afterHr / 24)),
      days_late: Math.max(0, diffDays(spec.mrpDueDate, finishDate)),
      frozen: spec.frozen,
      hold: holds[spec.id] ?? null,
    };
    ordersOut.push(row);
    const pool = asPlanned ? spec.wants : spec.pool; // as planned, a run serves whom the plan has it serve
    if (!runs.has(pool)) runs.set(pool, []);
    runs.get(pool)!.push({ spec, row, done: orderCursor, ready });
    // what draws on it here can start on it once it is done, or the morning it is through goods receipt
    doneAt.set(spec.id, orderCursor + spec.afterHr);
    if (own && ready(own.end - 1e-3) > 0) {
      const by: [number, number][] = [];
      for (let d = Math.max(0, Math.floor((own.from - turn) / 24)); (d + 1) * 24 + turn < orderCursor; d++) by.push([(d + 1) * 24 + spec.dayStart + spec.afterHr, ready((d + 1) * 24 + turn)]);
      handsOver.set(spec.id, by.filter(([hr]) => hr < doneAt.get(spec.id)!));
    }
  };
  for (const spec of orderedSpecs) place(spec);
  if (asPlanned) { // what a run was changed over from, now that all have their place
    for (const [id, keys] of resSeq) if (resById.get(id)?.kind !== "tool") keys.length = 0;
    const last = new Map<string, string>();
    ops.sort((a, b) => a.setup_start - b.setup_start || a.end - b.end);
    for (const op of ops) {
      const unit = `${op.resource}|${op.unit}`;
      if (clocks.get(op.resource)?.finite) op.setup_from = last.get(unit) ?? null;
      last.set(unit, op.product);
      resSeq.get(op.resource)!.push(op.key);
    }
  }

  // What is not there when it is wanted, product by product: the run that is done first serves who asks first.
  const gets = [...runs].map(([pool, made]) => {
    made.sort((a, b) => Number(a.spec.missingParts.length > 0) - Number(b.spec.missingParts.length > 0) || a.done - b.done);
    let i = 0, used = 0; // the next want, and how much of it the runs before served
    const parts = made.map(({ spec, ready }) => { // what each run gives to whom, and how much of it too late
      const out: { w: Want; short: number }[] = [];
      for (let taken = 0; i < pool.length && taken < spec.qty - 1e-9;) {
        const w = pool[i], qty = Math.min(w.qty - used, spec.qty - taken);
        out.push({ w, short: Math.min(qty, Math.max(0, taken + qty - ready(w.byHr))) });
        taken += qty;
        used += qty;
        if (used >= w.qty - 1e-9) (i++, (used = 0));
      }
      return out;
    });
    if (asPlanned || made.every((m) => m.done <= (baselineCompletionMap?.get(m.spec.id) ?? -1) + 0.02)) { // as the plan has it, or sooner: nobody is late here who is in time there. What a customer has too late is what comes last
      const planLate = new Map<string, number>();
      for (const x of parts.flat().reverse()) if (x.short > 1e-6) {
        const units = (x.w.units * x.short) / x.w.qty, left = planLate.get(x.w.of) ?? x.w.late;
        if (units > left) x.short *= left / units;
        planLate.set(x.w.of, Math.max(0, left - units));
      }
    }
    return { made, parts };
  });
  // Who gets it in the goods of another run is late when that one is: a part that comes later in the day than it was to be keeps nobody waiting by itself
  const atEnd = new Map<string, number>();
  for (const { parts } of gets) for (const { w, short } of parts.flat()) if (!w.through && short > 1e-6) atEnd.set(w.leaf, (atEnd.get(w.leaf) ?? 0) + (w.units * short) / w.qty);
  const latePools = new Map<Want[], Map<string, number>>(); // product by product
  for (const { made, parts } of gets) {
    const of = made[0].spec.pool, left = new Map(atEnd), late = latePools.get(of) ?? latePools.set(of, new Map()).get(of)!, usual = made.reduce((t, m) => t + m.spec.qty, 0) / made.length;
    for (const x of parts.flat().reverse()) if (x.w.through && x.short > 1e-6) {
      const units = (x.w.units * x.short) / x.w.qty, may = left.get(x.w.leaf) ?? 0;
      if (units > may) x.short *= may / units;
      left.set(x.w.leaf, Math.max(0, may - units));
    }
    for (const [n, { spec, row, done }] of made.entries()) {
      let lateQty = 0, first: number | null = null, lateFrom: number | null = null;
      for (const { w, short } of parts[n]) {
        first ??= w.byHr;
        if (short > 1e-6) {
          lateQty += short;
          lateFrom ??= w.byHr;
          // What the search weighs: units late to customers, each three days and the time it is late; a usual run's worth
          // counts as one. A week late counts three times its time, two weeks five times, so a large run that is late already is
          // not put off again and again for small ones; and an order of priority 1 weighs nine times one of priority 9.
          const by = Math.max(0, done - w.byHr);
          weighedTardiness += ((((72 + by * (1 + by / 84)) * (10 - Math.min(9, Math.max(1, w.priority)))) / 5) * short) / usual;
          late.set(w.leaf, (late.get(w.leaf) ?? 0) + (w.units * short) / w.qty);
          if (!w.through) waited += (by * w.units * short) / w.qty;
          lineOf.set(w.leaf, w);
        }
      }
      if (first === null && done > spec.dueHr + 0.1) lateFrom = spec.dueHr; // for stock: late against its date
      const due = lateFrom ?? first ?? spec.dueHr, tard = lateFrom === null ? 0 : Math.max(0, done - lateFrom);
      row.due = Math.round(due * 100) / 100;
      row.lateness_hours = Math.round((lateFrom === null ? Math.min(0, done - due) : tard) * 100) / 100; // below zero: time to spare
      row.tardy = lateFrom !== null;
      row.late_qty = Math.round(lateQty * 1e6) / 1e6;
      if (row.tardy) lateOrders += 1;
      totalTardiness += tard;
      if (first === null) weighedTardiness += (tard * spec.qty) / usual / 10; // late for stock, not for a customer
      totalEarliness += Math.max(0, due - done);
    }
  }
  for (const late of latePools.values()) for (const [leaf, q] of late) lateLeaves.set(leaf, Math.max(lateLeaves.get(leaf) ?? 0, q));
  // units late, line by line: what two runs one after the other are late for is late once
  const lines = new Map<string, number>();
  for (const [leaf, q] of lateLeaves) lines.set(lineOf.get(leaf)!.of, (lines.get(lineOf.get(leaf)!.of) ?? 0) + q);
  if (asPlanned) for (const { of, late } of lineOf.values()) lines.set(of, Math.min(lines.get(of)!, late));
  const tardy = new Set(ordersOut.filter((o) => o.tardy).map((o) => o.id));
  for (const op of ops) op.late = tardy.has(op.order);

  const objective =
    weights.tardiness * weighedTardiness +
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
      windows: visWindows,
      busy_hours: busy,
      setup_hours: setup,
      available_hours: avail,
      utilization: avail > 0 ? Math.round(((resInPeriod.get(r.id) ?? 0) / avail) * 1000) / 1000 : 0,
      changeovers: resChangeovers.get(r.id) ?? 0,
      sequence: seq,
    };
  });

  const kpis: ScheduleResult["kpis"] = {
    orders: ordersOut.length,
    operations: ops.length,
    late_orders: lateOrders,
    late_qty: Math.round([...lines.values()].reduce((s, q) => s + q, 0) * 1e6) / 1e6,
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
    for (const [dayIdx, reqRaw] of dayMap.entries()) {
      const date = addDays(origin, dayIdx);
      const avail = Math.round(shifts.hours(resId, dayIdx)[allowOvertime ? 1 : 0] * 100) / 100;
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
    waited,
    otHoursByRes,
    otCost: Math.round(totalOtCost * 100) / 100,
    violations,
    as_run: { order: orderedSpecs.map((s) => s.id), early: orderedSpecs.filter((s) => s.early).map((s) => s.id), backward: backwardMode, overtime: allowOvertime, ...(asPlanned ? { plan: true } : {}) },
  };
}
