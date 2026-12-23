/** The stock ledger: what every goods movement and supplier invoice does to the value of the stock, in the order they
 *  happened. The stock valuation and the journal are both read from here, so the inventory account is always the value of
 *  the stock.
 *
 *  - standard price: stock stands at the planned unit value; what was paid above or below it is a price difference.
 *  - moving average: bought stock comes in at the order's price and leaves at the average; an invoice that differs from
 *    the order moves the average for the part still in stock, the rest is a price difference.
 *
 *  What is posted stays at the value it had that day: a movement carries the standard of its day (`standard_price`), and
 *  the opening stock its value when the books began (`opening_standards`). A price or a rate changed later is no part of
 *  the past; under standard price the stock is revalued on the day of the change. */
import type { Dataset } from "../types.ts";
import { bookedRate, sellingPriceOf, toCompanyCurrency } from "./core.ts";
import { moneyRounder } from "./money.ts";
import { challansOf, dispatchKey, thirdPartyOf } from "./outsideRecords.ts";
import { invoiceLines, isCredit } from "./purchases.ts";
import { currencyOf, r6 } from "./say.ts";
import { unitValues } from "./unitvalue.ts";

type Movement = NonNullable<Dataset["movements"]>[number] & { unit_cost?: number | null; from_bin?: string; to_bin?: string };
export type Control = "moving_average" | "standard";
export interface Bucket { location: string; product: string; qty: number; value: number; price: number; standard: number; control: Control; changes: number }
/** One posting: `amount` is what the stock account takes (+ in, − out); `rest` is where the other side goes. */
export interface Posting {
  date: string; doc: string; movement: Movement | null; what: string; location: string; product: string; reference: string | null; qty: number; amount: number; price_before: number; price_after: number;
  rest: { account: string; amount: number }[]; reverses: string | null; why?: string;
}
const REVALUED = "revaluation";
/** What the stock was worth when the books began, by place and product, as far as postings have kept it. */
export function openingStandards(ds: Dataset): Map<string, number> {
  const out = new Map<string, number>(), first = new Map<string, number>();
  for (const m of ds.movements ?? []) {
    for (const [location, by] of Object.entries(m.opening_standards ?? {})) for (const [product, v] of Object.entries(by)) if (!out.has(`${location}\u0001${product}`)) out.set(`${location}\u0001${product}`, v);
    const k = `${m.location}\u0001${m.product}`;
    if ((m.standard_price ?? 0) > 0 && !first.has(k)) first.set(k, m.standard_price!);
  }
  for (const [k, v] of first) if (!out.has(k)) out.set(k, v);
  return out;
}
export const ACCOUNT = { stock: "1400", transit: "1410", wip: "1450", received: "2110", opening: "3100", sold: "5100", scrap: "5200", count: "5210", price: "5220", own: "5240", exchange: "5250" } as const;

const round4 = (n: number) => Math.round((n + Number.EPSILON) * 1e4) / 1e4;
const OUT = new Set(["issue", "sale", "transfer_out", "scrap", "return"]);
/** What a movement does to the quantity in stock. */
export const signedQty = (m: { type: string; qty: number; reversal_of?: string | null }): number => (m.reversal_of ? -1 : 1) * (m.type === "status" ? 0 : m.type === "adjustment" ? m.qty : OUT.has(m.type) ? -Math.abs(m.qty) : Math.abs(m.qty));

export const entityOfLocation = (ds: Dataset, id: string): string => String(((ds.locations ?? []).find((l) => l.id === id) as { entity?: string } | undefined)?.entity ?? "");

