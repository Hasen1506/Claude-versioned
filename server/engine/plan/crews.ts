// What a step needs besides its machine: hours of a crew, and tools that are there. A crew's hours are counted by the day:
// what its runs ask for on one day is no more than its shifts have. Where the crew has no more, or a tool is away, the run
// stands still until the next day, as it does while its machine is closed.
import type { Data, Resource } from "./model.ts";
import { resourceCalendar } from "./leadtime.ts";
import { changeOn, dayCapacity, overtimeBetween, type Day } from "./time.ts";

const TINY = 1e-7, YEARS = 1100; // (days: a crew that has no hours for three years has none)

/** A machine's working time (see Hours). */
interface Clock {
  by(hr: number, ot?: number): number;
  done(hr: number, work: number, ot?: number): number | null;
  back(hr: number, work: number): number | null;
  open(hr: number, ot?: number): number | null;
}
/** `per`: the crew's hours for each hour of the machine's. */
export interface Asks { crews: { id: string; per: number }[]; tools: string[] }
/** The work of a run on each day, counted from the start of the plan. */
export type Days = [day: number, work: number][];

/** The work a machine does between two hours, day by day. */
export function byDay(clock: Clock, from: number, to: number, ot: number, turn: number): Days {
  const out: Days = [], end = clock.by(to, ot);
  let was = clock.by(from, ot);
  for (let d = Math.max(0, Math.floor((from - turn + 1e-6) / 24)); was < end - TINY; d++) {
    const now = Math.min(end, clock.by((d + 1) * 24 + turn, ot));
    if (now - was > TINY) out.push([d, now - was]);
    was = now;
  }
  return out;
}

/** The share of a run that is done by an hour, `days` its work from `from` on. */
export function doneBy(clock: Clock, days: Days, from: number, at: number, ot: number, turn: number): number {
  let all = 0, done = 0;
  for (const [d, h] of days) {
    const begin = Math.max(from, d * 24 + turn);
    all += h;
    if (at > begin) done += at >= (d + 1) * 24 + turn ? h : Math.min(h, clock.by(at, ot) - clock.by(begin, ot));
  }
  return all > 1e-9 ? Math.min(1, done / all) : 1;
}

/** What each crew has a day, and how many of each tool there are. */
export class Shifts {
  readonly turn: number;
  private ds: Data;
  private origin: Day;
  private had = new Map<string, [number, number][]>();
  private away = new Map<string, boolean[]>();
  private named: Set<string>;
  constructor(ds: Data, origin: Day, turn: number) {
    this.ds = ds;
    this.origin = origin;
    this.turn = turn;
    this.named = new Set(ds.production_sources.flatMap((p) => p.operations.flatMap((op) => (op.labor_resource && op.labor_hours_per_unit > 0 ? [op.labor_resource] : []))));
  }
  /** Null: nothing but the machine limits it. */
  asks(resource: string, crew: string | null, crewHours: number, work: number, tools: string[]): Asks | null {
    const finite = (id: string | null) => id !== null && !!this.ds.resourceById.get(id)?.finite, crews: Asks["crews"] = [];
    if (crewHours > TINY && work > TINY && finite(crew)) crews.push({ id: crew!, per: crewHours / work });
    if (resource !== crew && this.named.has(resource) && finite(resource)) crews.push({ id: resource, per: 1 }); // the crew is the machine here, and helps out elsewhere
    const some = tools.filter((t) => { const r = this.ds.resourceById.get(t)!; return r.calendar || r.capacity_changes.length; });
    return crews.length || some.length ? { crews, tools: some } : null;
  }
  /** A crew's hours on a day: in its shifts, and with overtime. */
  hours(id: string, d: number): [number, number] {
    const all = this.had.get(id) ?? this.had.set(id, []).get(id)!;
    for (let k = all.length; k <= d; k++) {
      const r = this.ds.resourceById.get(id)!, cal = resourceCalendar(this.ds, id), on = this.origin + k, own = dayCapacity(r, cal, on, this.ds.day_start_hour).productiveHours;
      all.push([own, own + overtimeBetween(r, cal, on, on + 1)]);
    }
    return all[d];
  }
  /** A tool in repair, lent or on a day off. */
  isAway(id: string, d: number): boolean {
    const all = this.away.get(id) ?? this.away.set(id, []).get(id)!;
    for (let k = all.length; k <= d; k++) {
      const r: Resource = this.ds.resourceById.get(id)!, ch = changeOn(r, this.origin + k);
      all.push(ch?.units === 0 || ch?.shifts?.length === 0 || ch?.shifts_per_day === 0 || (!!r.calendar && !resourceCalendar(this.ds, id).isWorkday(this.origin + k)));
    }
    return all[d];
  }
  /** How many of a tool there are all the time from one hour to another, the days it is away left out. */
  units(id: string, from: number, to: number): number {
    const r = this.ds.resourceById.get(id);
    let least = Infinity;
    if (r?.capacity_changes.length) for (let d = this.dayOf(from); d * 24 + this.turn < to - 1e-6; d++) if (!this.isAway(id, d)) least = Math.min(least, changeOn(r, this.origin + d)?.units ?? r.units);
    return Math.max(1, Math.round(least < Infinity ? least : r?.units ?? 1));
  }
  dayOf = (hr: number) => Math.max(0, Math.floor((hr - this.turn + 1e-6) / 24));
}

