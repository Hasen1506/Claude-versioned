/** Forecasts as the app keeps them: spread over the working days of their period, made on a day, and cut to the days left
 *  once their period has begun. */
import type { Dataset, DemandRecord } from "../api/types";

const DAY = 86_400_000;
const toDate = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);

/** Whether a day is a working day at a place: its calendar, else the company's default one, else Monday to Friday, as
 * the supply plan reads it. Worked out once per place. */
export function workdays(ds: Dataset): (loc: string) => (t: number) => boolean {
  const cals = new Map((ds.calendars ?? []).map((c) => [c.id, c]));
  const locs = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const made = new Map<string, (t: number) => boolean>();
  return (loc: string) => {
    let f = made.get(loc);
    if (!f) {
      const c = cals.get(locs.get(loc)?.calendar ?? ds.settings.default_calendar ?? "");
      const days = new Set(c?.workdays ?? [0, 1, 2, 3, 4]);
      const off = new Set((c?.holidays ?? []).map(toDate));
      f = (t: number) => days.has((new Date(t).getUTCDay() + 6) % 7) && !off.has(t);
      made.set(loc, f);
    }
    return f;
  };
}

/** How much of a record falls in [from, to): a forecast over several days is spread evenly over the working days in
 * it, as the supply plan spreads it (N8); with no working day in it, all of it falls on its first day. */
export function share(r: DemandRecord, from: number, to: number, isWork: (t: number) => boolean): number {
  const a = toDate(r.date);
  const days = r.kind === "forecast" && r.period_days ? r.period_days : 1;
  if (days <= 1) return a >= from && a < to ? r.qty : 0;
  let n = 0, k = 0;
  for (let i = 0, t = a; i < days; i++, t += DAY) {
    if (!isWork(t)) continue;
    n++;
    if (t >= from && t < to) k++;
  }
  if (!n) return a >= from && a < to ? r.qty : 0;
  return (r.qty * k) / n;
}

/** After a file wrote forecasts: `was` is the demand before it. A new or changed forecast was made on the plan's first day.
 *  One for a week the plan has begun already takes the place of what was left of that week, and keeps the days still to
 *  come of itself. Returns how many are over altogether; `drop` leaves those out. */
export function settleForecasts(ds: Dataset, was: DemandRecord[], drop: boolean): number {
  const start = ds.settings.planning_start, works = workdays(ds), key = (d: DemandRecord) => `${d.location}|${d.product}`, isFc = (d: DemandRecord) => (d.kind ?? "forecast") === "forecast";
  const says = (d: DemandRecord) => `${key(d)}|${d.date}|${d.period_days ?? 1}|${d.qty}`, before = new Set(was.filter(isFc).map(says));
  const list = ds.demand ?? [], fresh = list.filter((d) => isFc(d) && !before.has(says(d)));
  if (!fresh.length) return 0;
  const cut = new Map<string, DemandRecord>(), gone = new Set<DemandRecord>();
  for (const d of list) if (isFc(d) && d.original_date && before.has(says(d))) cut.set(`${key(d)}|${d.original_date}`, d);
  let over = 0;
  for (const f of fresh) {
    const left = cut.get(`${key(f)}|${f.date}`);
    if (left && left.original_qty === f.qty && (f.period_days ?? left.original_period_days) === left.original_period_days) { gone.add(f); continue; }
    if (left) { gone.add(left); f.period_days ??= left.original_period_days; }
    if (f.original_date && f.original_date >= f.date) { delete f.original_date; delete f.original_qty; delete f.original_period_days; }
    f.made_on = start;
    const days = f.period_days ?? 1, end = toDate(f.date) + days * DAY;
    if (days <= 1 || f.date >= start) continue;
    if (end <= toDate(start)) { over += 1; if (drop) gone.add(f); continue; }
    const rest = share({ ...f, kind: "forecast" }, toDate(start), end, works(f.location));
    if (rest <= 0) { gone.add(f); continue; }
    Object.assign(f, { original_date: f.date, original_period_days: days, original_qty: f.qty, date: start, period_days: Math.round((end - toDate(start)) / DAY), qty: Math.round(rest * 1000) / 1000 });
  }
  if (gone.size) ds.demand = list.filter((d) => !gone.has(d));
  return over;
}
