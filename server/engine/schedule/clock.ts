// The working hours of each machine, and moving through them.
import { addDays, isWorkday, weekdayMon0 } from "../core.ts";
import { overtimeExtra } from "../plan/costing.ts";
import type { Dataset } from "../../types.ts";

interface ShiftWindow {
  start: number; // hours from origin 00:00
  end: number;
  overtimeEnd: number;
}

export interface MachineClock {
  resourceId: string;
  units: number;
  efficiency: number;
  finite: boolean;
  windows: ShiftWindow[];
  otRate: number;
  availableRegularHours: number;
}

export function buildResourceClock(
  ds: Dataset,
  res: NonNullable<Dataset["resources"]>[number],
  origin: string,
  horizonDays: number,
  dayStartHour: number,
): MachineClock {
  const units = Math.max(1, Math.round(res.units ?? 1));
  const eff = Math.max(0.1, res.efficiency ?? 1);
  const finite = res.finite !== false;
  const otRate = overtimeExtra(res);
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

/** The share of a run from `from` to `end` that is done by `at`: the working time up to then, out of all of it. */
export function shareDone(clock: MachineClock | undefined, from: number, end: number, at: number, overtime: boolean): number {
  if (at >= end - 1e-6) return 1;
  if (at <= from) return 0;
  if (!clock || !clock.finite || !clock.windows.length) return (at - from) / (end - from);
  const worked = (until: number) => clock.windows.reduce((s, w) => s + Math.max(0, Math.min(until, overtime ? w.overtimeEnd : w.end) - Math.max(from, w.start)), 0);
  const all = worked(end);
  return all > 1e-9 ? worked(at) / all : 0;
}

/** The latest hour a run can start and still have no more than `workHours` of it done by `by`. */
export function backOnClock(clock: MachineClock | undefined, by: number, workHours: number, overtime: boolean): number {
  if (!clock || !clock.finite || !clock.windows.length) return by - workHours;
  let left = workHours / Math.max(0.1, clock.efficiency);
  if (left <= 1e-9) return by;
  for (let i = clock.windows.length - 1; i >= 0; i--) {
    const w = clock.windows[i], end = Math.min(by, overtime ? w.overtimeEnd : w.end);
    if (end <= w.start) continue;
    if (left <= end - w.start + 1e-9) return end - left;
    left -= end - w.start;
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
