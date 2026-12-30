// The working hours of a machine's units, and where a run still fits between those that are there already.
// Hours count from the start of the planning day 0. They are read day by day as far as somebody asks.
import { Crews, Shifts, type Asks, type Days } from "./crews.ts";
import type { Data, Resource } from "./model.ts";
import { resourceCalendar } from "./leadtime.ts";
import { dayCapacity, type Day } from "./time.ts";

const DAYS = 7300; // a machine with no hours in twenty years has none
const TINY = 1e-7;
const TOOL_EPS = 1e-6;

/** Earliest time >= `start` at which `[start, end)` fits alongside `intervals` without simultaneous occupancy exceeding `units` (`O(k log k)` sweep-line). */
export function earliestToolSlot(
  intervals: readonly { start: number; end: number }[],
  start: number,
  end: number,
  units: number,
  ignore?: object | null,
): number {
  const cap = Math.max(1, Math.round(units));
  let occ = 0;
  const events: [number, 1 | -1][] = [];
  for (const x of intervals) {
    if (x === ignore || x.start >= end - TOOL_EPS || x.end <= start + TOOL_EPS) continue;
    if (x.start <= start + TOOL_EPS) occ += 1;
    else events.push([x.start, 1]);
    events.push([x.end, -1]);
  }
  if (occ < cap && events.length === 0) return start;
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]); // -1 before +1 so touching [a,b),[b,c) do not overlap
  let blocked = occ >= cap;
  let i = 0;
  while (i < events.length) {
    const t = events[i][0];
    if (!blocked && t >= end - TOOL_EPS) break;
    while (i < events.length && events[i][0] <= t + TOOL_EPS) {
      occ += events[i][1];
      i += 1;
    }
    if (blocked) {
      if (occ < cap) return t;
    } else if (occ >= cap) {
      blocked = true;
    }
  }
  return blocked && events.length ? events[events.length - 1][0] : start;
}

/** One unit's hours: windows with the work done in them, regular and with overtime. */
export class Hours {
  private from: number[] = [];
  private to: number[] = [];
  private late: number[] = []; // the end with overtime
  private rate: number[] = [];
  private cum: number[] = [0];
  private cumLate: number[] = [0];
  private days = 0;
  private ds: Data;
  private r: Resource;
  private unit: number;
  private origin: Day;
  constructor(ds: Data, r: Resource, unit: number, origin: Day) {
    this.ds = ds;
    this.r = r;
    this.unit = unit;
    this.origin = origin;
  }

