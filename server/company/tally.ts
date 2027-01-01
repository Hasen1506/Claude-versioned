/**
 * What the link on the Tally computer sends (`scp/web/public/tally-link.ps1`): Tally's own answers, as Tally wrote them.
 * Stock becomes a count, so the difference is posted; sales become past sales by the day. Tally calls things by name:
 * they are found here by their code or name, and what isn't found is said, never guessed.
 */
import { sameUnit } from "../engine/commercial.ts";
import { uploadedUntil } from "../engine/salesPace.ts";
import { Refused } from "../refused.ts";
import type { Dataset } from "../types.ts";
import { takeRecords, takeStock, type ItemResult, type Taken } from "./incoming.ts";
import { tallyAnswer, type TallyAmount } from "./reading.ts";

/** `place`: where Tally's stock lies here. `others`: who a sale counts for whose customer isn't here, such as a shop counter. */
export interface FromTally { stock: string; sales: string; place: string; others: string; from: string; to: string }

const same = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const n = (x: number) => x.toLocaleString("en-US", { maximumFractionDigits: 3 });
const isDay = (s: string) => /^\d{4}-\d\d-\d\d$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
const some = (names: string[]) => `${names.slice(0, 20).join(", ")}${names.length > 20 ? ` and ${names.length - 20} more` : ""}`;
const key = (...x: string[]) => JSON.stringify(x);

/** Records by code and by name. Two of one name are found by neither. */
function finder<T extends { id: string; name?: string }>(rows: T[]) {
  const by = new Map<string, T | null>();
  for (const r of rows) { const k = same(r.name ?? ""); if (k) by.set(k, by.has(k) && by.get(k)?.id !== r.id ? null : r); }
  for (const r of rows) by.set(same(r.id), r);
  return (said: string) => by.get(same(said)) ?? null;
}

