// Forecast against what was sold, for the weeks that are over. A week is closed before everybody has posted: a sale that
// comes in later, or is taken back, counts in the week it was made. So what was sold is read from the sales themselves.
import type { Dataset, S } from "../types.ts";
import { dayNum } from "./periods.ts";
import { tupleKey } from "./reversals.ts";

export function measured(ds: Dataset): S["AccuracyRecord"][] {
  const records = ds.accuracy ?? [], closed = ds.rolled_weeks ?? [];
  if (!closed.length) return records;
  const inClosed = (day: string) => closed.some((w) => w.start <= day && day < w.end);
  const weeks = new Map<string, {
    start: string;
    end: string;
    wStart: number;
    wEnd: number;
    sold: Map<string, number>;
    pair: Map<string, { location: string; product: string }>;
    rows: Map<string, S["AccuracyRecord"]>;
  }>();
  const key = (r: { location: string; product: string }) => tupleKey(r.location, r.product);
  for (const r of [...closed.flatMap((w) => w.waiting ?? []), ...records]) {
    if (!inClosed(r.start)) continue;
    const w = weeks.get(r.start) ?? {
      start: r.start,
      end: r.end,
      wStart: dayNum(r.start),
      wEnd: dayNum(r.end),
      sold: new Map<string, number>(),
      pair: new Map<string, { location: string; product: string }>(),
      rows: new Map<string, S["AccuracyRecord"]>(),
    };
    const k = key(r);
    w.rows.set(k, r);
    w.pair.set(k, { location: r.location, product: r.product });
    weeks.set(r.start, w);
  }
  const list = [...weeks.values()];
  for (const h of ds.history ?? []) {
    const hStart = dayNum(h.date);
    if (!Number.isFinite(hStart)) continue;
    const pDays = !h.from_journal && h.period_days != null && Number.isFinite(h.period_days) && h.period_days > 1
      ? Math.round(h.period_days)
      : 1;
    const hEnd = hStart + pDays;
    for (const w of list) {
      if (!Number.isFinite(w.wStart) || !Number.isFinite(w.wEnd)) continue;
      const overlap = Math.min(w.wEnd, hEnd) - Math.max(w.wStart, hStart);
      if (overlap <= 0) continue;
      const k = key(h);
      w.sold.set(k, (w.sold.get(k) ?? 0) + h.qty * (overlap / pDays));
      if (!w.pair.has(k)) w.pair.set(k, { location: h.location, product: h.product });
    }
  }
  const waits = new Set(closed.flatMap((w) => (w.waiting ?? []).map((r) => r.start)));
  return [...records.filter((r) => !inClosed(r.start)), ...list.flatMap((w) => {
    // no sale at all is known of it: either nobody has entered any yet, or the sales are not kept any more
    if (!w.sold.size) return waits.has(w.start) ? [] : [...w.rows.values()];
    const all = new Set([...w.rows.keys(), ...w.sold.keys()]);
    return [...all].map((k) => {
      const { location, product } = w.pair.get(k)!;
      // Net sales and returns within the week, clamped >= 0 so return-only closed weeks do not emit negative demand actuals (ED-41).
      const actual = Math.max(0, Math.round((w.sold.get(k) ?? 0) * 1000) / 1000);
      return { ...(w.rows.get(k) ?? { location, product, start: w.start, end: w.end, forecast: 0 }), actual };
    });
  })];
}
