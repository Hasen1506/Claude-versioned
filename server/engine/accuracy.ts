// Forecast against what was sold, for the weeks that are over. A week is closed before everybody has posted: a sale that
// comes in later, or is taken back, counts in the week it was made. So what was sold is read from the sales themselves.
import type { Dataset, S } from "../types.ts";

export function measured(ds: Dataset): S["AccuracyRecord"][] {
  const records = ds.accuracy ?? [], closed = ds.rolled_weeks ?? [];
  if (!closed.length) return records;
  const inClosed = (day: string) => closed.some((w) => w.start <= day && day < w.end);
  const weeks = new Map<string, { start: string; end: string; sold: Map<string, number>; rows: Map<string, S["AccuracyRecord"]> }>();
  const key = (r: { location: string; product: string }) => `${r.location}\u0001${r.product}`;
  for (const r of [...closed.flatMap((w) => w.waiting ?? []), ...records]) {
    if (!inClosed(r.start)) continue;
    const w = weeks.get(r.start) ?? { start: r.start, end: r.end, sold: new Map<string, number>(), rows: new Map<string, S["AccuracyRecord"]>() };
    w.rows.set(key(r), r);
    weeks.set(r.start, w);
  }
  const list = [...weeks.values()];
  for (const h of ds.history ?? []) {
    const w = list.find((x) => h.date >= x.start && h.date < x.end);
    if (w) w.sold.set(key(h), (w.sold.get(key(h)) ?? 0) + h.qty);
  }
  const waits = new Set(closed.flatMap((w) => (w.waiting ?? []).map((r) => r.start)));
  return [...records.filter((r) => !inClosed(r.start)), ...list.flatMap((w) => {
    // no sale at all is known of it: either nobody has entered any yet, or the sales are not kept any more
    if (!w.sold.size) return waits.has(w.start) ? [] : [...w.rows.values()];
    const all = new Set([...w.rows.keys(), ...w.sold.keys()]);
    return [...all].map((k) => {
      const [location, product] = k.split("\u0001");
      return { ...(w.rows.get(k) ?? { location, product, start: w.start, end: w.end, forecast: 0 }), actual: Math.round((w.sold.get(k) ?? 0) * 1000) / 1000 };
    });
  })];
}
