// Cumulative ATP with look-ahead (S/4 guide §7.1). Port of scp/promise/atp.py.
//
// Day i is origin + i. cum(i) = sum of inflows (<= i) less outflows (<= i). What a new requirement can take on day i
// without breaking an earlier promise later on is ATP(i) = min cum(j) for i <= j < H, where H is the end of the checked
// window: the replenishment lead time when confirmation beyond it is unconditional, else the whole horizon.
//
// Supply that expires can't be summed like that: what is not taken by its last day is gone. For a place with such supply
// the days are played through instead. What expires first leaves first, and what has no expiry date last, as goods issues do.

export const EPS = 1e-6;

export type AtpSnapshot = [
  number[],
  number[],
  Map<number, number[]>,
  number[],
  number[],
  { day: number; last: number; qty: number; during?: boolean }[],
];

export class AtpSeries {
  readonly days: number;
  readonly rltDay: number | null; // first day that is unconditional (null = never)
  inflow: number[];
  outflow: number[];
  private during: number[]; // the part of the inflow that is finished in the course of the day: a customer can fetch it, a truck leaves without it
  private shipped: number[]; // the part of the outflow that leaves by truck
  private lots: { day: number; last: number; qty: number; during?: boolean }[] = []; // the part of the inflow that expires
  /** What must stay good for some days after it leaves (goods on the way to who uses them), by those days; part of the outflow. */
  private longer = new Map<number, number[]>();
  private cached = new Map<number, number[]>();
  private cachedAll = new Map<number, number[]>();

  constructor(days: number, rltDay: number | null = null) {
    this.days = days;
    this.inflow = new Array<number>(days).fill(0);
    this.outflow = new Array<number>(days).fill(0);
    this.during = new Array<number>(days).fill(0);
    this.shipped = new Array<number>(days).fill(0);
    this.rltDay = rltDay;
  }

  private i(day: number): number {
    return Math.min(Math.max(day, 0), this.days - 1);
  }

  /** `last` is the last day this supply can be used (none = it keeps); `during`: it is there in the course of the day, not in the morning. */
  addIn(day: number, qty: number, last: number | null = null, during = false): void {
    this.inflow[this.i(day)] += qty;
    if (during) this.during[this.i(day)] += qty;
    if (last !== null && last < this.days - 1 && qty > EPS) this.lots.push({ day: this.i(day), last, qty, ...(during ? { during: true } : {}) });
    this.changed();
  }

  private changed(): void {
    this.cached.clear();
    this.cachedAll.clear();
  }

  /** Does any of this supply expire? Only then does it matter how long the goods are on the way. */
  get expires(): boolean {
    return this.lots.length > 0;
  }

  /** `keep`: days the goods still have to be good after they leave. */
  addOut(day: number, qty: number, keep = 0, ship = false): void {
    this.outflow[this.i(day)] += qty;
    if (ship) this.shipped[this.i(day)] += qty;
    if (keep > 0) {
      let v = this.longer.get(keep);
      if (!v) this.longer.set(keep, (v = new Array<number>(this.days).fill(0)));
      v[this.i(day)] += qty;
    }
    this.changed();
  }

  snapshot(): AtpSnapshot {
    return [
      this.inflow.slice(),
      this.outflow.slice(),
      new Map([...this.longer].map(([k, v]) => [k, v.slice()])),
      this.shipped.slice(),
      this.during.slice(),
      this.lots.map((l) => ({ ...l })),
    ];
  }

  restore(snap: AtpSnapshot): void {
    this.longer = new Map([...snap[2]].map(([k, v]) => [k, v.slice()]));
    this.inflow = snap[0].slice();
    this.outflow = snap[1].slice();
    this.shipped = snap[3].slice();
    this.during = snap[4].slice();
    this.lots = snap[5].map((l) => ({ ...l }));
    this.changed();
  }

  get horizon(): number {
    return this.rltDay ?? this.days;
  }

