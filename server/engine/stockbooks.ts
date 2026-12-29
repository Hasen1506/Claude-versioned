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
import { invoiceLines, isCredit, rateKnown, supplierInvoiceTotals } from "./purchases.ts";
import { reversalTarget, signedQty } from "./reversals.ts";
import { currencyOf, r6 } from "./say.ts";
import { unitValues } from "./unitvalue.ts";

export { signedQty };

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

/** What a bill puts here is taken back here when it is cancelled; the rest of it is a price difference. */
const OWN = new Set<string>([ACCOUNT.received, ACCOUNT.transit, ACCOUNT.exchange]);
const round4 = (n: number) => {
  if (!Number.isFinite(n)) return n;
  const scaled = Math.abs(n) * 1e4;
  const rounded = (Math.sign(n) * Math.round(scaled + Math.max(Number.EPSILON, scaled * 8 * Number.EPSILON))) / 1e4;
  return rounded === 0 ? 0 : rounded;
};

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

/** The day a supplier's bill is in the books: its own, or a later one when it came after goods of a later day were booked. */
export const bookedOn = (i: { date: string; booked_on?: string | null }): string => (i.booked_on && i.booked_on > i.date ? i.booked_on : i.date);

/** Every posting, and where it left the stock. `books`: each company of a group on its own, or the group as one. */
export function stockLedger(ds: Dataset, books: "entity" | "group") {
  const currency = currencyOf(ds), round = moneyRounder(currency), fallback = defaultControl(ds), lines = invoiceLines(ds);
  /** The books so far. A bill that is cancelled was never entered: they are worked out once more without it, see `cancel`. */
  const none = () => ({ state: new Map<string, Bucket>(), done: new Map<string, Posting>(), transit: new Map<string, { qty: number; price: number }>(), accounts: new Map<string, Account>(), postings: [] as Posting[],
    /** What has been turned round of a posting so far. */
    turned: new Map<string, { qty: number; amount: number; rest: number[] }>(),
    /** Shipments between places by movement: what they cost the sender, and what one unit was sold on for. */
    shipped: new Map<string, { cost: number; price: number; basis: string; product: string }>(), totals: new Map<string, { sales: number; cost: number }>() });
  interface Open { doc: string; qty: number; value: number; plain: number }   // `plain`: at the order's price, without what a bill put on top
  interface Bill { qty: number; value: number; rate: number; currency: string }
  interface Account { open: Open[]; bills: Bill[]; got: number; worth: number; came: Map<string, { qty: number; plain: number }> }
  let now = none();
  const worth = unitValues(ds), kept = openingStandards(ds);
  const bucket = (location: string, product: string): Bucket => {
    const k = `${location}\u0001${product}`;
    let b = now.state.get(k);
    if (!b) {
      const own = ((ds.products ?? []).find((x) => x.id === product) as { price_control?: string } | undefined)?.price_control, standard = kept.get(k) ?? worth(location, product).value;
      const qty = (ds.location_products ?? []).find((x) => x.location === location && x.product === product)?.on_hand ?? 0;
      now.state.set(k, b = { location, product, qty, value: 0, price: standard, standard, control: own === "standard" || own === "moving_average" ? own : fallback, changes: 0 });
    }
    return b;
  };
  for (const lp of ds.location_products ?? []) bucket(lp.location, lp.product);
  const moves = (ds.movements ?? []).filter((m) => m.location && m.product && m.type !== "status" && Math.abs(m.qty) > 1e-9) as Movement[];
  // what there was before the first movement: the stock now less everything since
  for (const m of moves) { const b = bucket(m.location, m.product); b.qty = r6(b.qty - signedQty(m)); }
  const opening = [...now.state.values()].map((b) => { b.qty = Math.max(0, b.qty); b.value = round(b.qty * b.price); return { ...b }; });

  /** Every posting as it was made, and by document what it was before any bill was cancelled. */
  const postings: Posting[] = [], first = new Map<string, Posting>();
  const making = new Set([...(ds.receipts ?? []), ...(ds.closed_orders ?? [])].filter((r) => r.kind === "production").map((r) => r.id)), fromCustomer = new Set((ds.returns ?? []).flatMap((r) => r.movements ?? [])), customerReturns = new Set((ds.returns ?? []).map((r) => r.id));
  const billedAt = new Map((ds.intercompany_invoices ?? []).filter((i) => !i.cancelled && i.kind !== "credit_note").flatMap((i) => i.lines.map((l) => [l.movement, l.price] as const)));
  /** Goods on the way: more or less of them, at `each`; the average price stays right when a shipment is taken back. */
  const onTheWay = (order: string, n: number, each: number) => {
    const t = now.transit.get(order) ?? { qty: 0, price: 0 }, qty = Math.max(0, r6(t.qty + n));
    now.transit.set(order, { qty, price: qty > 1e-9 ? (t.qty * t.price + n * each) / qty : t.price });
  };

  /** What is owed for goods and not billed, order by order: each delivery at what it was booked at. A negative one is billed
   *  and not here: the bill came first, or the goods went back. The bill that comes next, or the goods, clear it at its own
   *  rate, so nothing is left over whatever the currency does in between. */
  const account = (order: string) => { let a = now.accounts.get(order); if (!a) now.accounts.set(order, a = { open: [], bills: [], got: 0, worth: 0, came: new Map() }); return a; };
  /** What a unit received on this order was booked at, on average, at the order's price. */
  const averageOf = (order: string): number | null => { const a = account(order); return a.got > 1e-9 ? a.worth / a.got : null; };
  /** Takes `q` units off an open entry, and says what they stood at. */
  const part = (o: Open, q: number) => {
    const all = Math.abs(o.qty) - q <= 1e-9, side = Math.sign(o.qty), of = (n: number) => (all ? Math.abs(n) : round(Math.abs(n) * q / Math.abs(o.qty))), value = of(o.value), plain = of(o.plain);
    o.qty = r6(o.qty - side * q); o.value = round(o.value - side * value); o.plain = round(o.plain - side * plain);
    return { value, plain };
  };
  /** Clears up to `qty` of what is open on one side: the delivery of just that quantity, else the oldest first. */
  const match = (order: string, side: 1 | -1, qty: number): { value: number; plain: number; missing: number } => {
    const a = account(order), exact = a.open.find((o) => Math.abs(o.qty - side * qty) < 1e-6);
    let left = qty, value = 0, plain = 0;
    for (const o of exact ? [exact] : a.open) {
      if (o.qty * side <= 0 || left <= 1e-9) continue;
      const q = Math.min(left, Math.abs(o.qty)), of = part(o, q);
      left = r6(left - q); value = round(value + of.value); plain = round(plain + of.plain);
    }
    a.open = a.open.filter((o) => Math.abs(o.qty) > 1e-9);
    return { value, plain, missing: left > 1e-9 ? left : 0 };
  };
  /** Goods in, or goods sent back (a negative quantity): what that makes us owe. */
  const come = (order: string, doc: string, qty: number, unit: number): number => {
    const a = account(order), side = qty > 0 ? 1 : -1, hit = match(order, qty > 0 ? -1 : 1, Math.abs(qty)), rest = side * round(hit.missing * unit), owed = round(side * hit.value + rest);
    if (hit.missing > 0) a.open.push({ doc, qty: side * hit.missing, value: rest, plain: rest });
    if (qty > 0) { const plain = round(hit.plain + rest); a.got = r6(a.got + qty); a.worth = round(a.worth + plain); a.came.set(doc, { qty, plain }); }
    return owed;
  };
  /** A delivery or a return taken back, or a part of what is left of it (`whole`), that was booked at `value`. What was billed of it is matched with
   *  what else came: the answer is what those goods were booked at less. */
  const takeBack = (order: string, doc: string, qty: number, value: number, whole = Math.abs(qty)): number => {
    const a = account(order), side = qty > 0 ? 1 : -1, n = Math.abs(qty), own = a.open.find((o) => o.doc === doc && Math.sign(o.qty) === side), came = a.came.get(doc);
    let gone = Math.abs(value);
    if (qty > 0) {
      if (came) { gone = came.qty - n > 1e-9 ? round(came.plain * n / came.qty) : came.plain; came.qty = r6(came.qty - n); came.plain = round(came.plain - gone); }
      a.got = Math.max(0, r6(a.got - n)); a.worth = round(a.worth - gone);
    }
    const mine = whole - n > 1e-9 ? r6((Math.min(whole, Math.abs(own?.qty ?? 0)) * n) / whole) : Math.min(n, Math.abs(own?.qty ?? 0)), off = own && mine > 1e-9 ? part(own, mine) : { value: 0, plain: 0 };
    a.open = a.open.filter((o) => Math.abs(o.qty) > 1e-9);
    const used = r6(n - mine), worth = round(Math.abs(value) - off.value);
    if (used <= 1e-9) return 0;
    const hit = match(order, side, used), again = round(worth * hit.missing / used);
    if (hit.missing > 0) a.open.push({ doc: `${doc} taken back`, qty: -side * hit.missing, value: -side * again, plain: -side * round((gone - off.plain) * hit.missing / used) });
    return round(side * (worth - again - hit.value));
  };
  const rebooked = (more: number) => (more ? [{ account: ACCOUNT.received, amount: -more }, { account: ACCOUNT.price, amount: more }] : []);
  const openFor = (order: string) => { const { open } = account(order); return { qty: r6(open.reduce((t, o) => t + o.qty, 0)), value: round(open.reduce((t, o) => t + o.value, 0)) }; };

  /** Books a posting: `amount` onto the stock, the other side on `rest`. A value left on no stock is a price difference. */
  const book = (p: Omit<Posting, "price_before" | "price_after">, b: Bucket) => {
    const before = b.price;
    b.qty = Math.max(0, r6(b.qty + p.qty));
    if (b.control === "standard") {
      const expected = round(b.qty * b.standard);
      const rawValue = round(b.value + p.amount);
      const stray = round(rawValue - expected);
      if (Math.abs(stray) > 0.0005) {
        p.amount = round(p.amount - stray);
        p.rest = [...p.rest, { account: ACCOUNT.price, amount: stray }];
        p.why ??= "Stock quantity clamped at zero under standard price";
      }
      b.value = expected;
    } else {
      const value = round(b.value + p.amount), stray = b.qty < 1e-9 ? value : value < 0 ? round(value - b.qty * before) : 0;
      if (stray) { p.amount = round(p.amount - stray); p.rest = [...p.rest, { account: ACCOUNT.price, amount: stray }]; p.why ??= "Value left when the last of the stock went"; }
      b.value = round(value - stray);
      if (b.qty > 1e-9) b.price = round4(b.value / b.qty);
      if (Math.abs(b.price - before) > 1e-4) b.changes += 1;
    }
    const full: Posting = { ...p, rest: p.rest.filter((r) => Math.abs(r.amount) > 0.0005), price_before: round4(before), price_after: round4(b.price) };
    post(full);
  };
  /** Into the books, and unless they are only worked out once more, among the postings as they were made. A posting turned round after a bill was cancelled gives
   *  back what it had put elsewhere with the bill still in it: the cancelling left that as a price difference. */
  let again = false;
  const post = (p: Posting) => {
    now.postings.push(p);
    const was = p.reverses ? first.get(p.reverses) : undefined, clean = was && now.done.get(p.reverses!);
    if (p.what !== "invoice") now.done.set(p.doc, p);
    if (again) return;
    if (!was || !clean) { if (p.what !== "invoice") first.set(p.doc, p); postings.push(p); return; }
    const all = now.turned.get(p.reverses!)?.qty ?? Math.abs(p.qty), part = (n: number, q: number) => round((n * q) / Math.abs(was.qty)), of = (x: Posting, a: string) => x.rest.reduce((t, r) => t + (r.account === a ? r.amount : 0), 0);
    const more = [...new Set([...was.rest, ...clean.rest].map((r) => r.account))].filter((a) => !OWN.has(a)).map((a) => { const n = of(clean, a) - of(was, a); return { account: a, amount: round(part(n, all) - part(n, all - Math.abs(p.qty))) }; }).filter((r) => r.amount);
    postings.push({ ...p, rest: [...p.rest, ...more, { account: ACCOUNT.price, amount: round(-more.reduce((t, r) => t + r.amount, 0)) }].filter((r) => r.amount) });
    first.set(p.doc, postings.at(-1)!);
  };

  const between = (product: string, sales: number, cost: number) => { const t = now.totals.get(product) ?? { sales: 0, cost: 0 }; now.totals.set(product, { sales: t.sales + sales, cost: t.cost + cost }); };
  const move = (m: Movement) => {
    const b = bucket(m.location, m.product), qty = signedQty(m), ref = m.reference ?? null, at = { date: m.date, doc: m.id, movement: m, location: m.location, product: m.product, reference: ref, qty, reverses: null as string | null };
    const undone = reversalTarget(m), first = undone ? now.done.get(undone) : undefined, turned = now.turned;
    if (first) {   // the first posting turned round, in the same accounts; in parts when the goods stand in more than one kind of stock
      const whole = Math.abs(first.qty), before = turned.get(first.doc) ?? { qty: 0, amount: 0, rest: first.rest.map(() => 0) }, n = Math.min(Math.abs(qty), r6(whole - before.qty)), last = whole - before.qty - n <= 1e-6;
      const share = (all: number, had: number) => (last ? round(all - had) : round((all * n) / whole)), amount = share(first.amount, before.amount), rest = first.rest.map((x, k) => ({ ...x, amount: share(x.amount, before.rest[k]) }));
      const cent = round(-amount - rest.reduce((t, x) => t + x.amount, 0));
      if (cent && rest.length) rest[0].amount = round(rest[0].amount + cent);
      turned.set(first.doc, { qty: r6(before.qty + n), amount: round(before.amount + amount), rest: rest.map((x, k) => round(x.amount + before.rest[k])) });
      const owed = rest.find((x) => x.account === ACCOUNT.received), more = owed && ref ? takeBack(ref, first.doc, Math.sign(first.qty) * n, -owed.amount, r6(whole - before.qty)) : 0;
      const sent = now.shipped.get(first.doc), way = first.rest.find((x) => x.account === ACCOUNT.transit);
      if (way && ref) onTheWay(ref, Math.sign(first.qty) * n, Math.abs(way.amount / first.qty));
      if (sent) { between(m.product, -n * sent.price, -n * sent.cost); if (last) now.shipped.delete(first.doc); }
      const back = b.control === "standard" ? round(qty * b.standard) : -amount, gone = round(-amount - back);   // the standard may have moved since
      return book({ ...at, what: "reversal", reverses: first.doc, amount: back, rest: [...rest.map((x) => ({ ...x, amount: -x.amount })), { account: ACCOUNT.price, amount: gone }, ...rebooked(more)], why: first.why }, b);
    }
    const out = round(-Math.abs(qty) * b.price);
    if (m.type === "receipt" && ref && now.transit.has(ref)) {
      const t = now.transit.get(ref)!, worth = round(qty * t.price);
      t.qty = Math.max(0, r6(t.qty - qty));
      const value = b.control === "standard" ? round(qty * b.standard) : worth;
      return book({ ...at, what: "transfer in", amount: value, rest: [{ account: ACCOUNT.transit, amount: -worth }, { account: ACCOUNT.price, amount: round(worth - value) }], why: "Transferred at a value other than the standard" }, b);
    }
    if (m.type === "receipt" && ref && making.has(ref)) {
      const actual = round(qty * (m.unit_cost || (b.control === "standard" ? b.standard : m.standard_price || b.standard)));
      const value = b.control === "standard" ? round(qty * b.standard) : actual;
      const diff = round(actual - value);
      return book({ ...at, what: "production receipt", amount: value, rest: [{ account: ACCOUNT.wip, amount: -actual }, ...(diff ? [{ account: ACCOUNT.price, amount: diff }] : [])],
        ...(diff ? { why: `Production cost (${round(qty ? actual / qty : 0)}) against the standard (${round(b.standard)})` } : {}) }, b);
    }
    if (m.type === "receipt" && (fromCustomer.has(m.id) || (!!ref && customerReturns.has(ref) && !lines.has(ref)))) { const v = round(qty * b.price); return book({ ...at, what: "returned by a customer", amount: v, rest: [{ account: ACCOUNT.sold, amount: -v }] }, b); }
    if (!ref && m.type === "receipt") { const v = round(qty * (b.control === "standard" ? b.standard : m.unit_cost || b.price)); return book({ ...at, what: "goods without an order", amount: v, rest: [{ account: ACCOUNT.own, amount: -v }] }, b); }
    if (m.type === "receipt" || (m.type === "return" && ref && lines.has(ref))) {
      // bought goods in, or back to the supplier: owed at the order's price, in stock at the price the books hold
      // (what goes back goes back at what it came in at: the currency has no part in it)
      const l = ref ? lines.get(ref) : undefined, known = !l || rateKnown(ds, l.currency), paid = known && l && l.price && m.unit_cost === l.price ? 0 : m.unit_cost;   // the same figure in another currency: it was received before there was a rate
      const unit = (qty < 0 && ref ? averageOf(ref) : null) ?? (known ? paid || (l?.price ? l.price * bookedRate(ds, { currency: l.currency, fx_rate: m.fx_rate }) : 0) || b.price : paid === l!.price ? b.price : paid || b.price), owed = ref ? come(ref, m.id, qty, unit) : round(qty * unit), value = b.control === "standard" ? round(qty * b.standard) : qty > 0 ? owed : out;
      return book({ ...at, what: qty > 0 ? "goods receipt" : "returned to supplier", amount: value, rest: [{ account: ACCOUNT.received, amount: -owed }, { account: ACCOUNT.price, amount: round(owed - value) }],
        why: qty > 0 ? `Order price (${round(unit)}) against the standard (${round(b.standard)})` : `Sent back at the order's price (${round(unit)}), in stock at ${round(b.price)}` }, b);
    }
    if (m.type === "transfer_out") {
      const to = (ds.receipts ?? []).find((r) => r.id === ref) ?? (ds.closed_orders ?? []).find((c) => c.id === ref), from = entityOfLocation(ds, m.location), dest = to ? entityOfLocation(ds, to.location) : from, cost = b.price;
      const deal = from === dest ? { price: cost, basis: "at cost" } : resolveTransferPrice(ds, from, dest, to!.location, m.product, cost, m.date), invoiced = from === dest ? undefined : billedAt.get(m.id), price = invoiced ?? deal.price, n = Math.abs(qty);
      const each = books === "group" ? cost : price;
      if (ref) onTheWay(ref, n, each);
      if (from !== dest) { now.shipped.set(m.id, { cost, price, basis: invoiced == null ? deal.basis : "as billed", product: m.product }); between(m.product, n * price, n * cost); }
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
    const cur = (i.currency || currency).toUpperCase(), sign = isCredit(i.kind) ? -1 : 1, counts = i.kind !== "subsequent_debit" && i.kind !== "subsequent_credit", worth = (i.lines ?? []).map((l) => l.qty * l.price), sum = worth.reduce((a, b) => a + b, 0);
    const rate = bookedRate(ds, { currency: cur, fx_rate: i.fx_rate });
    let total = round(supplierInvoiceTotals(i, currency).net * rate);   // what the paper says, rounded there: the last line takes what rounding leaves
    (i.lines ?? []).forEach((l, n) => {
      const line = lines.get(l.order), of = account(l.order), costs = (i.delivery_costs ?? 0) * (sum > 0 ? worth[n] / sum : 1 / i.lines.length), billed = n === i.lines.length - 1 ? total : round((worth[n] + costs) * rate);
      total = round(total - billed);
      let clears = 0, moves = l.qty, other = 0, exchange = 0;   // `moves`: units here whose cost this changes; `other`: what the rest of them differ by
      if (counts && sign > 0) {
        const hit = match(l.order, 1, l.qty), each = line?.price ? ((line.currency || currency).toUpperCase() === cur ? line.price * rate : toCompanyCurrency(ds, line.price, line.currency)) : averageOf(l.order) ?? (l.qty ? billed / l.qty : 0), ahead = round(hit.missing * each);
        // billed before they came: they come in at what the bill says, delivery included
        const first = l.qty > 1e-9 ? round((billed * hit.missing) / l.qty) : 0;
        clears = round(hit.value + first); moves = r6(l.qty - hit.missing);
        if (hit.missing > 0) of.open.push({ doc: i.id, qty: -hit.missing, value: -first, plain: -ahead });
        of.bills.push({ qty: l.qty, value: round(hit.value + ahead), rate, currency: cur });
      } else if (counts) {
        const hit = match(l.order, -1, l.qty);
        let left = l.qty, was = 0;
        while (left > 1e-9 && of.bills.length) {   // the last bill is the one taken back
          const b = of.bills[of.bills.length - 1], q = Math.min(left, b.qty), v = b.qty - q > 1e-9 ? round(b.value * q / b.qty) : b.value;
          if (b.currency === cur) exchange += q * l.price * (rate - b.rate);
          was += v; left = r6(left - q); b.qty = r6(b.qty - q); b.value = round(b.value - v);
          if (b.qty <= 1e-9) of.bills.pop();
        }
        const each = l.qty - left > 1e-9 ? was / (l.qty - left) : averageOf(l.order) ?? (line?.price ? toCompanyCurrency(ds, line.price, line.currency) : l.qty ? billed / l.qty : 0), again = round(hit.missing * each);
        clears = round(hit.value + again); moves = hit.missing; exchange = round(exchange);
        other = l.qty > 1e-9 ? round(hit.value - ((billed - exchange) * (l.qty - hit.missing)) / l.qty) : 0;   // those went back: nothing here changes
        if (hit.missing > 0) of.open.push({ doc: i.id, qty: hit.missing, value: again, plain: again });   // here, and owed once more until the right bill comes
      }
      const diff = round(sign * (billed - clears) + exchange), place = line?.location ?? (ds.movements ?? []).find((m) => m.reference === l.order && m.product === l.product)?.location;
      const base = { date: bookedOn(i), doc: i.id, movement: null, location: place ?? "", product: l.product, reference: l.order, qty: 0, reverses: null, what: "invoice" }, sides = [{ account: ACCOUNT.received, amount: round(sign * clears) }, { account: ACCOUNT.exchange, amount: -exchange }].filter((r) => r.amount);
      if (!place) return post({ ...base, amount: 0, price_before: 0, price_after: 0, rest: [...sides, { account: ACCOUNT.price, amount: diff }] });
      const b = bucket(place, l.product), stock = b.control === "standard" || moves <= 1e-9 ? 0 : round((diff - other) * Math.min(1, b.qty / moves));
      book({ ...base, amount: stock, rest: [...sides, { account: ACCOUNT.price, amount: round(diff - stock) }],
        why: b.control === "standard" ? `Invoiced at ${round(l.qty ? billed / l.qty : 0)} against ${round(l.qty ? clears / l.qty : 0)} on the order` : "Invoiced at another price than the order; this part was no longer in stock" }, b);
    });
  };
  /** A bill or a credit memo cancelled: it stays in the books on its own day, and from the day it was cancelled they are what they would be had it never been
   *  entered. Its goods are worked out once more without it, and the difference is booked. What went elsewhere at its price stays there: that is a price difference. */
  const without = new Set<string>();
  const cancel = (i: NonNullable<Dataset["supplier_invoices"]>[number]) => (at: number) => {
    without.add(i.id);
    const products = new Set((i.lines ?? []).map((l) => l.product)), before = events.slice(0, at).filter((e) => e.on.some((x) => products.has(x.product)) && !(e.bill && without.has(e.bill)));
    const was = now, orders = new Set([...before.flatMap((e) => e.on.filter((x) => products.has(x.product))), ...i.lines].map((x) => x.order)), sum = (list: Posting[], product: string) => {
      const out = new Map<string, Map<string, number>>();
      for (const p of list) if (p.product === product) {
        const by = out.get(p.location) ?? out.set(p.location, new Map()).get(p.location)!;
        for (const r of [{ account: ACCOUNT.stock as string, amount: p.amount }, ...p.rest]) { const a = r.account === ACCOUNT.stock || OWN.has(r.account) ? r.account : ACCOUNT.price; by.set(a, round((by.get(a) ?? 0) + r.amount)); }
      }
      return out;
    };
    now = none();
    for (const b of opening) if (products.has(b.product)) now.state.set(`${b.location}\u0001${b.product}`, { ...b });
    again = true;
    before.forEach((e, n) => e.run(n));
    again = false;
    for (const l of (i.lines ?? []).filter((x, n, all) => all.findIndex((y) => y.product === x.product) === n)) {
      const had = sum(postings, l.product), has = sum(now.postings, l.product);
      for (const location of new Set([...had.keys(), ...has.keys()])) {
        const [a, b] = [had.get(location), has.get(location)], less = [...new Set([...(a?.keys() ?? []), ...(b?.keys() ?? [])])].map((account) => ({ account, amount: round((b?.get(account) ?? 0) - (a?.get(account) ?? 0)) })).filter((r) => r.amount);
        if (!less.length) continue;
        const k = `${location}\u0001${l.product}`, stood = was.state.get(k), stands = now.state.get(k);
        if (stands && stood) stands.changes = stood.changes + (Math.abs(stands.price - stood.price) > 1e-4 ? 1 : 0);
        postings.push({ date: i.cancelled_on!, doc: i.id, movement: null, what: "invoice", location, product: l.product, reference: l.order, qty: 0, amount: less.find((r) => r.account === ACCOUNT.stock)?.amount ?? 0, price_before: round4(stood?.price ?? 0), price_after: round4(stands?.price ?? 0),
          rest: less.filter((r) => r.account !== ACCOUNT.stock), reverses: i.id, why: `${i.id} was cancelled` });
      }
    }
    // the other products' books are as they were
    const theirs = <V>(was: Map<string, V>, is: Map<string, V>, own: (k: string, v: V) => boolean) => new Map([...[...was].filter(([k, v]) => !own(k, v)), ...[...is].filter(([k, v]) => own(k, v))]);
    const mine = (product: string) => products.has(product), made = theirs(was.done, now.done, (_, p) => mine(p.product));
    now = { state: theirs(was.state, now.state, (_, b) => mine(b.product)), done: made, transit: theirs(was.transit, now.transit, (k) => orders.has(k)), accounts: theirs(was.accounts, now.accounts, (k) => orders.has(k)), postings: [],
      turned: theirs(was.turned, now.turned, (k) => mine(made.get(k)?.product ?? "")), shipped: theirs(was.shipped, now.shipped, (_, x) => mine(x.product)), totals: theirs(was.totals, now.totals, mine) };
  };

  /** Work and goods owed for that never came into stock: a job worker's charge adds to the run, a dispatch straight to the customer is sold. */
  const owe = (date: string, doc: string, order: string, on: string, l: { product: string; qty: number; unit: number }, side: string, what: string) => () => {
    const owed = come(order, doc, l.qty, l.unit);
    post({ date, doc, movement: null, location: "", product: l.product, reference: on, qty: l.qty, reverses: null, what, amount: 0, price_before: 0, price_after: 0, rest: [{ account: side, amount: owed }, { account: ACCOUNT.received, amount: -owed }] });
  };
  const undo = (date: string, doc: string) => () => {   // a posting without stock taken back, in the same accounts
    const p = now.done.get(doc);
    if (!p) return;
    const more = takeBack(p.reference ?? "", doc, p.qty, -(p.rest.find((r) => r.account === ACCOUNT.received)?.amount ?? 0));
    post({ ...p, date, qty: -p.qty, reverses: doc, rest: [...p.rest.map((r) => ({ ...r, amount: -r.amount })), ...rebooked(more)] });
  };
  const outside = [
    ...challansOf(ds).filter((c) => !c.cancelled && c.charge > 0).flatMap((c) => c.returns!.map((r, n) => ({ r, n })).filter(({ r }) => r.kind === "processed" && r.qty > 0)
      .map(({ r, n }) => ({ date: r.date, rank: 0, on: [{ order: c.id, product: r.product }], run: owe(r.date, `${c.id}#${n + 1}`, c.id, c.order, { product: r.product, qty: r.qty, unit: c.charge }, ACCOUNT.wip, "job charge") }))),
    ...thirdPartyOf(ds).flatMap((o) => o.shipments!.map((s, n) => ({ date: s.date, rank: 0, on: [{ order: o.id, product: o.product }], run: owe(s.date, dispatchKey(o.id, n), o.id, o.id, { product: o.product, qty: s.qty, unit: s.fx_rate || rateKnown(ds, o.currency || currency) ? o.cost * bookedRate(ds, { currency: o.currency, fx_rate: s.fx_rate }) : 0 }, ACCOUNT.sold, "third-party dispatch") }))),
    ...thirdPartyOf(ds).flatMap((o) => o.shipments!.flatMap((s, n) => (s.reversed_on ? [{ date: s.reversed_on, rank: 2, on: [{ order: o.id, product: o.product }], run: undo(s.reversed_on, dispatchKey(o.id, n)) }] : []))),
  ];

  /** Under standard price the stock follows the standard from the day the books first show the new one, or from today. */
  const revalue = (location: string, product: string, date: string, standard: number) => () => {
    const b = bucket(location, product), was = b.standard, amount = round(b.qty * standard - b.value);
    b.standard = standard;
    if (b.control === "standard") b.price = standard;
    if (b.control !== "standard" || Math.abs(standard - was) < 1e-9 || !amount) return;
    b.changes += 1;
    b.value = round(b.value + amount);
    post({ date, doc: `REVAL ${date} ${location} ${product}`, movement: null, what: REVALUED, location, product, reference: null, qty: 0, amount, price_before: round4(was), price_after: round4(standard), rest: [{ account: ACCOUNT.price, amount: -amount }], reverses: null, why: `The standard changed from ${round(was)} to ${round(standard)}` });
  };
  const standards = new Map<string, { value: number; date: string }>(), revaluations: Omit<Event, "n">[] = [];
  let last = ds.settings?.planning_start ?? "";
  /** Its place among the postings: as they were entered, so that one with an earlier date leaves what stands in the books
   *  alone. A journal brought in from a file, its numbers in no order, goes by date. */
  const numberIn = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? NaN), all = ds.movements ?? [], entered = all.every((m, n) => !n || numberIn(m.id) > numberIn(all[n - 1].id));
  const place = new Map<string, { date: string; at: number }>();
  all.reduce((day, m, at) => { const date = entered && day > m.date ? day : m.date; place.set(m.id, { date, at }); return date; }, "");
  for (const m of moves) {
    const k = `${m.location}\u0001${m.product}`, value = m.standard_price ?? 0, b = now.state.get(k)!;
    if (m.date > last) last = m.date;
    if (value <= 0) continue;
    const stood = standards.get(k) ?? { value: b.standard, date: "" }, date = m.date > stood.date ? m.date : stood.date;
    if (Math.abs(value - stood.value) > 1e-9) revaluations.push({ date: place.get(m.id)!.date, rank: 0, at: place.get(m.id)!.at - 0.5, on: [{ order: "", product: m.product }], run: revalue(m.location, m.product, date, value) });
    standards.set(k, { value, date });
  }
  for (const b of now.state.values()) {
    const today = worth(b.location, b.product).value, stood = standards.get(`${b.location}\u0001${b.product}`)?.value ?? b.standard;
    if (today > 0 && Math.abs(today - stood) > 1e-9) revaluations.push({ date: last, rank: 3, on: [{ order: "", product: b.product }], run: revalue(b.location, b.product, last, today) });
  }

  const direct = new Set([...challansOf(ds), ...thirdPartyOf(ds)].map((o) => o.id));   // what was done for these is no movement: it goes by date
  const bills = (ds.supplier_invoices ?? []).filter((i) => !i.cancelled || i.cancelled_on);
  /** `on`: the orders and products it is about; `bill`: the bill it enters or cancels. */
  interface Event { date: string; rank: number; at?: number; n: number; on: { order: string; product: string }[]; bill?: string; run: (at: number) => void }
  const inTurn = (a: Event, b: Event) => a.date.localeCompare(b.date) || a.rank - b.rank || (a.at ?? -1) - (b.at ?? -1) || a.n - b.n;
  const about = (i: (typeof bills)[number]) => ({ on: (i.lines ?? []).map((l) => ({ order: l.order, product: l.product })), bill: i.id });
  /** Bills and cancellations in the order they were entered, each with whether its place among the postings was kept then. */
  const inOrder = [...bills.map((i, n): { e: Event; kept: boolean } => {
    const run = () => invoice(i), after = i.booked_after ? place.get(i.booked_after) : i.booked_after === "" ? { date: "", at: -1 } : undefined;   // after what had been posted when it was entered
    return { kept: !!after, e: !after ? { date: bookedOn(i), rank: 1, n, ...about(i), run } : { date: i.lines.some((l) => direct.has(l.order)) && bookedOn(i) > after.date ? bookedOn(i) : after.date, rank: 0, at: after.at + 0.4, n, ...about(i), run } };
  }), ...bills.flatMap((i, k): { e: Event; kept: boolean }[] => {
    if (!i.cancelled) return [];
    const e = i.cancelled_entry, after = e?.movement ? place.get(e.movement) : e?.movement === "" ? { date: "", at: -1 } : undefined, on = i.cancelled_on!, run = cancel(i);
    const bi = e ? bills.findIndex((x) => x.id === e.invoice) : -1;
    const n = !e || !after || bi < 0 ? k + 0.5 : bi + 0.5 + (e.no ?? 0) * 1e-4;   // after the bills there were then, and what was cancelled before
    // without its place: on its day, ahead of the bills that were entered after it, the right one most likely
    return [{ kept: !!after, e: !e || !after ? { date: on, rank: 1, n, ...about(i), run } : { date: i.lines.some((l) => direct.has(l.order)) && on > after.date ? on : after.date, rank: 0, at: after.at + 0.4, n, ...about(i), run } }];
  })].sort((a, b) => a.e.n - b.e.n);
  // those from before their place was kept stand on their day, which can be later than the last goods: what was entered since comes after all of them,
  // and still before the goods that were posted after it. Where both can't be, on the day of the update itself, the ones without a place give way
  let newest: Event | undefined;
  const entries: Event[] = [];
  for (const { e, kept } of inOrder) {
    let x = e;
    if (kept && newest && inTurn(e, newest) < 0) {
      const next = all[Math.floor(e.at!) + 1], stop = next && place.get(next.id)!;
      if (stop && inTurn({ ...newest, date: stop.date, rank: 0, at: stop.at }, newest) < 0) {
        const to = { date: stop.date, rank: 0, at: e.at };
        for (const y of entries) if (inTurn({ ...y, ...to }, y) < 0) Object.assign(y, to);
        x = { ...e, ...to };
      } else x = { ...e, date: newest.date, rank: newest.rank, at: newest.at };
    }
    if (!newest || inTurn(newest, x) < 0) newest = x;
    entries.push(x);
  }
  const moved = moves.map((m, n): Event => ({ ...place.get(m.id)!, rank: 0, n, on: [{ order: m.reference ?? "", product: m.product }], run: () => move(m) }));
  const events = [...[...outside, ...revaluations].map((x, n): Event => ({ ...x, n })), ...moved, ...entries].sort(inTurn);
  events.forEach((e, at) => e.run(at));
  const totals = [...now.totals.values()].reduce((t, x) => ({ sales: t.sales + x.sales, cost: t.cost + x.cost }), { sales: 0, cost: 0 });
  return { control: fallback, opening, postings, stock: now.state, openFor, shipped: now.shipped, in_transit: round([...now.transit.values()].reduce((s, t) => s + t.qty * t.price, 0)), intercompany_sales: round(totals.sales), intercompany_cost: round(totals.cost) };
}