/** The hours of the crews that are taken. */
export class Crews {
  readonly shifts: Shifts;
  private used = new Map<string, Map<number, number>>();
  constructor(shifts: Shifts) {
    this.shifts = shifts;
  }
  /** The most work a run can do on a day. */
  private most(asks: Asks, d: number, ot: number): number {
    if (asks.tools.some((t) => this.shifts.isAway(t, d))) return 0;
    let most = Infinity;
    for (const { id, per } of asks.crews) most = Math.min(most, (this.shifts.hours(id, d)[d * 24 + this.shifts.turn < ot ? 1 : 0] - (this.used.get(id)?.get(d) ?? 0)) / per);
    return most > 0.01 ? most : 0;
  }
  take(asks: Asks, days: Days, sign = 1): void {
    for (const { id, per } of asks.crews) {
      const on = this.used.get(id) ?? this.used.set(id, new Map()).get(id)!;
      for (const [d, h] of days) on.set(d, (on.get(d) ?? 0) + sign * h * per);
    }
  }
  /** The work begun at `hr` or as soon after it as there is a crew: when it begins, when it is done and the overtime in it. `end` is Infinity when
   *  it isn't done by `until`. Null: never. */
  from(clock: Clock, hr: number, work: number, asks: Asks, ot: number, until = Infinity): { start: number; end: number; days: Days; ot: number } | null {
    const days: Days = [], { turn } = this.shifts, first = this.shifts.dayOf(hr);
    let left = work, at = hr, start = hr, over = 0;
    for (let d = first; d < first + YEARS; d++) {
      if (at >= until) return { start, end: Infinity, days, ot: over };
      const to = (d + 1) * 24 + turn, n = Math.min(clock.by(to, ot) - clock.by(at, ot), left, this.most(asks, d, ot));
      if (n > TINY) {
        if (!days.length) start = clock.open(at, ot) ?? at;
        days.push([d, n]);
        if (ot) over += Math.max(0, n - (clock.by(to) - clock.by(at)));
        if ((left -= n) <= TINY) return { start, end: clock.done(at, n, ot)!, days, ot: over };
      }
      at = Math.max(at, to);
    }
    return null;
  }
  /** The latest it can begin to be done by `hr`. Null: not in the time that is left. */
  before(clock: Clock, hr: number, work: number, asks: Asks): { start: number; days: Days } | null {
    const days: Days = [], { turn } = this.shifts;
    let left = work, at = hr;
    for (let d = this.shifts.dayOf(hr - 2e-6); d >= 0; d--) {
      const from = d * 24 + turn, n = Math.min(clock.by(at) - clock.by(from), left, this.most(asks, d, 0));
      if (n > TINY) {
        days.push([d, n]);
        if ((left -= n) <= TINY) return { start: clock.back(at, n)!, days };
      }
      at = Math.min(at, from);
    }
    return null;
  }
}