export function takeTally(ds: Dataset, t: FromTally): Taken {
  const places = ds.locations ?? [], place = finder(places.filter((l) => l.type !== "customer" && l.type !== "supplier"))(t.place);
  if (!place) throw new Refused(t.place ? `There is no place “${t.place}” here that keeps stock.` : "Say which place here Tally's stock lies at.", 422);
  const buyers = finder(places.filter((l) => l.type !== "supplier")), others = t.others ? buyers(t.others) : null;
  if (t.others && !others) throw new Refused(`There is no customer “${t.others}” here.`, 422);
  if (!isDay(t.from) || !isDay(t.to) || t.from > t.to) throw new Refused("Say from which day to which day the sales are, as 2026-03-31.", 422);
  const product = finder(ds.products ?? []), goods = new Map((ds.products ?? []).map((p) => [p.id, p])), items: ItemResult[] = [];
  const say = (ref: string, status: ItemResult["status"], message: string) => items.push({ ref, status, message, id: null });
  /** Why an amount can't be taken as it is, or "". */
  const unfit = (a: TallyAmount, id: string) => {
    const unit = goods.get(id)?.base_uom || "EA";
    if (a.qty === null) return `Tally's “${a.said}” is not one number in one unit`;
    return a.unit && !sameUnit(a.unit, unit) ? `Tally counts it in ${a.unit}, and here it is in ${unit}. Set the same unit` : "";
  };

  // ---- sales first: the count after them says what is left
  if (t.sales) {
    const { sales } = tallyAnswer(t.sales), until = uploadedUntil(ds);
    const ours = new Set((ds.history ?? []).filter((h) => h.from_journal).map((h) => key(h.location, h.product, h.date)));
    const sum = new Map<string, { location: string; product: string; date: string; qty: number }>(), noItem = new Set<string>(), noBuyer = new Set<string>(), odd = new Map<string, string>();
    let early = 0, here = 0;
    for (const s of sales) {
      if (s.date < t.from || s.date > t.to) continue;
      const p = product(s.item), who = buyers(s.customer) ?? others;
      if (!p) { noItem.add(s.item); continue; }
      if (!who) { noBuyer.add(s.customer || "no customer named"); continue; }
      if (until && s.date < until) { early++; continue; }
      const why = s.cancelled ? "" : unfit(s, p.id) || (s.qty! < 0 ? `sale ${s.voucher} is below 0` : "");
      if (why) { odd.set(p.id, why); continue; }
      const k = key(who.id, p.id, s.date);
      if (ours.has(k)) { here++; continue; }
      const row = sum.get(k) ?? { location: who.id, product: p.id, date: s.date, qty: 0 };
      sum.set(k, { ...row, qty: Math.round((row.qty + (s.cancelled ? 0 : s.qty!)) * 1000) / 1000 });
    }
    // what was sent before and is not in Tally any more was deleted there, or given another day or customer: it is 0 now
    if (sales.length && !noBuyer.size) for (const h of ds.history ?? []) {
      const k = key(h.location, h.product, h.date);
      if (h.period_days === 1 && !h.from_journal && h.qty && h.date >= t.from && h.date <= t.to && !(until && h.date < until) && !sum.has(k)) sum.set(k, { location: h.location, product: h.product, date: h.date, qty: 0 });
    }
    // a day some of whose sales can't be read is not half a day's sales: all of that product's wait
    const rows = [...sum.values()].filter((r) => !odd.has(r.product)), done = takeRecords(ds, { history: rows.map((r) => ({ ...r, period_days: 1 })) });
    ds = done.dataset;
    done.items.forEach((x, i) => items.push({ ...x, ref: `Sold ${rows[i].date}: ${rows[i].product} to ${rows[i].location}`, message: x.status === "applied" ? `${n(rows[i].qty)} sold` : x.message }));
    for (const [id, why] of odd) say(`Sales of ${id}`, "refused", why);
    if (early) say("Earlier sales", "unchanged", `${n(early)} sales before ${until} left out: the past sales here already have totals up to then`);
    if (here) say("Sales posted here", "unchanged", `${n(here)} sales left out: their deliveries are posted in this app already`);
    if (noBuyer.size) say("Customers not here", "refused", `sales left out, because these are no customers here by code or name: ${some([...noBuyer])}. Add them, or name who such sales count for`);
    if (noItem.size) say("Items sold that are not here", "unchanged", `left out: ${some([...noItem])}`);
  }

  // ---- stock
  if (t.stock) {
    const { items: stock } = tallyAnswer(t.stock);
    if (!stock.length) throw new Refused("Tally gave no stock items. Is the right company open in Tally?", 422);
    const planned = new Set((ds.location_products ?? []).filter((x) => x.location === place.id).map((x) => x.product)), seen = new Set<string>(), left: string[] = [], rows: { location: string; product: string; qty: number }[] = [];
    for (const s of stock) {
      const p = product(s.name);
      if (!p || !planned.has(p.id)) { left.push(s.name); continue; }
      seen.add(p.id);
      const why = unfit(s, p.id) || (s.qty! < 0 ? `Tally has ${n(s.qty!)} in stock. Stock can't be below 0: put it right in Tally` : "");
      if (why) say(`Stock of ${p.id}`, "refused", why); else rows.push({ location: place.id, product: p.id, qty: s.qty! });
    }
    if (!rows.length && !items.some((x) => x.ref.startsWith("Stock of "))) throw new Refused(`None of Tally's ${n(stock.length)} stock items has the code or name of a product planned at ${place.name || place.id}. Tally has: ${some(stock.map((s) => s.name))}.`, 422);
    const done = takeStock(ds, rows, t.to);
    ds = done.dataset;
    items.push(...done.items.map((x) => ({ ...x, ref: `Stock of ${x.ref.split(" / ").slice(1).join(" / ")}` })));
    const missing = [...planned].filter((id) => !seen.has(id));
    if (missing.length) say("Products not in Tally", "refused", `planned at ${place.name || place.id}, and Tally has no item of their code or name, so their stock stays as it is: ${some(missing.map((id) => goods.get(id)?.name || id))}`);
    if (left.length) say("Tally's other items", "unchanged", `${n(left.length)} not planned at ${place.name || place.id}, left out: ${some(left)}`);
  }
  if (!t.stock && !t.sales) throw new Refused("The message has neither stock nor sales.", 422);
  return { dataset: ds, items };
}
