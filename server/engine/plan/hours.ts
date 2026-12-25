// The working hours of a machine's units, and where a run still fits between those that are there already.
// Hours count from the start of the planning day 0. They are read day by day as far as somebody asks.
import type { Data, Resource } from "./model.ts";
import { resourceCalendar } from "./leadtime.ts";
import { dayCapacity, type Day } from "./time.ts";

const DAYS = 7300; // a machine with no hours in twenty years has none
const TINY = 1e-7;

/** One unit's hours: windows with the work done in them, regular and with overtime. */
class Hours {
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
      if (Math.round(day.units) <= this.unit) continue;
      day.windows.forEach(([a, b], i) => {
        const k = this.from.length - 1, start = Math.max(d * 24 + a, k >= 0 ? this.to[k] : 0), end = d * 24 + b;
        if (k >= 0 && this.late[k] > start) this.setLate(k, Math.max(this.to[k], start));
        if (end <= start + 1e-9) return;
        this.from.push(start);
        this.to.push(end);
        this.late.push(end);
        this.rate.push(Math.max(0.1, day.efficiency));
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
export interface Block { start: number; run: number; end: number; setup: number; usual: number; product: string; group: string; order: string; ot: number }
export interface Slot { resource: string; unit: number; start: number; run: number; end: number; setup: number; ot: number; until: number }

/** Every machine with the runs on it. */
export class Machines {
  private units = new Map<string, { hours: Hours; blocks: Block[] }[]>();
  private changes: Map<string, number>;
  private toolUse = new Map<string, [number, number][]>();
  private ds: Data;
  private origin: Day;
  constructor(ds: Data, origin: Day) {
    this.ds = ds;
    this.origin = origin;
    this.changes = new Map((ds.changeovers ?? []).map((c) => [`${c.resource}|${c.from_group}|${c.to_group}`, Math.max(0, c.hours)]));
  }
  unitsOf(resource: string) {
    let u = this.units.get(resource);
    if (!u) {
      const r = this.ds.resourceById.get(resource)!, most = Math.max(1, Math.round(r.units), ...r.capacity_changes.map((c) => Math.round(c.units ?? 0)));
      this.units.set(resource, (u = Array.from({ length: most }, (_, n) => ({ hours: new Hours(this.ds, r, n, this.origin), blocks: [] }))));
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

  /** The first place for a run from `from` on: on its machine or one it may use instead, wherever it is done first. */
  first(on: string[], from: number, work: number, usual: number, product: string, group: string, tools: string[], ot = 0): Slot | null {
    let best: Slot | null = null;
    for (const resource of on) for (const [unit, { hours, blocks }] of this.unitsOf(resource).entries()) {
      const slot = this.place(resource, unit, hours, blocks, from, work, usual, product, group, tools, ot, best?.end ?? Infinity);
      if (slot && (!best || slot.end < best.end - TINY || (slot.end < best.end + TINY && slot.setup < best.setup - TINY))) best = slot;
      if (!this.limited(resource)) break; // no queue: its units are all alike
    }
    return best;
  }
  private place(resource: string, unit: number, hours: Hours, blocks: Block[], from: number, work: number, usual: number, product: string, group: string,
    tools: string[], ot: number, before: number): Slot | null {
    const queue = this.limited(resource);
    let i = 0;
    if (queue) for (let hi = blocks.length; i < hi;) {
      const mid = (i + hi) >> 1;
      if (blocks[mid].end <= from + TINY) i = mid + 1; else hi = mid;
    }
    for (let at = from; at < before;) {
      const last = queue ? blocks[i - 1] : undefined, next = queue ? blocks[i] : undefined;
      at = Math.max(at, last?.end ?? 0);
      if (next && next.run - at < work / 2 - TINY) { i++; continue; } // (nothing runs at more than twice its speed)
      const setup = queue ? this.setup(resource, last, usual, product, group) : usual;
      const start = hours.open(at, ot), run = start === null ? null : hours.done(start, setup, ot), end = run === null ? null : hours.done(run, work, ot);
      if (end === null) return null;
      if (next && !this.fits(resource, hours, end, next, product, group)) { i++; continue; }
      const busy = tools.length ? this.toolsFree(tools, start!, end) : 0;
      if (busy > start! + TINY) {
        at = busy;
        while (queue && blocks[i] && blocks[i].end <= at + TINY) i++;
        continue;
      }
      return { resource, unit, start: start!, run: run!, end, setup, ot: ot ? Math.max(0, setup + work - (hours.by(end) - hours.by(start!))) : 0, until: ot };
    }
    return null;
  }
  /** Is there time for the next run's changeover after this one? */
  private fits(resource: string, hours: Hours, end: number, next: Block, product: string, group: string): boolean {
    const need = this.setup(resource, { product, group } as Block, next.usual, next.product, next.group);
    const ready = hours.done(end, need); // (a machine may be made ready before the parts are there, the work itself waits for them)
    return ready !== null && ready <= next.run + 1e-6;
  }
  /** When all the tools are free for that long; the start itself when they are. */
  private toolsFree(tools: string[], start: number, end: number): number {
    let free = start;
    for (const t of tools) {
      const units = Math.max(1, Math.round(this.ds.resourceById.get(t)?.units ?? 1));
      const clash = (this.toolUse.get(t) ?? []).filter(([a, b]) => a < end - 1e-6 && b > start + 1e-6).map((x) => x[1]).sort((a, b) => a - b);
      if (clash.length >= units) free = Math.max(free, clash[clash.length - units]);
    }
    return free;
  }
  book(slot: Slot, usual: number, product: string, group: string, order: string, tools: string[]): void {
    for (const t of tools) (this.toolUse.get(t) ?? this.toolUse.set(t, []).get(t)!).push([slot.start, slot.end]);
    if (!this.limited(slot.resource)) return;
    const { hours, blocks } = this.unitsOf(slot.resource)[slot.unit];
    let i = blocks.length;
    while (i > 0 && blocks[i - 1].start >= slot.start) i--;
    blocks.splice(i, 0, Object.assign(slot, { usual, product, group, order }));
    const next = blocks[i + 1];
    if (!next) return;
    next.setup = this.setup(slot.resource, blocks[i], next.usual, next.product, next.group);
    next.start = next.setup <= TINY ? next.run : Math.max(slot.end, hours.back(next.run, next.setup) ?? slot.end);
  }
}
