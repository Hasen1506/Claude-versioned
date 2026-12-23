// The working hours of each machine, and moving through them.
import { overtimeExtra } from "../plan/costing.ts";
import { resourceCalendar } from "../plan/leadtime.ts";
import type { Data } from "../plan/model.ts";
import { dayCapacity } from "../plan/time.ts";
import type { Dataset } from "../../types.ts";

interface ShiftWindow {
  start: number; // hours from origin 00:00
  end: number;
  overtimeEnd: number;
  rate: number; // work done in an hour: the machine's efficiency that day
}

export interface MachineClock {
  resourceId: string;
  units: number;
  finite: boolean;
  windows: ShiftWindow[];
  /** The clock of one of its units: some have days when fewer of them run. */
  unit: (n: number) => MachineClock;
  otRate: number;
  availableRegularHours: number;
  /** The hour the period those hours are counted over ends: the last shift that begins in it. */
  periodEnd: number;
}

/** A machine's hours as the plan counts them: its shifts, its calendar and its changes of capacity, day by day. The hours
 *  after midnight of a shift that began the day before belong to that day. */
export function buildResourceClock(
  data: Data,
  res: NonNullable<Dataset["resources"]>[number],
  origin: number,
  horizonDays: number,
  dayStartHour: number,
): MachineClock {
  const r = data.resourceById.get(res.id)!, cal = resourceCalendar(data, res.id);
  const totalDays = horizonDays + 60; // extra buffer so late jobs always complete cleanly
  const windows: (ShiftWindow & { units: number })[] = [];
  let availReg = 0, periodEnd = horizonDays * 24, units = Math.max(1, Math.round(r.units));
  for (let d = 0; d < totalDays; d++) {
    const day = dayCapacity(r, cal, origin + d, dayStartHour), next = dayCapacity(r, cal, origin + d + 1, dayStartHour).windows[0]?.[0] ?? 24;
    if (d < horizonDays) availReg += day.productiveHours;
    units = Math.max(units, Math.round(day.units));
    day.windows.forEach(([a, b], n) => {
      const start = d * 24 + a, end = d * 24 + b, before = windows.at(-1), from = before ? Math.max(start, before.end) : start;
      if (before && before.overtimeEnd > from) before.overtimeEnd = Math.max(before.end, from);
      if (end <= from + 1e-9) return;
      const last = n === day.windows.length - 1;
      windows.push({ start: from, end, overtimeEnd: last ? Math.max(end, Math.min((d + 1) * 24 + next, end + Math.max(0, r.overtime_hours_per_day))) : end, rate: Math.max(0.1, day.efficiency), units: Math.round(day.units) });
      if (d < horizonDays) periodEnd = Math.max(periodEnd, windows.at(-1)!.overtimeEnd);
    });
  }
  const own = new Map<number, MachineClock>(), all = windows.every((w) => w.units >= units);
  const clock: MachineClock = {
    resourceId: res.id, units, finite: res.finite !== false, windows, otRate: overtimeExtra(res), availableRegularHours: Math.round(availReg * 100) / 100, periodEnd,
    unit: (n) => {
      if (all) return clock;
      if (!own.has(n)) own.set(n, { ...clock, windows: windows.filter((w) => w.units > n) });
      return own.get(n)!;
    },
  };
  return clock;
}

/** When a working day turns into the next: at the start of the first shift, so that what a night shift finishes is still of
 *  the day it began on. */
export function dayTurn(clocks: Iterable<MachineClock>, dayStartHour: number): number {
  let turn = dayStartHour, night = false;
  for (const c of clocks) for (const w of c.windows.slice(0, 14)) { turn = Math.min(turn, w.start % 24); if (Math.floor((w.end - 1e-6) / 24) > Math.floor(w.start / 24)) night = true; }
  return night ? turn : 0;
}

/** The share of a run from `from` to `end` that is done by `at`: the working time up to then, out of all of it. */
export function shareDone(clock: MachineClock | undefined, from: number, end: number, at: number, overtime: boolean): number {
  if (at >= end - 1e-6) return 1;
  if (at <= from) return 0;
  if (!clock || !clock.finite || !clock.windows.length) return (at - from) / (end - from);
  const worked = (until: number) => clock.windows.reduce((s, w) => s + w.rate * Math.max(0, Math.min(until, overtime ? w.overtimeEnd : w.end) - Math.max(from, w.start)), 0);
  const all = worked(end);
  return all > 1e-9 ? worked(at) / all : 0;
}

/** The latest hour a run can start and still have no more than `workHours` of it done by `by`. */
export function backOnClock(clock: MachineClock | undefined, by: number, workHours: number, overtime: boolean): number {
  if (!clock || !clock.finite || !clock.windows.length) return by - workHours;
  let left = workHours;
  if (left <= 1e-9) return by;
  for (let i = clock.windows.length - 1; i >= 0; i--) {
    const w = clock.windows[i], end = Math.min(by, overtime ? w.overtimeEnd : w.end);
    if (end <= w.start) continue;
    if (left <= (end - w.start) * w.rate + 1e-9) return end - left / w.rate;
    left -= (end - w.start) * w.rate;
  }
  return -Infinity;
}

/** The first hour a step can start and never stop for its parts: it uses them up unit by unit, so those that come later hold it up
 *  only as far as what is there first runs out. A batch takes all of them at once. `parts`: what of each comes at which hour. */
export function partsStart(st: { qty: number; whole: boolean; inOneGo: boolean; runHours: number }, parts: [hr: number, qty: number][][], clock: MachineClock | undefined, setupHours: number, overtime: boolean): number {
  let from = 0;
  for (const comes of parts) {
    const all = comes.reduce((s, c) => s + c[1], 0);
    let had = 0;
    for (const [hr, qty] of [...comes].sort((a, b) => a[0] - b[0])) {
      if (hr > from && qty > 1e-9) {
        const units = (had / all) * st.qty, enough = st.inOneGo ? 0 : st.whole ? Math.floor(units + 1e-6) / st.qty : had / all;
        from = Math.max(from, enough > 0 ? backOnClock(clock, hr, setupHours + enough * st.runHours, overtime) : hr);
      }
      had += qty;
    }
  }
  return from;
}

/**
 * Advance `workHours` on a machine's shift clock starting at or after `earliestHr`.
 * Returns exact `{ startHr, endHr, overtimeUsed }` respecting non-working night/weekend/holiday gaps.
 */
export function advanceOnClock(
  clock: MachineClock | undefined,
  earliestHr: number,
  workHours: number,
  allowOvertime: boolean,
): { startHr: number; endHr: number; overtimeUsed: number } {
  if (!clock || !clock.finite || clock.windows.length === 0) {
    const startHr = Math.max(0, earliestHr);
    return { startHr, endHr: startHr + workHours, overtimeUsed: 0 };
  }
  if (workHours <= 1e-9) {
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

  let rem = workHours;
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
    if (rem <= regAvail * w.rate + 1e-9) {
      endHr = segStart + rem / w.rate;
      rem = 0;
      break;
    }
    rem -= regAvail * w.rate;
    endHr = w.end;

    if (allowOvertime && w.overtimeEnd > w.end + 1e-9) {
      const otStart = Math.max(segStart, w.end);
      const otAvail = Math.max(0, w.overtimeEnd - otStart);
      if (rem <= otAvail * w.rate + 1e-9) {
        otUsed += rem / w.rate;
        endHr = otStart + rem / w.rate;
        rem = 0;
        break;
      }
      rem -= otAvail * w.rate;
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
