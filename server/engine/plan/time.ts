// Calendars, planning buckets and resource capacity by day (port of scp/time).
// Inside the planner a date is a Day: whole days since 1970-01-01. toDay/toIso convert at the edges.
import type { Calendar, CapacityChange, Resource, Settings, Shift } from "./model.ts";

export type Day = number;

export function toDay(iso: string): Day {
  return Math.round(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86_400_000);
}
const written = new Map<Day, string>();
export function toIso(d: Day): string {
  let s = written.get(d);
  if (s === undefined) {
    s = new Date(d * 86_400_000).toISOString().slice(0, 10);
    if (written.size < 50_000) written.set(d, s);
  }
  return s;
}
/** 0 = Monday … 6 = Sunday (1970-01-01 was a Thursday). */
export function weekday(d: Day): number {
  return (((d + 3) % 7) + 7) % 7;
}

export class WorkCalendar {
  readonly id: string;
  readonly workdays: Set<number>;
  private holidays: Set<Day>;
  /** null: every day works (a calendar id that names nothing). */
  constructor(cal: Calendar | null | undefined) {
    this.id = cal?.id ?? "SYS-7DAY";
    this.workdays = new Set(cal ? cal.workdays : [0, 1, 2, 3, 4, 5, 6]);
    this.holidays = new Set(cal?.holidays ?? []);
  }
  isWorkday(d: Day): boolean {
    return this.workdays.has(weekday(d)) && !this.holidays.has(d);
  }
  nextWorkday(d: Day): Day {
    for (let i = 0; i < 400; i++, d++) if (this.isWorkday(d)) return d;
    throw new Error(`calendar ${this.id} has no working day within 400 days of ${toIso(d)}`);
  }
  prevWorkday(d: Day): Day {
    for (let i = 0; i < 400; i++, d--) if (this.isWorkday(d)) return d;
    throw new Error(`calendar ${this.id} has no working day within 400 days before ${toIso(d)}`);
  }
  /** Move n working days from d (a fraction rounds up; n may be negative). 0 returns d unchanged. */
  addWorkdays(d: Day, n: number): Day {
    let k = Math.ceil(Math.abs(n) - 1e-9);
    const step = n >= 0 ? 1 : -1;
    let cur = d;
    let guard = 0;
    while (k > 0) {
      cur += step;
      if (++guard > 5000) throw new Error(`calendar ${this.id}: cannot move ${n} working days from ${toIso(d)}`);
      if (this.isWorkday(cur)) k--;
    }
    return cur;
  }
  /** Working days in [start, end). */
  workdaysBetween(start: Day, end: Day): number {
    let n = 0;
    for (let d = start; d < end; d++) if (this.isWorkday(d)) n++;
    return n;
  }
}

