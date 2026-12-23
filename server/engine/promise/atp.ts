// Cumulative ATP with look-ahead (S/4 guide §7.1). Port of scp/promise/atp.py.
//
// Day i is origin + i. cum(i) = sum of inflows (<= i) less outflows (<= i). What a new requirement can take on day i
// without breaking an earlier promise later on is ATP(i) = min cum(j) for i <= j < H, where H is the end of the checked
// window: the replenishment lead time when confirmation beyond it is unconditional, else the whole horizon.
//
// Supply that expires can't be summed like that: what is not taken by its last day is gone. For a place with such supply
// the days are played through instead. What has no expiry date leaves first, then what expires first, as goods issues do.

export const EPS = 1e-6;

export class AtpSeries {
  readonly days: number;
  readonly rltDay: number | null; // first day that is unconditional (null = never)
  inflow: number[];
  outflow: number[];
  private lots: { day: number; last: number; qty: number }[] = []; // the part of the inflow that expires
  private cached: number[] | null = null;
  private cachedAll: number[] | null = null;

  constructor(days: number, rltDay: number | null = null) {
    this.days = days;
    this.inflow = new Array<number>(days).fill(0);
    this.outflow = new Array<number>(days).fill(0);
    this.rltDay = rltDay;
  }

  private i(day: number): number {
    return Math.min(Math.max(day, 0), this.days - 1);
  }

  /** `last` is the last day this supply can be used (none = it keeps). */
  addIn(day: number, qty: number, last: number | null = null): void {
    this.inflow[this.i(day)] += qty;
    if (last !== null && last < this.days - 1 && qty > EPS) this.lots.push({ day: this.i(day), last, qty });
    this.changed();
  }

  private changed(): void {
    this.cached = this.cachedAll = null;
  }

  addOut(day: number, qty: number): void {
    this.outflow[this.i(day)] += qty;
    this.changed();
  }

  snapshot(): [number[], number[]] {
    return [this.inflow.slice(), this.outflow.slice()];
  }

  restore(snap: [number[], number[]]): void {
    this.inflow = snap[0].slice();
    this.outflow = snap[1].slice();
    this.changed();
  }

  get horizon(): number {
    return this.rltDay ?? this.days;
  }

  /** The days on which anything comes in, goes out or expires. */
  private eventDays(): number[] {
    const at = new Set([0]);
    for (let i = 0; i < this.days; i++) if (this.inflow[i] || this.outflow[i]) at.add(i);
    for (const l of this.lots) at.add(l.last + 1);
    return [...at].filter((d) => d < this.days).sort((a, b) => a - b);
  }

  /** The days played through with `extra` more taken on day `on`: what is there less what is owed after each event day,
   *  what has expired unused so far, and the most that is owed on a day from `on` up to `until`. */
  private play(events: number[], on = -1, extra = 0, until = this.days): { net: number[]; gone: number[]; owed: number } {
    let pool: { last: number; qty: number; first: boolean }[] = [];
    let backlog = 0, wasted = 0, owed = 0;
    const net: number[] = [], gone: number[] = [];
    const keeps = this.inflow.slice();
    for (const l of this.lots) keeps[l.day] -= l.qty;
    for (const d of events) {
      for (const p of pool) if (p.last < d) wasted += p.qty;
      pool = pool.filter((p) => p.last >= d);
      if (keeps[d] > EPS) pool.push({ last: Infinity, qty: keeps[d], first: d === 0 });
      for (const l of this.lots) if (l.day === d) (l.last >= d ? pool.push({ last: l.last, qty: l.qty, first: false }) : (wasted += l.qty));
      if (this.outflow[d] < 0) pool.push({ last: Infinity, qty: -this.outflow[d], first: false });
      pool.sort((a, b) => +b.first - +a.first || a.last - b.last);
      backlog += Math.max(0, this.outflow[d]) + (d === on ? extra : 0);
      for (const p of pool) {
        const take = Math.min(p.qty, backlog);
        p.qty -= take;
        backlog -= take;
      }
      pool = pool.filter((p) => p.qty > 1e-9);
      if (d >= on && d < until) owed = Math.max(owed, backlog);
      net.push(pool.reduce((s, p) => s + p.qty, 0) - backlog);
      gone.push(wasted);
    }
    return { net, gone, owed };
  }

  /** The value of each event day held until the next. */
  private spread(events: number[], values: number[]): number[] {
    const out = new Array<number>(this.days).fill(0);
    events.forEach((d, k) => out.fill(values[k], d, events[k + 1] ?? this.days));
    return out;
  }

  /** What could still be taken on each day up to `until` without leaving a later promise short. */
  private takable(until: number): number[] {
    const events = this.eventDays(), base = this.play(events).net;
    return this.spread(events, events.map((d, k) => {
      if (d >= until) return Infinity;
      let x = Math.max(0, base[k]);
      // each unit owed later is at most one unit too many taken here, so this comes down to the answer from above
      for (let n = 0; n < 1000 && x > 0; n++) {
        const { owed } = this.play(events, d, x, until);
        if (owed <= EPS) return x;
        x -= owed;
      }
      return 0;
    })).map((v, i) => (i >= until ? Infinity : v));
  }

  /** What has expired unused by `day`, with everything promised so far taken. */
  expiredBy(day: number): number {
    if (!this.lots.length) return 0;
    const events = this.eventDays();
    return this.spread(events, this.play(events).gone)[this.i(day)];
  }

  cum(): number[] {
    if (this.lots.length) {
      const events = this.eventDays();
      return this.spread(events, this.play(events).net);
    }
    let c = 0;
    return this.inflow.map((a, i) => (c += a - this.outflow[i]));
  }

  atp(): number[] {
    if (this.cached === null && this.lots.length) this.cached = this.takable(Math.min(this.horizon, this.days));
    if (this.cached === null) {
      const c = this.cum();
      const out = new Array<number>(this.days).fill(Infinity);
      let run = Infinity;
      for (let j = Math.min(this.horizon, this.days) - 1; j >= 0; j--) {
        run = Math.min(run, c[j]);
        out[j] = run;
      }
      this.cached = out;
    }
    return this.cached;
  }

  /** What a new requirement can take on `day` (Infinity at or beyond the replenishment lead time). */
  available(day: number): number {
    if (day >= this.days) return this.rltDay !== null ? Infinity : 0;
    return Math.max(0, this.atp()[Math.max(day, 0)]);
  }

  unconditional(day: number): boolean {
    return this.rltDay !== null && day >= this.rltDay;
  }

  /** First day inside the checked window where promises exceed supply, and by how much. */
  shortage(): [number, number] | null {
    const c = this.cum();
    const h = Math.min(this.horizon, this.days);
    for (let j = 0; j < h; j++) {
      if (c[j] < -EPS) {
        let low = c[j];
        for (let k = j + 1; k < h; k++) low = Math.min(low, c[k]);
        return [j, -low];
      }
    }
    return null;
  }

  /** First day >= start on which `qty` of real supply can be taken. */
  firstFirm(qty: number, start = 0): number | null {
    if (this.lots.length) {
      this.cachedAll ??= this.takable(this.days);
      const i = this.cachedAll.findIndex((v, k) => k >= Math.max(start, 0) && v >= qty - EPS);
      return i < 0 ? null : i;
    }
    const c = this.cum();
    const suffix = new Array<number>(this.days + 1);
    suffix[this.days] = Infinity;
    for (let j = this.days - 1; j >= 0; j--) suffix[j] = Math.min(suffix[j + 1], c[j]);
    for (let i = Math.max(start, 0); i < this.days; i++) if (suffix[i] >= qty - EPS) return i;
    return null;
  }
}