  private more(): boolean {
    if (this.days >= DAYS) return false;
    const cal = resourceCalendar(this.ds, this.r.id), hour = this.ds.day_start_hour, extra = Math.max(0, this.r.overtime_hours_per_day);
    for (const until = this.days + 60; this.days < until; this.days++) {
      const d = this.days, day = dayCapacity(this.r, cal, this.origin + d, hour), n = day.windows.length;
      if (Math.round(day.units) <= this.unit || day.efficiency <= 0) continue;
      day.windows.forEach(([a, b], i) => {
        const k = this.from.length - 1, start = Math.max(d * 24 + a, k >= 0 ? this.to[k] : 0), end = d * 24 + b;
        if (k >= 0 && this.late[k] > start) this.setLate(k, Math.max(this.to[k], start));
        if (end <= start + 1e-9) return;
        this.from.push(start);
        this.to.push(end);
        this.late.push(end);
        this.rate.push(day.efficiency);
        this.cum.push(this.cum[k + 1] + (end - start) * this.rate[k + 1]);
        this.cumLate.push(0);
        this.setLate(k + 1, i === n - 1 ? end + extra : end);
      });
    }
    return true;
  }
  private setLate(k: number, end: number): void {
    this.late[k] = end;
    this.cumLate[k + 1] = this.cumLate[k] + (end - this.from[k]) * this.rate[k];
  }
  /** The last window that starts by `hr`; -1 before the first. */
  private window(hr: number): number {
    while ((this.from.at(-1) ?? -1) <= hr && this.more());
    let lo = 0, hi = this.from.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.from[mid] <= hr) lo = mid + 1; else hi = mid;
    }
    return lo - 1;
  }
  /** How many windows run into overtime when it is worked until `ot` (0: none). */
  private longer = (ot: number) => (ot <= 0 ? 0 : ot === Infinity ? Infinity : this.window(ot - TINY) + 1);
  private till = (k: number, m: number) => (k < m ? this.late : this.to)[k];
  /** The work done in the first `n` windows, the first `m` of them with overtime. */
  private sum = (n: number, m: number) => (n <= m ? this.cumLate[n] : this.cumLate[m] + this.cum[n] - this.cum[m]);
  /** The work it could have done by `hr`. */
  by(hr: number, ot = 0): number {
    const k = this.window(hr), m = this.longer(ot);
    return k < 0 ? 0 : this.sum(k, m) + (Math.min(hr, this.till(k, m)) - this.from[k]) * this.rate[k];
  }
  /** The first hour from `hr` on that it works; null: never. */
  open(hr: number, ot = 0): number | null {
    let k = this.window(hr);
    if (k >= 0 && hr < this.till(k, this.longer(ot)) - TINY) return hr;
    if (++k >= this.from.length) return null;
    return this.from[k];
  }
  private at(work: number, ot: number, last: boolean): number | null {
    const m = this.longer(ot);
    while (this.sum(this.from.length, m) <= work + TINY && this.more());
    let lo = 0, hi = this.from.length; // the first window that ends with at least that much done, or more than that
    while (lo < hi) {
      const mid = (lo + hi) >> 1, done = this.sum(mid + 1, m);
      if (last ? done > work + TINY : done >= work - TINY) hi = mid; else lo = mid + 1;
    }
    return lo >= this.from.length ? null : this.from[lo] + Math.max(0, work - this.sum(lo, m)) / this.rate[lo];
  }
  /** When `work` hours begun at `hr` are done. */
  done(hr: number, work: number, ot = 0): number | null {
    return work <= TINY ? hr : this.at(this.by(hr, ot) + work, ot, false);
  }
  /** The latest hour to begin `work` hours that have to be done by `hr`; null when there are not that many before it. */
  back(hr: number, work: number): number | null {
    const left = this.by(hr) - work;
    return left < -TINY ? null : work <= TINY ? hr : this.at(Math.max(0, left), 0, true);
  }
}

/** A run on a unit: `start` to `run` is its changeover. */
export interface Block { start: number; run: number; end: number; setup: number; usual: number; product: string; group: string; order: string; ot: number; tools?: string[] }
export interface Slot { resource: string; unit: number; start: number; run: number; end: number; setup: number; ot: number; until: number; asks?: Asks; days?: Days }

/** What a step asks for: hours on one of these machines, the changeover before them, its crew's hours and its tools. */
interface Job { on: string[]; work: number; setup: number; tools: string[]; labor: string | null; labor_hours: number }

/** A unit of a machine with its runs. `free`: the work that fits before each, null until somebody asks; `gaps`: the runs with any. */
interface Unit { hours: Hours; blocks: Block[]; free: (number | null)[]; gaps: number[] | null }

/** Every machine with the runs on it. */
export class Machines {
  private units = new Map<string, Unit[]>();
  private changes: Map<string, number>;
  private toolUse = new Map<string, { start: number; end: number }[]>(); // a run's own times: they move with its changeover
  private booked = new WeakMap<Slot, Block>();
  private ds: Data;
  private origin: Day;
  readonly crews: Crews;
  constructor(ds: Data, origin: Day, turn: number) {
    this.ds = ds;
    this.origin = origin;
    this.crews = new Crews(new Shifts(ds, origin, turn));
    this.changes = new Map((ds.changeovers ?? []).map((c) => [`${c.resource}|${c.from_group}|${c.to_group}`, Math.max(0, c.hours)]));
  }
  unitsOf(resource: string) {
    let u = this.units.get(resource);
    if (!u) {
      const r = this.ds.resourceById.get(resource)!, most = Math.max(1, Math.round(r.units), ...r.capacity_changes.map((c) => Math.round(c.units ?? 0)));
      this.units.set(resource, (u = Array.from({ length: most }, (_, n) => ({ hours: new Hours(this.ds, r, n, this.origin), blocks: [], free: [], gaps: null }))));
    }
    return u;
  }
  hours(resource: string, unit: number): Hours {
    return this.unitsOf(resource)[unit].hours;
  }
  /** Hours to change over from what ran before. */
  private setup(resource: string, before: Block | undefined, usual: number, product: string, group: string): number {
    if (!before) return usual;
    if (before.product === product) return 0;
    const own = this.changes.get(`${resource}|${before.group}|${group}`) ?? this.changes.get(`|${before.group}|${group}`);
    if (own !== undefined) return own;
    return before.group === group ? usual * this.ds.minor_setup_factor : usual;
  }
  limited = (resource: string) => this.ds.resourceById.get(resource)!.finite;