  /** The days on which anything comes in, goes out, expires or won't be good any more `keep` days later. */
  private eventDays(keep = 0): number[] {
    const at = new Set([0]);
    for (let i = 0; i < this.days; i++) if (this.inflow[i] || this.outflow[i]) at.add(i);
    for (const l of this.lots) at.add(l.last + 1).add(l.last + 1 - keep);
    return [...at].filter((d) => d >= 0 && d < this.days).sort((a, b) => a - b);
  }

  /** The days played through with `extra` more taken on day `on` that must be good `keep` days longer: what is there less what is
   *  owed after each event day, what has expired unused so far, and the most that is owed on a day from `on` up to `until`.
   *  When `morningAt` is given, also computes the stock present before that day's `during` supply finishes that stays good `keep` days longer. */
  private play(events: number[], on = -1, extra = 0, until = this.days, keep = 0, morningAt = -1): { net: number[]; gone: number[]; owed: number; morning: number } {
    let pool: { last: number; qty: number }[] = [];
    let wasted = 0, owed = 0, morning = 0;
    const backlog = new Map<number, number>(), kinds = [...new Set([0, keep, ...this.longer.keys()])].sort((a, b) => b - a);
    const net: number[] = [], gone: number[] = [];
    const keeps = this.inflow.slice();
    for (const l of this.lots) keeps[l.day] -= l.qty;
    for (const d of events) {
      for (const p of pool) if (p.last < d) wasted += p.qty;
      pool = pool.filter((p) => p.last >= d);
      if (d === morningAt) {
        const mPool = pool.map((p) => ({ ...p }));
        const duringLotQty = this.lots.reduce((s, l) => s + (l.day === d && l.during ? l.qty : 0), 0);
        const mKeep = keeps[d] - Math.max(0, this.during[d] - duringLotQty);
        if (mKeep > EPS) mPool.push({ last: Infinity, qty: mKeep });
        for (const l of this.lots) if (l.day === d && !l.during && l.last >= d) mPool.push({ last: l.last, qty: l.qty });
        if (this.outflow[d] < 0) mPool.push({ last: Infinity, qty: -this.outflow[d] });
        mPool.sort((a, b) => a.last - b.last);
        let absorb = Math.min(Math.max(0, this.outflow[d] - this.shipped[d]), this.during[d]);
        const mWantByKind = new Map<number, number>();
        for (const k of kinds) {
          const longer = k > 0 ? this.longer.get(k)?.[d] ?? 0 : Math.max(0, this.outflow[d]) - [...this.longer.values()].reduce((s, v) => s + Math.max(0, v[d]), 0);
          mWantByKind.set(k, Math.max(0, longer));
        }
        // Let supply finishing during day `d` cover non-shipped demand first (matching `mornings()`).
        for (const k of [...kinds].reverse()) {
          if (absorb <= EPS) break;
          const w = mWantByKind.get(k)!;
          const cut = Math.min(w, absorb);
          mWantByKind.set(k, w - cut);
          absorb -= cut;
        }
        for (const k of kinds) {
          let want = (backlog.get(k) ?? 0) + mWantByKind.get(k)!;
          for (const p of mPool) {
            if (want <= 0) break;
            if (p.last < d + k) continue;
            const take = Math.min(p.qty, want);
            p.qty -= take;
            want -= take;
          }
        }
        morning = mPool.reduce((s, p) => s + (p.last >= d + keep ? p.qty : 0), 0);
      }
      if (keeps[d] > EPS) pool.push({ last: Infinity, qty: keeps[d] });
      for (const l of this.lots) if (l.day === d) (l.last >= d ? pool.push({ last: l.last, qty: l.qty }) : (wasted += l.qty));
      if (this.outflow[d] < 0) pool.push({ last: Infinity, qty: -this.outflow[d] });
      pool.sort((a, b) => a.last - b.last);
      let short = 0;
      for (const k of kinds) { // what has to last longest first: it has the least to choose from
        const longer = k > 0 ? this.longer.get(k)?.[d] ?? 0 : Math.max(0, this.outflow[d]) - [...this.longer.values()].reduce((s, v) => s + Math.max(0, v[d]), 0);
        let want = (backlog.get(k) ?? 0) + Math.max(0, longer) + (d === on && k === keep ? extra : 0);
        for (const p of pool) {
          if (want <= 0) break;
          if (p.last < d + k) continue;
          const take = Math.min(p.qty, want);
          p.qty -= take;
          want -= take;
        }
        backlog.set(k, want);
        short += want;
      }
      pool = pool.filter((p) => p.qty > 1e-9);
      if (d >= on && d < until) owed = Math.max(owed, short);
      net.push(short > EPS ? -short : pool.reduce((s, p) => s + p.qty, 0) - short);
      gone.push(wasted);
    }
    return { net, gone, owed, morning };
  }

