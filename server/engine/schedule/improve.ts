// The first sequence by a rule, and the searches that improve on it.
import type { Dataset } from "../../types.ts";
import type { SchedOrderSpec } from "./orders.ts";
import type { Shifts } from "../plan/crews.ts";
import type { MachineClock } from "./clock.ts";
import { type EvalOutput, evaluateSequence } from "./evaluate.ts";

// PP/DS Finite-Capacity Shop-Floor Scheduler
// - Shift-window & holiday/calendar-aware machine clock (with optional overtime)
// - Parallel identical machine units (r.units) & alternative routing resources
// - Sequence-dependent changeover matrix (ds.changeovers + setup_group + minor_setup_factor)
// - Material / component readiness gating
// - 6 dispatching rules (edd, spt, slack, cr, campaign, backward) + manual sequence/hold
// - Multi-pass Iterated Local Search (swap + insertion + campaign clustering)
// - Live schedule apply back to firm/planned production orders
export type StartRule = "edd" | "spt" | "slack" | "cr" | "campaign" | "backward";

export function orderByRule(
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
      return list.sort((a, b) => a.dueHr - b.dueHr || a.priority - b.priority || a.releaseHr - b.releaseHr || a.id.localeCompare(b.id));
  }
}

/** By the hour an order can start, its parts included; of two, the one wanted first. */
export const orderByReadiness = (specs: SchedOrderSpec[]): SchedOrderSpec[] =>
  orderByRule(specs, "edd", 0, null).sort((a, b) => Math.max(a.releaseHr, a.partsReadyHr) - Math.max(b.releaseHr, b.partsReadyHr));

/** The runs on the machine of `id` that start after it stood still, before `id` starts itself: places it could go. */
function gapsFor(ev: EvalOutput, id: string): string[] {
  const out: string[] = [];
  for (const own of ev.ops.filter((o) => o.order === id)) {
    let free = -Infinity;
    for (const o of ev.ops.filter((x) => x.resource === own.resource && x.setup_start < own.setup_start).sort((a, b) => a.setup_start - b.setup_start)) {
      if (o.setup_start > free + 0.5 && !out.includes(o.order)) out.push(o.order); // night counts as standing still: that only tries a place more
      free = Math.max(free, o.end);
    }
  }
  return out;
}

export function runLocalSearch(
  ds: Dataset,
  initialOrder: SchedOrderSpec[],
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
    shifts,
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

  // Other first sequences: in the order the parts are there, so that nothing waits in front of a machine for them, and the
  // other rules
  {
    for (const altRule of ["ready", ...(extraOptimizerPass || n <= 80 ? ["edd", "campaign", "slack", "spt", "cr"] : [])] as (StartRule | "ready")[]) {
      const cand = altRule === "ready" ? orderByReadiness(initialOrder) : orderByRule(initialOrder, altRule, backwardBufferDays, null);
      movesTried += 1;
      const ev = evaluateSequence(
        ds,
        cand,
        clocks,
        shifts,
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
          shifts,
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
          shifts,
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

  // 3. Late runs into the gaps before them: a machine that waits for the parts of one run has time for another
  const tried = new Set<string>();
  for (let more = true, left = maxMoves; more && left > 0; ) {
    more = false;
    const at = new Map(bestOrder.map((s, i) => [s.id, i])), late = bestEval.orders.filter((o) => o.tardy && !bestOrder[at.get(o.id)!].frozen);
    for (const o of late.sort((x, y) => x.due - y.due || (x.id < y.id ? -1 : 1))) {
      for (const before of gapsFor(bestEval, o.id)) {
        const cand = bestOrder.filter((s) => s.id !== o.id), to = cand.findIndex((s) => s.id === before);
        const key = `${o.id}|${before}|${trace.length}`;
        if (to < 0 || cand[to].frozen || tried.has(key) || left <= 0) continue;
        tried.add(key);
        const run = bestOrder[at.get(o.id)!];
        cand.splice(to, 0, { ...run, releaseHr: run.couldHr, early: true }); // late, it may start before its release
        left -= 1;
        movesTried += 1;
        const ev = evaluateSequence(ds, cand, clocks, shifts, origin, dayStart, minorFactor, weights, allowOvertime, holds, backwardMode, backwardBufferDays, baselineCompletionMap);
        if (ev.kpis.objective < bestEval.kpis.objective - 1e-4) {
          bestOrder = cand;
          bestEval = ev;
          movesAccepted += 1;
          trace.push(ev.kpis.objective);
          more = true;
          break;
        }
      }
      if (more) break;
    }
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
export function runMetaheuristicOptimize(
  ds: Dataset,
  specs: SchedOrderSpec[],
  clocks: Map<string, MachineClock>,
  shifts: Shifts,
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
    shifts,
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
      shifts,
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
        shifts,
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
    shifts,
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
