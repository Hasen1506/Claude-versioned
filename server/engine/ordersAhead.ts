// The next weeks or months of the forecast, checked against the orders already taken for them.
//
//   With the share of a period's sales that is normally on order this far ahead:
//     expected = orders taken + forecast x (1 - share)
//   Without it only one thing is certain, demand cannot be less than the orders taken:
//     expected = the larger of the two
//
// The forecast here is the one without earlier numbers from this check, so using it twice changes nothing.
import { runForecast } from "./forecast.ts";
import { dayNum, grid, isoOf } from "./periods.ts";
import { tupleKey } from "./reversals.ts";
import { no, r6 } from "./say.ts";
import { FROM_ORDERS, type AheadPeriod, type AheadRow, type OrdersAheadConfig, type OrdersAheadResult } from "./ordersAheadTypes.ts";
import type { Dataset } from "../types.ts";

type SalesLine = { location: string; product: string; day: string; qty: number };

/** Every sale already agreed, by the day the customer asked for: what is still open and what has already left. */
function agreed(ds: Dataset): SalesLine[] {
  const open = (ds.demand ?? []).filter((d) => d.kind === "sales_order" && d.date)
    .map((d) => ({ location: d.location, product: d.product, day: d.date.slice(0, 10), qty: Math.max(0, d.ordered_qty ?? d.qty ?? 0) }));
  const done = (ds.closed_orders ?? []).filter((c) => (c.kind === "sales" || c.kind === "sales_order") && c.due_date)
    .map((c) => ({ location: c.location, product: c.product, day: c.due_date.slice(0, 10), qty: Math.max(0, c.delivered_qty ?? 0) }));
  return [...open, ...done];
}

export function runOrdersAhead(ds: Dataset, cfg: OrdersAheadConfig = {}): OrdersAheadResult {
  const n = cfg.periods ?? 4;
  if (!Number.isInteger(n) || n < 1 || n > 8) no("Choose between 1 and 8 periods to look at.");
  const usual = Array.from({ length: n }, (_, i) => cfg.on_order?.[i] ?? null);
  for (const s of usual) if (s !== null && !(s >= 0 && s <= 1)) no("The share normally on order must be between 0% and 100%.");

  const mine = (o: { reason?: string | null }) => !!o.reason?.startsWith(FROM_ORDERS);
  const fc = runForecast((ds.overrides ?? []).some(mine) ? { ...ds, overrides: ds.overrides!.filter((o) => !mine(o)) } : ds);
  const start = ds.settings.planning_start;
  const startDay = dayNum(start);
  const horizonEnd = startDay + (ds.settings.horizon_days ?? 182);
  const lines = agreed(ds).filter((l) => l.day >= start);
  const covered = new Set(fc.series.map((s) => tupleKey(s.location, s.product)));
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const familyOf = (id: string) => prodById.get(id)?.family || prodById.get(id)?.type || "General";
  const hasFamilyOverride = (family: string, location: string, pStart: string, pEnd: string) =>
    (ds.family_overrides ?? []).some(
      (o) => o.family === family && (!o.location || o.location === location) && o.date >= pStart && o.date <= pEnd,
    );

  const changes: OrdersAheadResult["changes"] = [];
  const rows = fc.series.map((s): AheadRow => {
    const here = lines.filter((l) => l.location === s.location && l.product === s.product);
    const fam = familyOf(s.product);
    const periods = s.forecast.slice(0, n).map((p, i): AheadPeriod => {
      const orders = r6(here.filter((l) => l.day >= p.start && l.day <= p.end).reduce((t, l) => t + l.qty, 0));
      // a month the plan starts inside counts for its days in the plan, like the orders do
      const forecast = p.released_qty, share = usual[i];
      const kept = p.override !== null || hasFamilyOverride(fam, s.location, p.start, p.end);
      const expected = kept ? forecast : r6(share === null ? Math.max(orders, forecast) : orders + forecast * (1 - share));
      if (!kept && Math.abs(expected - forecast) >= 0.5) {
        // Recompute exact day share so a 1-day partial month is not distorted by r3(p.share) rounding (ED-38).
        const pStartDay = dayNum(p.start), pEndExcl = dayNum(p.end) + 1;
        const exactShare = fc.period === "month" && pEndExcl > pStartDay
          ? (Math.min(pEndExcl, horizonEnd) - Math.max(pStartDay, startDay)) / (pEndExcl - pStartDay)
          : p.share;
        changes.push({
          location: s.location, product: s.product, date: p.start > start ? p.start : start,
          qty: Math.round(expected / (exactShare > 0 ? exactShare : 1)),
          reason: share === null ? `${FROM_ORDERS}: ${orders} already ordered`
            : `${FROM_ORDERS}: ${orders} ordered and ${Math.round((1 - share) * 100)}% of ${forecast} still to come`,
        });
      }
      return { start: p.start, end: p.end, on_order: share, forecast, orders, expected, kept };
    });
    const add = (k: "forecast" | "orders" | "expected") => r6(periods.reduce((t, p) => t + p[k], 0));
    return { location: s.location, product: s.product, forecast: add("forecast"), orders: add("orders"), expected: add("expected"), periods };
  });

  const total = (k: "forecast" | "orders" | "expected") => r6(rows.reduce((t, r) => t + r[k], 0));
  const up = (r: AheadRow) => r.expected - r.forecast;
  const g = grid(fc.period === "month" ? "month" : "week", startDay);
  const lastIdx = Math.min(n, fc.periods.length || n) - 1;
  const last = fc.series[0]?.forecast[Math.min(n, fc.series[0].forecast.length) - 1]?.end
    ?? (Number.isFinite(startDay) && lastIdx >= 0 ? isoOf(g.end(lastIdx) - 1) : "");
  return {
    period: fc.period === "month" ? "month" : "week",
    totals: {
      forecast: total("forecast"), orders: total("orders"), expected: total("expected"),
      raised: rows.filter((r) => up(r) >= 0.5).length, lowered: rows.filter((r) => up(r) <= -0.5).length,
      kept: rows.reduce((t, r) => t + r.periods.filter((p) => p.kept).length, 0),
    },
    not_in_forecast: new Set(lines.filter((l) => last !== "" && l.day <= last).map((l) => tupleKey(l.location, l.product)).filter((k) => !covered.has(k))).size,
    weeks: (fc.series[0]?.forecast.slice(0, n) ?? []).map((p, i) => {
      const at = (k: "forecast" | "orders" | "expected") => r6(rows.reduce((t, r) => t + (r.periods[i]?.[k] ?? 0), 0));
      return { start: p.start, end: p.end, on_order: usual[i], forecast: at("forecast"), orders: at("orders"), expected: at("expected") };
    }),
    rows: rows.sort((a, b) => Math.abs(up(b)) - Math.abs(up(a)) || b.orders - a.orders),
    changes,
  };
}