  /** The value of each event day held until the next. */
  private spread(events: number[], values: number[]): number[] {
    const out = new Array<number>(this.days).fill(0);
    events.forEach((d, k) => out.fill(values[k], d, events[k + 1] ?? this.days));
    return out;
  }

  /** What could still be taken on each day up to `until` without leaving a later promise short. */
  private takable(until: number, keep: number): number[] {
    const events = this.eventDays(keep), base = this.play(events).net;
    return this.spread(events, events.map((d, k) => {
      if (d >= until) return Infinity;
      let x = Math.max(0, base[k]);
      // each unit owed later is at most one unit too many taken here, so this comes down to the answer from above
      for (let n = 0; n < 1000 && x > 0; n++) {
        const { owed } = this.play(events, d, x, until, keep);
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

  /** What is left on the morning of each day on which goods are finished, once that day's trucks have gone: who takes goods sooner takes them from there. */
  private mornings(cum: number[]): number[] {
    return cum.map((c, d) => (this.during[d] > EPS ? c - Math.max(0, this.during[d] - Math.max(0, this.outflow[d] - this.shipped[d])) : Infinity));
  }

  atp(keep = 0): number[] {
    if (!this.lots.length) keep = 0;
    if (!this.cached.has(keep)) {
      const c = this.cum(), dawn = this.mornings(c), end = Math.min(this.horizon, this.days);
      const out = this.lots.length ? this.takable(end, keep) : new Array<number>(this.days).fill(Infinity);
      let run = Infinity, trucks = Infinity;
      for (let j = end - 1; j >= 0; j--) {
        run = Math.min(run, c[j]);
        out[j] = Math.min(this.lots.length ? out[j] : run, trucks);
        trucks = Math.min(trucks, dawn[j]);
      }
      this.cached.set(keep, out);
    }
    return this.cached.get(keep)!;
  }

  /** What a new requirement can take on `day` (Infinity at or beyond the replenishment lead time). */
  available(day: number, keep = 0): number {
    if (day >= this.days) return this.rltDay !== null ? Infinity : 0;
    return Math.max(0, this.atp(keep)[Math.max(day, 0)]);
  }

  /** The same for goods that leave by truck: what is finished in the course of the day goes the next one. */
  leaving(day: number, keep = 0): number {
    const d = this.i(day);
    if (this.unconditional(day) || day >= this.days || this.during[d] <= EPS) return this.available(day, keep);
    const avail = this.available(day, keep);
    const morn = this.lots.length ? this.play(this.eventDays(keep), -1, 0, this.days, keep, d).morning : this.mornings(this.cum())[d];
    return Math.max(0, Math.min(avail, morn));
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
  firstFirm(qty: number, start = 0, keep = 0): number | null {
    if (this.lots.length) {
      if (!this.cachedAll.has(keep)) this.cachedAll.set(keep, this.takable(this.days, keep));
      const i = this.cachedAll.get(keep)!.findIndex((v, k) => k >= Math.max(start, 0) && v >= qty - EPS);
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
