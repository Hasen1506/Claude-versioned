/**
 * The calendar the forecast works on: weeks counted from the planning start, real calendar months, and
 * sales history put into them according to how often each series reports (daily, weekly or monthly).
 */
import type { Dataset } from "../types.ts";
import { isWorkday, isWorkingWeekday } from "./core.ts";
import { tupleKey } from "./reversals.ts";
import { isDay } from "./say.ts";

export type Grain = "week" | "month";
export type Cadence = "daily" | "weekly" | "monthly";

/** Days since 1970-01-01, or NaN for invalid calendar dates (e.g. "2026-02-30"). */
export const dayNum = (iso: string): number => {
  const day = typeof iso === "string" ? iso.slice(0, 10) : "";
  return isDay(day) ? Math.floor(Date.parse(`${day}T00:00:00Z`) / 86_400_000) : NaN;
};
export const isoOf = (day: number): string => new Date(day * 86_400_000).toISOString().slice(0, 10);

const monthNo = (day: number): number => {
  const d = new Date(day * 86_400_000);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
};
const monthDay = (no: number): number => Date.UTC(Math.floor(no / 12), ((no % 12) + 12) % 12, 1) / 86_400_000;

/** Periods numbered from the one that holds the planning start (index 0); history has negative numbers. */
export interface Grid {
  grain: Grain;
  index(day: number): number;
  start(i: number): number;
  /** First day after period i. */
  end(i: number): number;
}

export function grid(grain: Grain, planStart: number): Grid {
  if (grain === "week") {
    return { grain, index: (d) => Math.floor((d - planStart) / 7), start: (i) => planStart + 7 * i, end: (i) => planStart + 7 * i + 7 };
  }
  const m0 = monthNo(planStart);
  return { grain, index: (d) => monthNo(d) - m0, start: (i) => monthDay(m0 + i), end: (i) => monthDay(m0 + i + 1) };
}

/** Share out a quantity held over [from, to) across the periods of a grid, evenly by day, or by the days that count. */
export function spread(g: Grid, from: number, to: number, qty: number, counts?: (day: number) => boolean): [number, number][] {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return [];
  if (to === from) return [[g.index(from), qty]];
  const out: [number, number][] = [];
  if (counts) {
    const days = Array.from({ length: to - from }, (_, k) => from + k), open = days.filter(counts), used = open.length ? open : days;
    for (const d of used) {
      const i = g.index(d), at = out.at(-1);
      if (at && at[0] === i) at[1] += qty / used.length;
      else out.push([i, qty / used.length]);
    }
    return out;
  }
  const days = to - from;
  for (let i = g.index(from); g.start(i) < to; i++) {
    out.push([i, (qty * (Math.min(to, g.end(i)) - Math.max(from, g.start(i)))) / days]);
  }
  return out;
}

type Row = NonNullable<Dataset["history"]>[number];
/** Sales posted here carry the day they left, and sales sent by the day say so; only a file can hold totals for a week or a month. */
const dayRow = (r: Row) => !!r.from_journal || r.period_days === 1;

function cadenceOfDates(all: Row[]): Cadence | null {
  // days told one by one after weekly or monthly totals don't turn those totals into days
  const filed = all.filter((r) => !dayRow(r)), rows = filed.length ? filed : all;
  if (!filed.length && all.length) return "daily";
  const stated = rows.map((r) => r.period_days ?? 0).filter((d) => d > 0).sort((a, b) => a - b);
  if (stated.length) {
    const d = stated[Math.floor(stated.length / 2)];
    return d >= 28 ? "monthly" : d > 1 ? "weekly" : "daily";
  }
  const days = [...new Set(rows.map((r) => dayNum(r.date)))].sort((a, b) => a - b);
  if (days.length < 2) return null;
  const gaps = days.slice(1).map((d, i) => d - days[i]).sort((a, b) => a - b);
  if (new Set(days.map(monthNo)).size === days.length) {
    const dom = days.map((d) => new Date(d * 86_400_000).getUTCDate());
    const monthEnd = days.every((d) => monthNo(d + 1) !== monthNo(d));
    // weeks repeat in multiples of 7 days, calendar months do not
    if (monthEnd || dom.every((d) => d === dom[0]) || (gaps[0] >= 27 && gaps.some((x) => x % 7 !== 0))) return "monthly";
  }
  return gaps[Math.floor(gaps.length / 2)] < 6 ? "daily" : "weekly";
}