export interface Bucket {
  index: number;
  start: Day; // inclusive
  end: Day; // exclusive
  label: string;
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function isoWeek(d: Day): number {
  const thu = d - weekday(d) + 3;
  const jan1 = toDay(`${toIso(thu).slice(0, 4)}-01-01`);
  return Math.floor((thu - jan1) / 7) + 1;
}

/** Planning buckets from planning_start over horizon_days; weeks align to week_start, months to the calendar. */
export class Buckets {
  readonly start: Day;
  readonly end: Day;
  readonly items: Bucket[] = [];
  constructor(s: Settings) {
    this.start = s.planning_start;
    this.end = s.planning_start + s.horizon_days;
    for (let cur = this.start, i = 0; cur < this.end; i++) {
      const iso = toIso(cur);
      let next: Day;
      let label: string;
      const dmy = `${iso.slice(8)} ${MON[+iso.slice(5, 7) - 1]} ${iso.slice(0, 4)}`;
      if (s.bucket === "day") {
        next = cur + 1;
        label = `${DOW[weekday(cur)]} ${dmy}`;
      } else if (s.bucket === "week") {
        next = cur + ((((s.week_start - weekday(cur)) % 7) + 7) % 7 || 7);
        label = `W${String(isoWeek(cur)).padStart(2, "0")} ${dmy}`;
      } else {
        const y = +iso.slice(0, 4);
        const m = +iso.slice(5, 7);
        next = Math.round(Date.UTC(m === 12 ? y + 1 : y, m % 12, 1) / 86_400_000);
        label = `${MON[m - 1]} ${y}`;
      }
      next = Math.min(next, this.end);
      this.items.push({ index: i, start: cur, end: next, label });
      cur = next;
    }
  }
  get length(): number {
    return this.items.length;
  }
  /** Bucket containing d; -1 before the horizon, length at or after its end. */
  indexOf(d: Day): number {
    if (d < this.start) return -1;
    if (d >= this.end) return this.items.length;
    let lo = 0;
    let hi = this.items.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.items[mid].start <= d) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}

// ---- resource capacity ----
export class NoWorkingTime extends Error {}

export interface DayCapacity {
  windows: [number, number][]; // clock hours from the start of the day (may pass 24)
  units: number;
  efficiency: number;
  clockHours: number;
  productiveHours: number; // all units together
}

export function changeOn(r: Resource, d: Day): CapacityChange | null {
  let hit: CapacityChange | null = null;
  for (const ch of r.capacity_changes) if (ch.valid_from <= d && (ch.valid_to === null || d <= ch.valid_to)) hit = ch;
  return hit;
}

function hoursOf(hhmm: string): number {
  const [h, m] = hhmm.split(":");
  return +h + +m / 60;
}

export function shiftWindows(s: Shift): [number, number][] {
  const a = hoursOf(s.start);
  const length = (((hoursOf(s.end) - a) % 24) + 24) % 24 || 24;
  const b = a + length;
  const brk = s.break_minutes / 60;
  if (brk <= 0) return [[a, b]];
  if (brk >= length - 1e-9) return [];
  const bs = s.break_start === null ? a + (length - brk) / 2 : a + ((((hoursOf(s.break_start) - a) % 24) + 24) % 24);
  return ([[a, bs], [bs + brk, b]] as [number, number][]).filter(([x, y]) => y > x + 1e-9);
}

/** Merge overlapping or touching [start, end) hour intervals. */
export function mergeIntervals(wins: [number, number][]): [number, number][] {
  const sorted = [...wins].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [a, b] of sorted) {
    if (b <= a + 1e-9) continue;
    const last = merged[merged.length - 1];
    if (last && a <= last[1] + 1e-9) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

export function dayCapacity(r: Resource, cal: WorkCalendar, d: Day, dayStart = 6): DayCapacity {
  const ch = r.capacity_changes.length ? changeOn(r, d) : null;
  const units = ch?.units ?? r.units;
  const eff = ch?.efficiency ?? r.efficiency;
  const make = (windows: [number, number][], u: number): DayCapacity => {
    const clock = windows.reduce((s, [a, b]) => s + (b - a), 0);
    return { windows, units: u, efficiency: eff, clockHours: clock, productiveHours: clock * eff * u };
  };
  if (!cal.isWorkday(d) || units <= 0) return make([], Math.max(units, 0));
  let shifts = ch?.shifts ?? r.shifts;
  let span = r.shifts_per_day * r.hours_per_shift;
  if (ch && ch.shifts === null && ch.shifts_per_day !== null) {
    shifts = [];
    span = ch.shifts_per_day * r.hours_per_shift;
  }
  const wd = weekday(d);
  const wins: [number, number][] = shifts.length
    ? shifts.filter((s) => !s.weekdays?.length || s.weekdays.includes(wd)).flatMap(shiftWindows)
    : [[dayStart, dayStart + span]];
  return make(mergeIntervals(wins), units);
}

/** Productive hours of all units in [start, end). */
export function hoursBetween(r: Resource, cal: WorkCalendar, start: Day, end: Day, dayStart = 6): number {
  let tot = 0;
  for (let d = start; d < end; d++) tot += dayCapacity(r, cal, d, dayStart).productiveHours;
  return tot;
}

/** Overtime hours all units may add in [start, end). */
export function overtimeBetween(r: Resource, cal: WorkCalendar, start: Day, end: Day): number {
  let tot = 0;
  for (let d = start; d < end; d++) {
    const dc = dayCapacity(r, cal, d);
    if (dc.windows.length) tot += r.overtime_hours_per_day * dc.units;
  }
  return tot;
}
