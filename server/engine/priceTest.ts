/**
 * What a price change, a promotion or an outside change would do to the open forecast.
 * Effects are measured from the company's own sales history where it shows them; where it does not, the price response
 * is the user's assumption and is marked as one, and effects on other products are left out, not guessed.
 */
import { computePlanBundle, sellingPriceOf } from "./core.ts";
import { runForecast } from "./forecast.ts";
import type { PriceTestAsk, PriceTestResult, PriceTestRow } from "./priceTestTypes.ts";
import { tupleKey } from "./reversals.ts";
import { currencyOf, no } from "./say.ts";
import { unitValues } from "./unitvalue.ts";
import type { Dataset } from "../types.ts";

const r2 = (n: number) => Math.round(n * 100) / 100;
const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;

interface Fit { slope: number; fit: number; points: number; significant: boolean }
/** Least squares through the points of each group's own middle, so that a big shop and a small one are not compared.
 *  Significant: at least 8 points, and the slope is twice its standard error or more. */
export function slopeWithin(points: { group: string; x: number; y: number }[]): Fit | null {
  const groups = new Map<string, { x: number; y: number }[]>();
  for (const p of points) groups.set(p.group, [...(groups.get(p.group) ?? []), p]);
  let xx = 0, xy = 0, yy = 0;
  for (const g of groups.values()) {
    const mx = mean(g.map((p) => p.x)), my = mean(g.map((p) => p.y));
    for (const p of g) { xx += (p.x - mx) ** 2; xy += (p.x - mx) * (p.y - my); yy += (p.y - my) ** 2; }
  }
  if (xx < 1e-9) return null;
  const slope = xy / xx, left = Math.max(0, yy - slope * xy), free = points.length - groups.size - 1;
  const error = free > 0 ? Math.sqrt(left / free / xx) : Infinity;
  return { slope, fit: yy > 1e-12 ? (xy * xy) / (xx * yy) : 0, points: points.length, significant: points.length >= 8 && Math.abs(slope) >= 2 * error && slope !== 0 };
}

/** How much a product sold in periods when another was on promotion against the other periods, per place; 0 when the
 *  difference could be chance. null: too few periods to tell. */
function sideEffect(history: NonNullable<Dataset["history"]>, product: string, promoted: string): number | null {
  const promo = new Set(history.filter((h) => h.product === promoted && h.promo).map((h) => tupleKey(h.location, h.date)));
  const byPlace = new Map<string, { during: number[]; outside: number[] }>();
  for (const h of history) {
    if (h.product !== product || h.promo) continue;
    const g = byPlace.get(h.location) ?? { during: [], outside: [] };
    (promo.has(tupleKey(h.location, h.date)) ? g.during : g.outside).push(Math.max(0, h.qty ?? 0));
    byPlace.set(h.location, g);
  }
  // each period as a share of the place's usual period
  const during: number[] = [], outside: number[] = [];
  for (const g of byPlace.values()) {
    const usual = g.outside.length ? mean(g.outside) : 0;
    if (usual <= 0) continue;
    during.push(...g.during.map((q) => q / usual)); outside.push(...g.outside.map((q) => q / usual));
  }
  if (during.length < 3 || outside.length < 3) return null;
  const spread = (v: number[]) => { const m = mean(v); return v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1) / v.length; };
  const diff = mean(during) - mean(outside);
  return Math.abs(diff) > 2 * Math.sqrt(spread(during) + spread(outside)) && Math.abs(diff) > 1e-9 ? diff : 0;
}