  /** The first place for a run from `from` on: on its machine or one it may use instead, wherever it is done first; `only`: on that unit of it. */
  first({ on, work, setup: usual, tools, labor, labor_hours }: Job, from: number, product: string, group: string, ot = 0, only: number | null = null): Slot | null {
    let best: Slot | null = null;
    for (const resource of on) for (const [unit, u] of this.unitsOf(resource).entries()) {
      if (only !== null && unit !== only && only < this.unitsOf(resource).length) continue;
      const slot = this.place(resource, unit, u, from, work, usual, product, group, tools, this.crews.shifts.asks(resource, labor, labor_hours, work, tools), ot, best?.end ?? Infinity);
      if (slot && (!best || slot.end < best.end - TINY || (slot.end < best.end + TINY && slot.setup < best.setup - TINY))) best = slot;
      if (!this.limited(resource)) break; // no queue: its units are all alike
    }
    return best;
  }
  /** The work that fits between a run and the one before it. */
  private free = ({ hours, blocks, free }: Unit, i: number): number => (free[i] ??= hours.by(blocks[i].run) - hours.by(blocks[i - 1].end));
  /** The first run from the `i`th on with that much room before it, or the end of the last one: a full machine has hundreds of runs with none. */
  private nextGap(u: Unit, i: number, work: number): number {
    const gaps = (u.gaps ??= u.blocks.flatMap((_, k) => (k > 0 && this.free(u, k) > TINY ? [k] : [])));
    let lo = 0, hi = gaps.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (gaps[mid] < i) lo = mid + 1; else hi = mid; }
    while (lo < gaps.length && this.free(u, gaps[lo]) < work) lo++;
    return gaps[lo] ?? u.blocks.length;
  }
  private place(resource: string, unit: number, u: Unit, from: number, work: number, usual: number, product: string, group: string,
    tools: string[], asks: Asks | null, ot: number, before: number): Slot | null {
    const queue = this.limited(resource), { hours, blocks } = u;
    let i = 0;
    if (queue) for (let hi = blocks.length; i < hi;) {
      const mid = (i + hi) >> 1;
      if (blocks[mid].end <= from + TINY) i = mid + 1; else hi = mid;
    }
    for (let at = from; at < before;) {
      const last = queue ? blocks[i - 1] : undefined, next = queue ? blocks[i] : undefined;
      at = Math.max(at, last?.end ?? 0);
      if (next && last && ot <= 0 && at <= last.end && this.free(u, i) < work - TINY) { i = this.nextGap(u, i + 1, work - TINY); continue; }
      if (next && hours.by(next.run, ot) - hours.by(at, ot) < work - TINY) { i++; continue; }
      const setup = queue ? this.setup(resource, last, usual, product, group) : usual;
      let start = hours.open(at, ot), run = start === null ? null : hours.done(start, setup, ot);
      const crewed = asks && run !== null ? this.crews.from(hours, run, work, asks, ot, next?.run) : null, end = run === null ? null : asks ? crewed?.end ?? null : hours.done(run, work, ot);
      if (end === null) return null;
      if (!Number.isFinite(end)) {
        if (next) { i++; continue; }
        return null;
      }
      if (crewed && crewed.start > run! + TINY) (run = crewed.start, start = setup > TINY ? Math.max(start!, hours.back(run, setup) ?? start!) : run); // it isn't made ready days before the crew comes
      if (next && !this.fits(resource, hours, end, next, product, group)) { i++; continue; }
      const busy = tools.length ? this.toolsFree(tools, start!, end) : 0;
      if (busy > start! + TINY) {
        at = busy;
        while (queue && blocks[i] && blocks[i].end <= at + TINY) i++;
        continue;
      }
      return { resource, unit, start: start!, run: run!, end, setup, ot: !ot ? 0 : crewed ? crewed.ot + Math.max(0, setup - (hours.by(run!) - hours.by(start!))) : Math.max(0, setup + work - (hours.by(end) - hours.by(start!))), until: ot,
        ...(asks ? { asks, days: crewed!.days } : {}) };
    }
    return null;
  }
  /** Is there time for the next run's changeover after this one? */
  private fits(resource: string, hours: Hours, end: number, next: Block, product: string, group: string): boolean {
    const need = this.setup(resource, { product, group } as Block, next.usual, next.product, next.group);
    const ready = hours.done(end, need); // (a machine may be made ready before the parts are there, the work itself waits for them)
    if (ready === null || ready > next.run + 1e-6) return false;
    // a longer changeover begins sooner: its tools have to be free then too
    const start = this.readyFrom(hours, end, next.run, need);
    return !next.tools?.length || start >= next.start - 1e-6 || this.toolsFree(next.tools, start, next.start, next) <= start + 1e-6;
  }
  /** When all the tools are free for that long; the start itself when they are. */
  private toolsFree(tools: string[], start: number, end: number, but: Block | null = null): number {
    let free = start;
    for (const t of tools) {
      const units = this.crews.shifts.units(t, start, end);
      const next = earliestToolSlot(this.toolUse.get(t) ?? [], start, end, units, but);
      if (next > free) free = next;
    }
    return free;
  }
  book(slot: Slot, usual: number, product: string, group: string, order: string, tools: string[]): void {
    const block: Block = Object.assign(slot, { usual, product, group, order, tools });
    this.booked.set(slot, block);
    for (const t of tools) (this.toolUse.get(t) ?? this.toolUse.set(t, []).get(t)!).push(slot);
    if (slot.asks) this.crews.take(slot.asks, slot.days!);
    if (!this.limited(slot.resource)) return;
    const unit = this.unitsOf(slot.resource)[slot.unit], { hours, blocks } = unit;
    let i = blocks.length;
    while (i > 0 && blocks[i - 1].start >= slot.start) i--;
    blocks.splice(i, 0, block);
    unit.free.splice(i, 1, null, null);
    unit.gaps = null;
    this.changeover(slot.resource, hours, blocks, i + 1);
  }
  /** Give a run's hours back. */
  unbook(slot: Slot, tools: string[]): void {
    const block = this.booked.get(slot);
    if (!block) return;
    this.booked.delete(slot);
    for (const t of tools) {
      const use = this.toolUse.get(t);
      const ti = use ? use.indexOf(slot) : -1;
      if (ti >= 0) use!.splice(ti, 1);
    }
    if (slot.asks && slot.days) this.crews.take(slot.asks, slot.days, -1);
    if (!this.limited(slot.resource)) return;
    const unit = this.unitsOf(slot.resource)[slot.unit], { hours, blocks } = unit, i = blocks.indexOf(block);
    if (i < 0) return;
    blocks.splice(i, 1);
    unit.free.splice(i, 2, null);
    unit.gaps = null;
    this.changeover(slot.resource, hours, blocks, i);
  }
  /** Remembers the changeovers that move from now on. What it returns puts them back as they were, once the same runs are there again. */
  keep(): () => void {
    const had: [Block, number, number][] = (this.moved = []);
    return () => { for (const [b, start, setup] of had.reverse()) Object.assign(b, { start, setup }); this.moved = null; };
  }
  private moved: [Block, number, number][] | null = null;
  /** The changeover of a run after another one came or went before it. */
  private changeover(resource: string, hours: Hours, blocks: Block[], i: number): void {
    const next = blocks[i], before = blocks[i - 1];
    if (!next) return;
    this.moved?.push([next, next.start, next.setup]);
    next.setup = this.setup(resource, before, next.usual, next.product, next.group);
    next.start = this.readyFrom(hours, before?.end ?? 0, next.run, next.setup);
  }
  private readyFrom(hours: Hours, before: number, run: number, setup: number): number {
    return setup <= TINY ? run : Math.max(before, hours.back(run, setup) ?? before);
  }
}
