// What is really selling: sold against forecast this week, how fast each product sells, whether that is changing, and how
// long the stock lasts at that speed. Counted at the place the goods ship from, for that is where the stock lies.
import type { Dataset, S } from "../types.ts";
import { measured } from "./accuracy.ts";
import { addDays, leftOfForecast, shareOfPeriod } from "./core.ts";
import { shipsFrom } from "./execution.ts";
import { dayNum } from "./periods.ts";
import { tupleKey } from "./reversals.ts";

/** The selling speed is that of the last 4 weeks, and is compared with the 4 weeks before them. */
const WEEKS = 4;
/** Faster or slower is a fifth or more, and not one big order: in three weeks out of four. */
const CHANGED = 0.2;

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const isDate = (d: unknown): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(dayNum(d));

/** How many days an uploaded figure without a length of its own stands for, by how far apart the figures are: totals a
 *  week apart are weeks, one on the same day of every month, or on its last day, is that month's, anything else is the day itself. */
function spacing(rows: S["SalesHistory"][]): "day" | "week" | "month" {
  const days = [...new Set(rows.filter((h) => !h.from_journal && !((h.period_days ?? 0) >= 1)).map((h) => h.date))].sort();
  if (days.length < 2) return "day";
  if (days.every((d) => d.slice(8) === days[0].slice(8)) || days.every((d) => addDays(d, 1).endsWith("-01"))) return "month";
  return days.every((d) => (dayNum(d) - dayNum(days[0])) % 7 === 0) ? "week" : "day";
}

/** The calendar month a day is in, as [first day, first day of the next). */
const monthOf = (d: string): [number, number] => [dayNum(`${d.slice(0, 7)}-01`), dayNum(`${addDays(`${d.slice(0, 7)}-28`, 4).slice(0, 7)}-01`)];

/** The first day no uploaded total speaks for: sales told by the day go on from there, so none is counted twice. */
export function uploadedUntil(ds: Dataset): string | null {
  const rows = (ds.history ?? []).filter((h) => isDate(h.date) && !h.from_journal && h.period_days !== 1), kind = spacing(rows);
  return rows.reduce<string | null>((t, h) => {
    const n = h.period_days ?? 0, next = n > 1 ? addDays(h.date, Math.round(n)) : kind === "month" ? addDays(h.date, monthOf(h.date)[1] - dayNum(h.date)) : addDays(h.date, kind === "week" ? 7 : 1);
    return t === null || next > t ? next : t;
  }, null);
}

type Row = S["SalesPaceRow"];
type Series = { location: string; product: string; customers: Set<string>; since: number; sales: { a: number; b: number; qty: number }[]; lost: { a: number; b: number; qty: number; out: boolean }[]; forecast: { a: number; b: number; share: (a: number, b: number) => number }[] };