export function resolveTransferPrice(ds: Dataset, seller: string, buyer: string, location: string, product: string, unitCost: number, date: string): { price: number; basis: string } {
  const rules = (ds as unknown as { transfer_prices?: Record<string, unknown>[] }).transfer_prices ?? [];
  const score = (x: Record<string, unknown>) => (x.product ? 4 : 0) + (x.seller ? 2 : 0) + (x.buyer ? 1 : 0);
  const rule = rules.filter((r) => (!r.seller || r.seller === seller) && (!r.buyer || r.buyer === buyer) && (!r.product || r.product === product) && (!r.valid_from || String(r.valid_from) <= date) && (!r.valid_to || String(r.valid_to) >= date))
    .sort((a, b) => score(b) - score(a))[0];
  const pct = (n: number) => `${Math.round(n * 1e4) / 100}%`, method = String(rule?.method ?? "cost_plus");
  if (rule && method === "fixed" && typeof rule.price === "number") return { price: round4(rule.price), basis: "fixed price" };
  if (rule && method === "cost_plus") { const up = Number(rule.markup ?? rule.pct ?? 0); return { price: round4(unitCost * (1 + up)), basis: `cost + ${pct(up)}` }; }
  if (rule && method === "resale_minus") { const off = Number(rule.markup ?? rule.margin ?? rule.pct ?? 0); return { price: round4(Math.max(0, (sellingPriceOf(ds, location, product) ?? unitCost) * (1 - off))), basis: `selling − ${pct(off)}` }; }
  return { price: round4(unitCost), basis: rule ? "at cost: the transfer price has no figure" : "at cost: no transfer price" };
}

export const defaultControl = (ds: Dataset): Control => ((ds.execution?.price_control ?? (ds.settings as { valuation_control?: string } | undefined)?.valuation_control) === "standard" ? "standard" : "moving_average");

