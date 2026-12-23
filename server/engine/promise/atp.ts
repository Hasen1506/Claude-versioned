// Cumulative ATP with look-ahead (S/4 guide §7.1). Port of scp/promise/atp.py.
//
// Day i is origin + i. cum(i) = sum of inflows (<= i) less outflows (<= i). What a new requirement can take on day i
// without breaking an earlier promise later on is ATP(i) = min cum(j) for i <= j < H, where H is the end of the checked
// window: the replenishment lead time when confirmation beyond it is unconditional, else the whole horizon.

export const EPS = 1e-6;

export class AtpSeries {
  readonly days: number;
  readonly rltDay: number | null; // first day that is unconditional (null = never)
  inflow: number[];
  outflow: number[];
  private cached: number[] | null = null;

  constructor(days: number, rltDay: number | null = null) {
    this.days = days;
    this.inflow = new Array<number>(days).fill(0);
    this.outflow = new Array<number>(days).fill(0);
    this.rltDay = rltDay;
  }

  private i(day: number): number {
    return Math.min(Math.max(day, 0), this.days - 1);
  }

  addIn(day: number, qty: number): void {
    this.inflow[this.i(day)] += qty;
    this.cached = null;
  }

  addOut(day: number, qty: number): void {
    this.outflow[this.i(day)] += qty;
    this.cached = null;
  }

  snapshot(): [number[], number[]] {
    return [this.inflow.slice(), this.outflow.slice()];
  }

  restore(snap: [number[], number[]]): void {
    this.inflow = snap[0].slice();
    this.outflow = snap[1].slice();
    this.cached = null;
  }

  get horizon(): number {
    return this.rltDay ?? this.days;
  }

  cum(): number[] {
    let c = 0;
    return this.inflow.map((a, i) => (c += a - this.outflow[i]));
  }

  atp(): number[] {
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
    const c = this.cum();
    const suffix = new Array<number>(this.days + 1);
    suffix[this.days] = Infinity;
    for (let j = this.days - 1; j >= 0; j--) suffix[j] = Math.min(suffix[j + 1], c[j]);
    for (let i = Math.max(start, 0); i < this.days; i++) if (suffix[i] >= qty - EPS) return i;
    return null;
  }
}