export function salesPace(ds: Dataset, stock: S["StockRow"][]): S["SalesPace"] {
  const start = ds.settings?.planning_start ?? "", dates = new Map<string, boolean>();
  const good = (d: string) => { let v = dates.get(d); if (v === undefined) dates.set(d, v = isDate(d)); return v; };
  const rows = (ds.history ?? []).filter((h) => Number.isFinite(h.qty) && good(h.date)), kind = spacing(rows);
  const empty: S["SalesPace"] = { up_to: null, spread: kind, week_start: null, week_end: null, week_over: false, week_sold: 0, week_forecast: null, weeks_now: 0, weeks_before: 0, weeks: [], stock_on: null, rows: [] };
  if (!rows.length || !isDate(start)) return empty;
  const span = (h: S["SalesHistory"]): [number, number] => {
    const a = dayNum(h.date);
    if (h.from_journal) return [a, a + 1];
    if ((h.period_days ?? 0) >= 1) return [a, a + Math.round(h.period_days!)];
    return kind === "month" ? monthOf(h.date) : [a, a + (kind === "week" ? 7 : 1)];
  };

  // a customer's goods come from one place as a rule: the one the plan and the promise use
  const routes = { ...ds, confirmations: [] } as Dataset, found = new Map<string, Map<string, Series>>(), all = new Map<string, Series>();
  const at = (location: string, product: string): Series => {
    let mine = found.get(location);
    if (!mine) found.set(location, mine = new Map());
    let s = mine.get(product);
    if (s) return s;
    const place = shipsFrom(routes, { location, product }) ?? location, k = tupleKey(place, product);
    s = all.get(k);
    if (!s) all.set(k, s = { location: place, product, customers: new Set(), since: Infinity, sales: [], lost: [], forecast: [] });
    mine.set(product, s);
    return s;
  };
  let first = Infinity, end = -Infinity;
  const entered = new Map<string, [number, number]>(), spans = rows.map((h) => {
    const k = `${h.date}|${h.from_journal ? 0 : h.period_days ?? 0}`;
    let x = entered.get(k);
    if (!x) entered.set(k, x = span(h));
    if (x[0] < first) first = x[0];
    if (x[1] > end) end = x[1];
    return x;
  });
  // the weeks shown and the speed need the last two months and the week under way; of what is older, only when it first sold
  const oldest = end - 7 * (2 * WEEKS + 1), periods = [...entered.values()].filter((x) => x[1] > oldest);
  rows.forEach((h, i) => {
    const [a, b] = spans[i], s = at(h.location, h.product);
    s.customers.add(h.location);
    if (a < s.since) s.since = a;
    if (b <= oldest) return;
    s.sales.push({ a, b, qty: h.qty });
    if (h.stockout || (h.lost_qty ?? 0) > 0) s.lost.push({ a, b, qty: h.lost_qty ?? 0, out: !!h.stockout });
  });
  const over = (x: { a: number; b: number }, a: number, b: number) => Math.max(0, Math.min(x.b, b) - Math.max(x.a, a)) / (x.b - x.a);
  const soldIn = (s: Series, a: number, b: number) => s.sales.reduce((t, x) => t + x.qty * over(x, a, b), 0);
  /** Days of [a, b) that count: none of a week nobody entered a sale for, and none before the first sale there is. */
  const known = (a: number, b: number) => (periods.some(([x, y]) => x < b && y > a) ? Math.max(0, b - Math.max(a, first)) : 0);

  // the forecast: what the plan still has, and what was noted of it when a week was closed
  const iso = (n: number) => addDays(start, n - dayNum(start));
  for (const d of ds.demand ?? []) {
    if (d.kind !== "forecast" || !isDate(d.date)) continue;
    const days = Math.max(1, d.period_days ?? 1), a = dayNum(d.date);
    if (a >= end + 7 || a + days <= oldest) continue;   // not of a week that is shown
    const whole = leftOfForecast(ds, d);
    at(d.location, d.product).forecast.push({ a, b: a + days, share: (x, y) => whole * shareOfPeriod(ds, d.location, d.date, days, iso(x), iso(y)) });
  }
  for (const r of measured(ds)) {
    const x = { a: dayNum(r.start), b: dayNum(r.end) };
    if (r.forecast > 0 && x.b > x.a && x.b > oldest) at(r.location, r.product).forecast.push({ ...x, share: (a, b) => r.forecast * over(x, a, b) });
  }
  const forecastIn = (s: Series, a: number, b: number): number | null => {
    const mine = s.forecast.filter((f) => f.a < b && f.b > a);
    return mine.length ? mine.reduce((t, f) => t + f.share(a, b), 0) : null;
  };

  // the plan's weeks run from the day it starts; the speed is measured over whole weeks back from the last day entered
  const week = dayNum(start) + 7 * Math.floor((end - 1 - dayNum(start)) / 7);
  const shown = Array.from({ length: 2 * WEEKS }, (_, i) => week - 7 * (2 * WEEKS - 1 - i)).filter((a) => a + 7 > first);
  const back = (from: number) => Array.from({ length: WEEKS }, (_, i) => ({ a: end - 7 * (from + i + 1), b: end - 7 * (from + i) })).filter((w) => known(w.a, w.b) > 0);
  const now = back(0), before = back(WEEKS);
  const lastMove = (ds.movements ?? []).reduce((m, x) => (isDate(x.date) && dayNum(x.date) > m ? dayNum(x.date) : m), -Infinity), from = Math.max(end, dayNum(start), lastMove);
  const held = new Map(stock.map((r) => [tupleKey(r.location, r.product), r.planning_stock])), coming = new Map<string, { date: string; qty: number }>();
  for (const r of ds.receipts ?? []) {
    const k = tupleKey(r.location, r.product), was = coming.get(k);
    if (!((r.qty ?? 0) > 1e-6) || !isDate(r.due_date)) continue;
    if (!was || r.due_date < was.date) coming.set(k, { date: r.due_date, qty: r.qty });
    else if (r.due_date === was.date) was.qty = r3(was.qty + r.qty);
  }
  const toOrder = new Set((ds.location_products ?? []).filter((l) => l.strategy === "MTO").map((l) => tupleKey(l.location, l.product)));

  const out: Row[] = [];
  for (const [k, s] of all) {
    const weeks = shown.map((a) => ({ sold: known(a, a + 7) ? r3(soldIn(s, a, a + 7)) : null, forecast: ((f) => (f === null ? null : r3(f)))(forecastIn(s, a, a + 7)) }));
    const due = forecastIn(s, week, end), sold = soldIn(s, week, end);
    if (s.since === Infinity && due === null) continue;
    const since = s.since, isNew = before.length >= 2 && since >= end - 7 * WEEKS;
    // a product that is new is measured from the week it started in, not over weeks it was not for sale
    const mine = isNew ? now.filter((w) => w.b > since) : now;
    const speed = (ws: { a: number; b: number }[]) => { const days = ws.reduce((t, w) => t + known(w.a, w.b), 0); return days ? Math.max(0, ws.reduce((t, w) => t + soldIn(s, w.a, w.b), 0)) / days : 0; };
    const pace = speed(mine), was = speed(before), change = before.length >= 2 && now.length >= 2 && was > 1e-9 ? pace / was - 1 : null;
    const sides = now.map((w) => soldIn(s, w.a, w.b) / known(w.a, w.b)), most = (f: (v: number) => boolean) => sides.filter(f).length * 4 >= 3 * sides.length;
    const trend: Row["trend"] = !s.sales.length ? "unsold" : isNew ? "new" : pace <= 1e-9 ? (was > 1e-9 && change !== null ? "stopped" : "unsold") : change === null ? (before.length >= 2 && now.length >= 2 ? "restarted" : "unknown")
      : change >= CHANGED - 1e-9 && most((v) => v > was) ? "up" : change <= -CHANGED + 1e-9 && most((v) => v < was) ? "down" : "steady";
    const made_to_order = toOrder.has(k), have = held.get(k) ?? null, lasts = have === null || made_to_order || pace <= 1e-9 ? null : Math.floor(Math.max(0, have) / pace + 1e-9);
    const next = coming.get(k) ?? null, runs_out_on = lasts === null ? null : iso(from + lasts), recent = s.lost.filter((x) => x.b > end - 7 * WEEKS);
    out.push({ location: s.location, product: s.product, customers: s.customers.size, week_sold: r3(sold), week_forecast: due === null ? null : r3(due), pace: r3(pace), pace_before: before.length >= 2 ? r3(was) : null, change: change === null ? null : r3(change), trend,
      stock: have, made_to_order, days_left: lasts, runs_out_on, next_in: next && { ...next, late: dayNum(next.date) < from }, gap: runs_out_on !== null && (!next || dayNum(next.date) < from || runs_out_on < next.date),
      lost: r3(recent.reduce((t, x) => t + x.qty * over(x, end - 7 * WEEKS, end), 0)), was_out: recent.some((x) => x.out), weeks });
  }
  out.sort((a, b) => (a.days_left ?? Infinity) - (b.days_left ?? Infinity) || b.pace - a.pace || a.product.localeCompare(b.product) || a.location.localeCompare(b.location));
  const planned = out.filter((r) => r.week_forecast !== null);
  return { up_to: iso(end - 1), spread: kind, week_start: iso(week), week_end: iso(week + 6), week_over: end >= week + 7, week_sold: r3(out.reduce((t, r) => t + r.week_sold, 0)), week_forecast: planned.length ? r3(planned.reduce((t, r) => t + r.week_forecast!, 0)) : null,
    weeks_now: now.length, weeks_before: before.length, weeks: shown.map((a) => iso(a)), stock_on: iso(from), rows: out };
}