export interface SeriesHistory {
  key: string;
  location: string;
  product: string;
  rows: Row[];
  cadence: Cadence;
  /** The periods the models learn from: months for monthly sales, otherwise the forecast periods. */
  grid: Grid;
  first: number; // grid index of values[0]
  raw: number[];
  lost: number[];
  promo: boolean[];
  stockout: boolean[];
  empty: number; // periods inside the range that had no row: zero sales
  trimmed: boolean; // a part period at either end was left out
  dataEnd: number; // first day not covered by the sales on record
  unused: number; // rows dated on or after the planning start
}

export function buildHistory(ds: Dataset, period: Grain, planStart: number): SeriesHistory[] {
  const byKey = new Map<string, Row[]>();
  for (const h of ds.history ?? []) {
    const k = tupleKey(h.location, h.product);
    const list = byKey.get(k);
    if (list) list.push(h);
    else byKey.set(k, [h]);
  }
  const own = new Map([...byKey].map(([k, rows]) => [k, cadenceOfDates(rows)]));
  const count = (c: Cadence) => [...own.values()].filter((x) => x === c).length;
  // a series with a single date cannot say how often it reports: it reports like the rest of the file
  const usual = (["weekly", "monthly", "daily"] as Cadence[]).reduce((a, b) => (count(b) > count(a) ? b : a));

  const spans = [...byKey].map(([internalKey, rows]) => {
    const key = `${rows[0].location}|${rows[0].product}`; // kept for existing forecast.ts callers (Wave 2 may migrate to tupleKey)
    const cadence = own.get(internalKey) ?? usual;
    const g = grid(cadence === "monthly" ? "month" : period, planStart);
    const cal = (ds.locations ?? []).find((l) => l.id === rows[0].location)?.calendar;
    const works = (d: number) => isWorkday(ds, cal, isoOf(d));
    // Weekly totals dated on the weekday the plan's own weeks start on are those weeks. Others are the calendar week that
    // holds their date, which starts on the first working day after the days off (Monday where there are none).
    const weekday = (d: number) => (((d + 3) % 7) + 7) % 7; // Monday = 0
    const totals = rows.filter((r) => !dayRow(r)).map((r) => weekday(dayNum(r.date)));
    const onPlan = totals.length > 0 && totals.every((w) => w === weekday(planStart));
    const open = Array.from({ length: 7 }, (_, w) => isWorkingWeekday(ds, cal, w));
    const opening = onPlan ? weekday(planStart) : Math.max(0, open.findIndex((o, w) => o && !open[(w + 6) % 7]));
    const weekOf = (d: number) => d - ((weekday(d) - opening + 7) % 7);
    const spanOf = (r: Row): [number, number] => {
      const d = dayNum(r.date);
      if (dayRow(r)) return [d, d + 1];
      const pDays = r.period_days != null && Number.isFinite(r.period_days) && r.period_days > 0
        ? Math.max(1, Math.round(r.period_days))
        : null;
      if (cadence === "monthly") {
        if (pDays && pDays > 1) return [d, d + pDays];
        const m = monthNo(d);
        return [monthDay(m), monthDay(m + 1)];
      }
      if (cadence === "daily") return [d, d + 1];
      if (g.grain === "week" && (pDays ?? 7) === 7) return [weekOf(d), weekOf(d) + 7];
      return [d, d + (pDays ?? 7)];
    };
    return { internalKey, key, rows, cadence, g, works, parts: rows.map((r) => ({ r, span: spanOf(r) })) };
  });

  // Sales files run to a common date: a series without rows up to there sold nothing.
  const dataEnd = new Map<Cadence, number>();
  for (const s of spans) {
    for (const { span } of s.parts) {
      if (span[0] < planStart) dataEnd.set(s.cadence, Math.max(dataEnd.get(s.cadence) ?? -Infinity, Math.min(span[1], planStart)));
    }
  }

  // A rolled week with journal sales extends only the matching non-monthly series that posted in that week (ED-9, EP-29).
  const seriesEnd = new Map<string, number>();
  const journalSpans = spans.filter((s) => s.cadence !== "monthly" && s.parts.some((p) => p.r.from_journal));
  for (const w of journalSpans.length ? ds.rolled_weeks ?? [] : []) {
    const wStart = dayNum(w.start), wEnd = dayNum(w.end);
    if (!Number.isFinite(wStart) || !Number.isFinite(wEnd)) continue;
    const stop = Math.min(wEnd, planStart);
    for (let d = wStart; d < stop; d += 7) {
      const end = Math.min(d + 7, stop);
      for (const s of journalSpans) {
        if (s.parts.some((p) => p.r.from_journal && p.span[0] >= d && p.span[0] < end)) {
          const prev = seriesEnd.get(s.internalKey) ?? dataEnd.get(s.cadence)!;
          seriesEnd.set(s.internalKey, Math.max(prev, end));
        }
      }
    }
  }

  const out: SeriesHistory[] = [];
  for (const { internalKey, key, rows, cadence, g, works, parts } of spans) {
    const used = parts.filter((p) => p.span[0] < planStart);
    const sold = used.filter((p) => (p.r.qty ?? 0) + (p.r.lost_qty ?? 0) > 0);
    if (!sold.length) continue;
    const end = seriesEnd.get(internalKey) ?? dataEnd.get(cadence)!;
    const from = Math.min(...sold.map((p) => p.span[0]));
    let first = g.index(from);
    let last = g.index(end - 1);
    // a part period would read as a fall in sales; daily files may skip a closed weekend
    const slack = cadence === "daily" ? 2 : 0;
    const covered = (i: number) => Math.min(g.end(i), end) - Math.max(g.start(i), from);
    // working days of the period that the sales on record do not reach
    const missing = (i: number) => {
      let n = 0;
      for (let d = g.start(i); d < g.end(i); d++) if ((d < from || d >= end) && works(d)) n += 1;
      return n;
    };
    const partial = (i: number) => g.end(i) - g.start(i) - covered(i) > slack && (cadence !== "weekly" || missing(i) > 0);
    let trimmed = false;
    if (last > first && partial(last)) (last--, (trimmed = true));
    if (last > first && partial(first)) (first++, (trimmed = true));
    // nothing but one part period: scale what it holds up to the whole period
    const scale = last === first && partial(first) ? (g.end(first) - g.start(first)) / covered(first) : 1;

    const n = last - first + 1;
    const raw = new Array<number>(n).fill(0);
    const lost = new Array<number>(n).fill(0);
    const promo = new Array<boolean>(n).fill(false);
    const stockout = new Array<boolean>(n).fill(false);
    const seen = new Array<boolean>(n).fill(false);
    for (const { r, span } of used) {
      for (const [i, q] of cadence === "weekly" ? spread(g, span[0], span[1], 1, works) : spread(g, span[0], span[1], 1)) {
        const j = i - first;
        if (j < 0 || j >= n) continue;
        raw[j] += (r.qty ?? 0) * q * scale;
        lost[j] += (r.lost_qty ?? 0) * q * scale;
        promo[j] ||= Boolean(r.promo);
        stockout[j] ||= Boolean(r.stockout);
        seen[j] = true;
      }
    }
    const [location, product] = [rows[0].location, rows[0].product];
    out.push({
      key, location, product, rows, cadence, grid: g, first, raw, lost, promo, stockout,
      empty: seen.filter((x) => !x).length, trimmed, dataEnd: end, unused: parts.length - used.length,
    });
  }
  return out;
}