export function runPriceTest(ds: Dataset, ask: PriceTestAsk = {}): PriceTestResult {
  const within = (v: unknown, standard: number, lo: number, hi: number) => {
    const n = Number(v ?? standard);
    return Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : standard));
  };
  const priceChange = within(ask.price_change_pct, 0, -50, 50), discount = within(ask.promo_discount_pct, 0, 0, 60);
  const otherChange = within(ask.other_change_pct, 0, -60, 100), assumed = within(ask.assumed_response, 1.5, 0, 5);
  const otherName = ask.other_name?.trim() || "Something else";

  // the open part of the forecast, as the plan uses it up with orders; without a released forecast, the calculated one
  const open: { location: string; product: string; qty: number }[] = computePlanBundle(ds).requirements.filter((r) => r.kind === "forecast" && r.qty > 0);
  if (!open.length) {
    const f = runForecast(ds);
    for (const s of f.ok ? f.series : []) open.push({ location: s.location, product: s.product, qty: (s.forecast ?? []).reduce((a, p) => a + Math.max(0, p.released_qty), 0) });
  }
  const byProduct = new Map<string, Map<string, number>>();
  for (const o of open) {
    if (o.qty <= 0) continue;
    const places = byProduct.get(o.product) ?? new Map<string, number>();
    places.set(o.location, (places.get(o.location) ?? 0) + o.qty);
    byProduct.set(o.product, places);
  }
  if (!byProduct.size) no("There is no forecast to test. Enter sales history or a forecast first.");

  const products = new Map((ds.products ?? []).map((p) => [p.id, p])), history = ds.history ?? [], worth = unitValues(ds);
  const total = (id: string) => [...byProduct.get(id)!.values()].reduce((a, b) => a + b, 0);
  const ids = [...byProduct.keys()].sort((a, b) => total(b) - total(a));
  const promoted = ask.promo_product && byProduct.has(ask.promo_product) ? ask.promo_product : ids[0]!;
  const familyOf = (id: string) => products.get(id)?.family ?? "";

  let other: PriceTestResult["other"] = null, otherEffect = otherChange / 100;
  if (ask.series?.length) {
    const sold = new Map<string, number>();
    for (const h of history) sold.set(h.date, (sold.get(h.date) ?? 0) + Math.max(0, h.qty ?? 0));
    const points = ask.series.filter((p) => p.value > 0 && (sold.get(p.date) ?? 0) > 0).map((p) => ({ group: "", x: Math.log(p.value), y: Math.log(sold.get(p.date)!) }));
    const f = points.length ? slopeWithin(points) : null;
    other = { name: otherName, response: f ? r2(f.slope) : 0, fit: f ? r2(f.fit) : 0, points: points.length, significant: f?.significant ?? false };
    otherEffect = f?.significant ? (1 + otherChange / 100) ** f.slope - 1 : 0;
  }

  let withoutPrice = 0, withoutCost = 0;
  const rows = ids.map((id): PriceTestRow => {
    // only sales with their own price say anything about price
    const priced = history.filter((h) => h.product === id && (h.price ?? 0) > 0 && (h.qty ?? 0) > 0)
      .map((h) => ({ group: h.location, x: Math.log(h.price!), y: Math.log(h.qty!) }));
    const f = priced.length ? slopeWithin(priced) : null, measured = f !== null && f.significant && f.slope < 0;
    const response = measured ? f.slope : -assumed;
    const change = (1 + priceChange / 100) * (id === promoted ? 1 - discount / 100 : 1) - 1;
    const priceEffect = (1 + change) ** response - 1;

    let side: PriceTestRow["side"] = "other_family", rate = 0;
    if (id === promoted) side = "promoted";
    else if (familyOf(id) && familyOf(id) === familyOf(promoted)) {
      const seen = sideEffect(history, id, promoted);
      side = seen === null ? "not_measured" : seen === 0 ? "no_effect" : "measured";
      if (discount > 0) rate = seen ?? 0;
    }
    const priceFactor = Math.max(0, 1 + priceEffect);
    const sideFactor = Math.max(0, 1 + rate);
    const otherFactor = Math.max(0, 1 + otherEffect);
    const factor = priceFactor * sideFactor * otherFactor, qty = total(id);
    let revenue: number | null = 0, margin: number | null = 0, listed = 0, cost = 0;
    for (const [location, q] of byProduct.get(id)!) {
      const price = sellingPriceOf(ds, location, id), unit = worth(location, id);
      if (price === null) { revenue = margin = null; break; }
      const before = q * price, after = q * factor * price * (1 + change);
      revenue += after - before; listed += before;
      if (unit.basis === "none") margin = null;
      else if (margin !== null) { margin += after - before - q * (factor - 1) * unit.value; cost += q * unit.value; }
    }
    if (revenue === null) withoutPrice++;
    else if (margin === null) withoutCost++;
    const fromPrice = qty * (priceFactor - 1);
    const fromSide = qty * priceFactor * (sideFactor - 1);
    const fromOther = qty * priceFactor * sideFactor * (otherFactor - 1);
    return {
      product: id, name: products.get(id)?.name || id, family: familyOf(id),
      price: revenue === null ? null : r2(listed / qty), unit_cost: revenue === null || margin === null ? null : r2(cost / qty),
      qty: r2(qty), new_qty: r2(qty * factor), response: r2(response), response_basis: measured ? "measured" : "assumed",
      fit: measured ? r2(f.fit) : null, points: priced.length, side, side_rate: Math.round(rate * 1000) / 1000,
      from_price: r2(fromPrice), from_side: r2(fromSide), from_other: r2(fromOther),
      revenue_change: revenue === null ? null : r2(revenue), margin_change: margin === null ? null : r2(margin),
    };
  });
  const top = rows.find((r) => r.product === promoted)!, earns = top.price === null || top.unit_cost === null ? null : top.price - top.unit_cost;
  const earnsThen = earns === null ? null : earns - top.price! * (1 - (1 + priceChange / 100) * (1 - discount / 100));
  const add = (f: (r: PriceTestRow) => number) => r2(rows.reduce((s, r) => s + f(r), 0));
  return {
    ok: true, currency: currencyOf(ds), promo_product: promoted, other, other_effect_pct: Math.round(otherEffect * 1000) / 10,
    break_even_pct: earns !== null && earns > 0 && earnsThen !== null && earnsThen > 0 ? Math.round((earns / earnsThen - 1) * 1000) / 10 : null,
    asked: { price_change_pct: priceChange, promo_discount_pct: discount, other_change_pct: otherChange, other_name: otherName, assumed_response: assumed },
    totals: {
      qty: add((r) => r.qty), new_qty: add((r) => r.new_qty), revenue_change: add((r) => r.revenue_change ?? 0), margin_change: add((r) => r.margin_change ?? 0),
      measured_qty: add((r) => (r.response_basis === "measured" ? r.qty : 0)), without_price: withoutPrice, without_cost: withoutCost,
    },
    rows,
  };
}