/** Every posting, and where it left the stock. `books`: each company of a group on its own, or the group as one. */
export function stockLedger(ds: Dataset, books: "entity" | "group") {
  const currency = currencyOf(ds), round = moneyRounder(currency), fallback = defaultControl(ds), state = new Map<string, Bucket>(), lines = invoiceLines(ds);
  const worth = unitValues(ds), kept = openingStandards(ds);
  const bucket = (location: string, product: string): Bucket => {
    const k = `${location}\u0001${product}`;
    let b = state.get(k);
    if (!b) {
      const own = ((ds.products ?? []).find((x) => x.id === product) as { price_control?: string } | undefined)?.price_control, standard = kept.get(k) ?? worth(location, product).value;
      const qty = (ds.location_products ?? []).find((x) => x.location === location && x.product === product)?.on_hand ?? 0;
      state.set(k, b = { location, product, qty, value: 0, price: standard, standard, control: own === "standard" || own === "moving_average" ? own : fallback, changes: 0 });
    }
    return b;
  };
  for (const lp of ds.location_products ?? []) bucket(lp.location, lp.product);
  const moves = (ds.movements ?? []).filter((m) => m.location && m.product && m.type !== "status" && Math.abs(m.qty) > 1e-9) as Movement[];
  // what there was before the first movement: the stock now less everything since
  for (const m of moves) { const b = bucket(m.location, m.product); b.qty = r6(b.qty - signedQty(m)); }
  const opening = [...state.values()].map((b) => { b.qty = Math.max(0, b.qty); b.value = round(b.qty * b.price); return { ...b }; });

  const postings: Posting[] = [], done = new Map<string, Posting>(), transit = new Map<string, { qty: number; price: number }>();
  const making = new Set([...(ds.receipts ?? []), ...(ds.closed_orders ?? [])].filter((r) => r.kind === "production").map((r) => r.id)), fromCustomer = new Set((ds.returns ?? []).flatMap((r) => r.movements ?? []));
  /** Shipments between places by movement: what they cost the sender, and what one unit was sold on for. */
  const shipped = new Map<string, { cost: number; price: number; basis: string }>(), totals = { intercompany_sales: 0, intercompany_cost: 0 };
  const billedAt = new Map((ds.intercompany_invoices ?? []).filter((i) => !i.cancelled && i.kind !== "credit_note").flatMap((i) => i.lines.map((l) => [l.movement, l.price] as const)));
  /** Goods on the way: more or less of them, at `each`; the average price stays right when a shipment is taken back. */
  const onTheWay = (order: string, n: number, each: number) => {
    const t = transit.get(order) ?? { qty: 0, price: 0 }, qty = Math.max(0, r6(t.qty + n));
    transit.set(order, { qty, price: qty > 1e-9 ? (t.qty * t.price + n * each) / qty : t.price });
  };

  /** What is owed for goods and not billed, order by order: each delivery at what it was booked at. A negative one is billed
   *  and not here: the bill came first, or the goods went back. The bill that comes next, or the goods, clear it at its own
   *  rate, so nothing is left over whatever the currency does in between. */
  interface Open { doc: string; qty: number; value: number }
  const accounts = new Map<string, { open: Open[]; bills: { qty: number; value: number; rate: number }[]; got: number; worth: number }>();
  const account = (order: string) => { let a = accounts.get(order); if (!a) accounts.set(order, a = { open: [], bills: [], got: 0, worth: 0 }); return a; };
  /** What a unit received on this order was booked at, on average. */
  const averageOf = (order: string): number | null => { const a = account(order); return a.got > 1e-9 ? a.worth / a.got : null; };
  /** Clears up to `qty` of what is open on one side: the delivery of just that quantity, else the oldest first. */
  const match = (order: string, side: 1 | -1, qty: number): { value: number; missing: number } => {
    const a = account(order), exact = a.open.find((o) => Math.abs(o.qty - side * qty) < 1e-6);
    let left = qty, value = 0;
    for (const o of exact ? [exact] : a.open) {
      if (o.qty * side <= 0 || left <= 1e-9) continue;
      const q = Math.min(left, Math.abs(o.qty)), v = Math.abs(o.qty) - q > 1e-9 ? round(Math.abs(o.value) * q / Math.abs(o.qty)) : Math.abs(o.value);
      o.qty = r6(o.qty - side * q); o.value = round(o.value - side * v);
      left = r6(left - q); value = round(value + v);
    }
    a.open = a.open.filter((o) => Math.abs(o.qty) > 1e-9);
    return { value, missing: left > 1e-9 ? left : 0 };
  };
  /** Goods in, or goods sent back (a negative quantity): what that makes us owe. */
  const come = (order: string, doc: string, qty: number, unit: number): number => {
    const a = account(order), side = qty > 0 ? 1 : -1, hit = match(order, qty > 0 ? -1 : 1, Math.abs(qty)), rest = side * round(hit.missing * unit), owed = round(side * hit.value + rest);
    if (hit.missing > 0) a.open.push({ doc, qty: side * hit.missing, value: rest });
    if (qty > 0) { a.got = r6(a.got + qty); a.worth = round(a.worth + owed); }
    return owed;
  };
  /** A delivery or a return taken back, booked at `value`. What was billed of it is matched with what else came: the answer
   *  is what those goods were booked at less. */
  const takeBack = (order: string, doc: string, qty: number, value: number): number => {
    const a = account(order), side = qty > 0 ? 1 : -1, own = a.open.find((o) => o.doc === doc);
    a.open = a.open.filter((o) => o !== own);
    if (qty > 0) { a.got = Math.max(0, r6(a.got - qty)); a.worth = round(a.worth - value); }
    const used = r6(Math.abs(qty) - Math.abs(own?.qty ?? 0)), worth = round(Math.abs(value) - Math.abs(own?.value ?? 0));
    if (used <= 1e-9) return 0;
    const hit = match(order, side, used), again = round(worth * hit.missing / used);
    if (hit.missing > 0) a.open.push({ doc: `${doc} taken back`, qty: -side * hit.missing, value: -side * again });
    return round(side * (worth - again - hit.value));
  };
  const rebooked = (more: number) => (more ? [{ account: ACCOUNT.received, amount: -more }, { account: ACCOUNT.price, amount: more }] : []);
  const openFor = (order: string) => { const { open } = account(order); return { qty: r6(open.reduce((t, o) => t + o.qty, 0)), value: round(open.reduce((t, o) => t + o.value, 0)) }; };

  /** Books a posting: `amount` onto the stock, the other side on `rest`. A value left on no stock is a price difference. */
  const book = (p: Omit<Posting, "price_before" | "price_after">, b: Bucket) => {
    const before = b.price;
    b.qty = Math.max(0, r6(b.qty + p.qty));
    if (b.control === "standard") b.value = round(b.value + p.amount);
    else {
      const value = round(b.value + p.amount), stray = b.qty < 1e-9 ? value : value < 0 ? round(value - b.qty * before) : 0;
      if (stray) { p.amount = round(p.amount - stray); p.rest = [...p.rest, { account: ACCOUNT.price, amount: stray }]; p.why ??= "Value left when the last of the stock went"; }
      b.value = round(value - stray);
      if (b.qty > 1e-9) b.price = round4(b.value / b.qty);
      if (Math.abs(b.price - before) > 1e-4) b.changes += 1;
    }
    const full: Posting = { ...p, rest: p.rest.filter((r) => Math.abs(r.amount) > 0.0005), price_before: round4(before), price_after: round4(b.price) };
    postings.push(full);
    if (p.movement) done.set(p.movement.id, full);
  };

  const move = (m: Movement) => {
    const b = bucket(m.location, m.product), qty = signedQty(m), ref = m.reference ?? null, at = { date: m.date, doc: m.id, movement: m, location: m.location, product: m.product, reference: ref, qty, reverses: null as string | null };
    const undone = /^Reversal of (.+)$/.exec(m.note ?? "")?.[1], first = undone ? done.get(undone) : undefined;
    if (first) {   // the first posting turned round, in the same accounts
      const owed = first.rest.find((r) => r.account === ACCOUNT.received), more = owed && ref ? takeBack(ref, first.doc, first.qty, -owed.amount) : 0;
      const sent = shipped.get(first.doc), way = first.rest.find((r) => r.account === ACCOUNT.transit);
      if (way && ref) onTheWay(ref, first.qty > 0 ? first.qty : -Math.abs(first.qty), Math.abs(way.amount / first.qty));
      if (sent) { totals.intercompany_sales -= Math.abs(qty) * sent.price; totals.intercompany_cost -= Math.abs(qty) * sent.cost; shipped.delete(first.doc); }
      const back = b.control === "standard" ? round(qty * b.standard) : -first.amount, gone = round(-first.amount - back);   // the standard may have moved since
      return book({ ...at, what: "reversal", reverses: first.doc, amount: back, rest: [...first.rest.map((r) => ({ ...r, amount: -r.amount })), { account: ACCOUNT.price, amount: gone }, ...rebooked(more)], why: first.why }, b);
    }
    const out = round(-Math.abs(qty) * b.price);
    if (m.type === "receipt" && ref && transit.has(ref)) {
      const t = transit.get(ref)!, worth = round(qty * t.price);
      t.qty = Math.max(0, r6(t.qty - qty));
      const value = b.control === "standard" ? round(qty * b.standard) : worth;
      return book({ ...at, what: "transfer in", amount: value, rest: [{ account: ACCOUNT.transit, amount: -worth }, { account: ACCOUNT.price, amount: round(worth - value) }], why: "Transferred at a value other than the standard" }, b);
    }
    if (m.type === "receipt" && ref && making.has(ref)) {
      const v = round(qty * (m.unit_cost || (b.control === "standard" ? b.standard : m.standard_price || b.standard)));
      return book({ ...at, what: "production receipt", amount: v, rest: [{ account: ACCOUNT.wip, amount: -v }] }, b);
    }
    if (m.type === "receipt" && fromCustomer.has(m.id)) { const v = round(qty * b.price); return book({ ...at, what: "returned by a customer", amount: v, rest: [{ account: ACCOUNT.sold, amount: -v }] }, b); }
    if (!ref && m.type === "receipt") { const v = round(qty * (b.control === "standard" ? b.standard : m.unit_cost || b.price)); return book({ ...at, what: "goods without an order", amount: v, rest: [{ account: ACCOUNT.own, amount: -v }] }, b); }
    if (m.type === "receipt" || (m.type === "return" && ref && lines.has(ref))) {
      // bought goods in, or back to the supplier: owed at the order's price, in stock at the price the books hold
      // (what goes back goes back at what it came in at: the currency has no part in it)
      const l = ref ? lines.get(ref) : undefined, unit = (qty < 0 && ref ? averageOf(ref) : null) ?? (m.unit_cost || (l?.price ? toCompanyCurrency(ds, l.price, l.currency) : 0) || b.price), owed = ref ? come(ref, m.id, qty, unit) : round(qty * unit), value = b.control === "standard" ? round(qty * b.standard) : qty > 0 ? owed : out;
      return book({ ...at, what: qty > 0 ? "goods receipt" : "returned to supplier", amount: value, rest: [{ account: ACCOUNT.received, amount: -owed }, { account: ACCOUNT.price, amount: round(owed - value) }],
        why: qty > 0 ? `Order price (${round(unit)}) against the standard (${round(b.standard)})` : `Sent back at the order's price (${round(unit)}), in stock at ${round(b.price)}` }, b);
    }
    if (m.type === "transfer_out") {
      const to = (ds.receipts ?? []).find((r) => r.id === ref) ?? (ds.closed_orders ?? []).find((c) => c.id === ref), from = entityOfLocation(ds, m.location), dest = to ? entityOfLocation(ds, to.location) : from, cost = b.price;
      const deal = from === dest ? { price: cost, basis: "at cost" } : resolveTransferPrice(ds, from, dest, to!.location, m.product, cost, m.date), invoiced = from === dest ? undefined : billedAt.get(m.id), price = invoiced ?? deal.price, n = Math.abs(qty);
      const each = books === "group" ? cost : price;
      if (ref) onTheWay(ref, n, each);
      if (from !== dest) { shipped.set(m.id, { cost, price, basis: invoiced == null ? deal.basis : "as billed" }); totals.intercompany_sales += n * price; totals.intercompany_cost += n * cost; }
      return book({ ...at, what: "transfer out", amount: out, rest: [{ account: ACCOUNT.transit, amount: round(n * each) }, { account: ACCOUNT.sold, amount: round(-out - n * each) }] }, b);
    }
    const [what, account] = m.type === "opening" ? ["opening", ACCOUNT.opening] : m.type === "issue" ? (ref ? ["issue", ACCOUNT.wip] : ["taken for own use", ACCOUNT.own]) : m.type === "sale" ? ["sale", ACCOUNT.sold] : m.type === "scrap" ? ["scrap", ACCOUNT.scrap] : m.type === "return" ? ["returned", ACCOUNT.price] : ["count difference", ACCOUNT.count];
    const v = qty > 0 ? round(qty * (b.control === "standard" ? b.standard : m.unit_cost || b.price)) : out;
    book({ ...at, what, amount: v, rest: [{ account, amount: -v }] }, b);
  };

  /** An invoice clears what is owed for the goods it bills, at what they were booked at; anything else on it changes what
   *  they cost. A credit memo takes a bill back: what the currency did since is an exchange gain or loss, never a change to
   *  the goods that were kept. */
  const invoice = (i: NonNullable<Dataset["supplier_invoices"]>[number]) => {
    const cur = i.currency || currency, sign = isCredit(i.kind) ? -1 : 1, counts = i.kind !== "subsequent_debit" && i.kind !== "subsequent_credit", worth = (i.lines ?? []).map((l) => l.qty * l.price), sum = worth.reduce((a, b) => a + b, 0);
    const rate = bookedRate(ds, { currency: cur, fx_rate: i.fx_rate });
    let freight = round((i.delivery_costs ?? 0) * rate);
    (i.lines ?? []).forEach((l, n) => {
      const line = lines.get(l.order), of = account(l.order), costs = n === i.lines.length - 1 ? freight : round((i.delivery_costs ?? 0) * rate * (sum > 0 ? worth[n] / sum : 1 / i.lines.length)), billed = round(worth[n] * rate) + costs;
      freight = round(freight - costs);
      let clears = 0, moves = l.qty, other = 0, exchange = 0;   // `moves`: units here whose cost this changes; `other`: what the rest of them differ by
      if (counts && sign > 0) {
        const hit = match(l.order, 1, l.qty), each = line?.price ? ((line.currency || currency) === cur ? line.price * rate : toCompanyCurrency(ds, line.price, line.currency)) : averageOf(l.order) ?? (l.qty ? billed / l.qty : 0), ahead = round(hit.missing * each);
        clears = round(hit.value + ahead); moves = r6(l.qty - hit.missing); other = l.qty > 1e-9 ? round((billed * hit.missing) / l.qty - ahead) : 0;
        if (hit.missing > 0) of.open.push({ doc: i.id, qty: -hit.missing, value: -ahead });   // billed before they came
        of.bills.push({ qty: l.qty, value: clears, rate });
      } else if (counts) {
        const hit = match(l.order, -1, l.qty);
        let left = l.qty, was = 0;
        while (left > 1e-9 && of.bills.length) {   // the last bill is the one taken back
          const b = of.bills[of.bills.length - 1], q = Math.min(left, b.qty), v = b.qty - q > 1e-9 ? round(b.value * q / b.qty) : b.value;
          exchange += q * l.price * (rate - b.rate); was += v; left = r6(left - q); b.qty = r6(b.qty - q); b.value = round(b.value - v);
          if (b.qty <= 1e-9) of.bills.pop();
        }
        const each = l.qty - left > 1e-9 ? was / (l.qty - left) : averageOf(l.order) ?? (line?.price ? toCompanyCurrency(ds, line.price, line.currency) : l.qty ? billed / l.qty : 0), again = round(hit.missing * each);
        clears = round(hit.value + again); moves = hit.missing; exchange = round(exchange);
        other = l.qty > 1e-9 ? round(hit.value - ((billed - exchange) * (l.qty - hit.missing)) / l.qty) : 0;   // those went back: nothing here changes
        if (hit.missing > 0) of.open.push({ doc: i.id, qty: hit.missing, value: again });   // here, and owed once more until the right bill comes
      }
      const diff = round(sign * (billed - clears) + exchange), place = line?.location ?? (ds.movements ?? []).find((m) => m.reference === l.order && m.product === l.product)?.location;
      const base = { date: i.date, doc: i.id, movement: null, location: place ?? "", product: l.product, reference: l.order, qty: 0, reverses: null, what: "invoice" }, sides = [{ account: ACCOUNT.received, amount: round(sign * clears) }, { account: ACCOUNT.exchange, amount: -exchange }].filter((r) => r.amount);
      if (!place) { postings.push({ ...base, amount: 0, price_before: 0, price_after: 0, rest: [...sides, { account: ACCOUNT.price, amount: diff }] }); return; }
      const b = bucket(place, l.product), stock = b.control === "standard" || moves <= 1e-9 ? 0 : round((diff - other) * Math.min(1, b.qty / moves));
      book({ ...base, amount: stock, rest: [...sides, { account: ACCOUNT.price, amount: round(diff - stock) }],
        why: b.control === "standard" ? `Invoiced at ${round(l.qty ? billed / l.qty : 0)} against ${round(l.qty ? clears / l.qty : 0)} on the order` : "Invoiced at another price than the order; this part was no longer in stock" }, b);
    });
  };

  /** Work and goods owed for that never came into stock: a job worker's charge adds to the run, a dispatch straight to the customer is sold. */
  const owe = (date: string, doc: string, order: string, on: string, l: { product: string; qty: number; unit: number }, side: string, what: string) => () => {
    const owed = come(order, doc, l.qty, l.unit);
    postings.push({ date, doc, movement: null, location: "", product: l.product, reference: on, qty: l.qty, reverses: null, what, amount: 0, price_before: 0, price_after: 0, rest: [{ account: side, amount: owed }, { account: ACCOUNT.received, amount: -owed }] });
  };
  const undo = (date: string, doc: string) => () => {   // a posting without stock taken back, in the same accounts
    const p = postings.find((x) => x.doc === doc && !x.reverses);
    if (!p) return;
    const more = takeBack(p.reference ?? "", doc, p.qty, -(p.rest.find((r) => r.account === ACCOUNT.received)?.amount ?? 0));
    postings.push({ ...p, date, qty: -p.qty, reverses: doc, rest: [...p.rest.map((r) => ({ ...r, amount: -r.amount })), ...rebooked(more)] });
  };
  const outside = [
    ...challansOf(ds).filter((c) => !c.cancelled && c.charge > 0).flatMap((c) => c.returns!.map((r, n) => ({ r, n })).filter(({ r }) => r.kind === "processed" && r.qty > 0)
      .map(({ r, n }) => ({ date: r.date, rank: 0, run: owe(r.date, `${c.id}#${n + 1}`, c.id, c.order, { product: r.product, qty: r.qty, unit: c.charge }, ACCOUNT.wip, "job charge") }))),
    ...thirdPartyOf(ds).flatMap((o) => o.shipments!.map((s, n) => ({ date: s.date, rank: 0, run: owe(s.date, dispatchKey(o.id, n), o.id, o.id, { product: o.product, qty: s.qty, unit: o.cost * bookedRate(ds, { currency: o.currency, fx_rate: s.fx_rate }) }, ACCOUNT.sold, "third-party dispatch") }))),
    ...thirdPartyOf(ds).flatMap((o) => o.shipments!.flatMap((s, n) => (s.reversed_on ? [{ date: s.reversed_on, rank: 2, run: undo(s.reversed_on, dispatchKey(o.id, n)) }] : []))),
  ];

  /** Under standard price the stock follows the standard from the day the books first show the new one, or from today. */
  const revalue = (location: string, product: string, date: string, standard: number) => () => {
    const b = bucket(location, product), was = b.standard, amount = round(b.qty * standard - b.value);
    b.standard = standard;
    if (b.control === "standard") b.price = standard;
    if (b.control !== "standard" || Math.abs(standard - was) < 1e-9 || !amount) return;
    b.changes += 1;
    b.value = round(b.value + amount);
    postings.push({ date, doc: `REVAL ${date} ${location} ${product}`, movement: null, what: REVALUED, location, product, reference: null, qty: 0, amount, price_before: round4(was), price_after: round4(standard), rest: [{ account: ACCOUNT.price, amount: -amount }], reverses: null, why: `The standard changed from ${round(was)} to ${round(standard)}` });
  };
  const standards = new Map<string, { value: number; date: string }>(), revaluations: { date: string; rank: number; run: () => void }[] = [];
  let last = ds.settings?.planning_start ?? "";
  for (const m of moves) {
    const k = `${m.location}\u0001${m.product}`, value = m.standard_price ?? 0, b = state.get(k)!;
    if (m.date > last) last = m.date;
    if (value <= 0) continue;
    const now = standards.get(k) ?? { value: b.standard, date: "" }, date = m.date > now.date ? m.date : now.date;
    if (Math.abs(value - now.value) > 1e-9) revaluations.push({ date, rank: -1, run: revalue(m.location, m.product, date, value) });
    standards.set(k, { value, date });
  }
  for (const b of state.values()) {
    const today = worth(b.location, b.product).value, now = standards.get(`${b.location}\u0001${b.product}`)?.value ?? b.standard;
    if (today > 0 && Math.abs(today - now) > 1e-9) revaluations.push({ date: last, rank: 3, run: revalue(b.location, b.product, last, today) });
  }

  const events: { date: string; rank: number; run: () => void }[] = [...outside, ...revaluations, ...moves.map((m) => ({ date: m.date, rank: 0, run: () => move(m) })), ...(ds.supplier_invoices ?? []).filter((i) => !i.cancelled).map((i) => ({ date: i.date, rank: 1, run: () => invoice(i) }))];
  for (const e of events.map((x, n) => ({ ...x, n })).sort((a, b) => a.date.localeCompare(b.date) || a.rank - b.rank || a.n - b.n)) e.run();
  return { control: fallback, opening, postings, stock: state, openFor, shipped, in_transit: round([...transit.values()].reduce((s, t) => s + t.qty * t.price, 0)), intercompany_sales: round(totals.intercompany_sales), intercompany_cost: round(totals.intercompany_cost) };
}
