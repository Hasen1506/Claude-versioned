/** Several companies in one network. A transfer between places of two of them is a sale at the transfer price; one between
 *  two GST registrations of a company is billed as well, at cost. Each company's books keep its own stock at what it paid;
 *  the group's books keep the goods at what they cost the group. The difference is profit still in stock. */
import type { Dataset, IntercompanyView, S } from "../types.ts";
import { movedOn, reversedMoves, transferOrigin } from "./execution.ts";
import { hsnOf, splitBetween, stateName } from "./gst.ts";
import { moneyRounder } from "./money.ts";
import { productRate } from "./prices.ts";
import { count, currencyOf, EPS, isDay, nameOf, no, r6, says, sum, swap, today } from "./say.ts";
import { ACCOUNT, entityOfLocation, resolveTransferPrice, stockLedger, type Posting } from "./stockbooks.ts";
import { unitValues } from "./unitvalue.ts";

type Invoice = S["IntercompanyInvoice"];
type Request = Omit<Partial<S["IntercompanyActionRequest"]>, "dataset">;
interface Shipment { id: string; date: string; order: string; product: string; from: string; to: string; qty: number; crossing: "entity" | "registration" }

const placeOf = (ds: Dataset, id: string) => (ds.locations ?? []).find((l) => l.id === id);
/** A company of the group; "" is the one the settings describe. */
function companyOf(ds: Dataset, id: string) {
  const e = (ds.entities ?? []).find((x) => x.id === id), s = ds.settings as { company_name?: string | null; company_tax_id?: string | null; company_address?: string | null; company_region?: string | null };
  return id ? { name: e?.name || id, tax_id: (e?.tax_id ?? "").trim(), address: e?.address ?? "", region: e?.region ?? "", prefix: (e as { invoice_prefix?: string } | undefined)?.invoice_prefix ?? "" }
    : { name: s.company_name || "This company", tax_id: (s.company_tax_id ?? "").trim(), address: s.company_address ?? "", region: s.company_region ?? "", prefix: "" };
}
/** The GST registration a place works under: its own, else its company's. */
const gstinOf = (ds: Dataset, place: string) => (placeOf(ds, place)?.tax_id || companyOf(ds, entityOfLocation(ds, place)).tax_id).trim();
const regionOf = (ds: Dataset, place: string) => { const own = placeOf(ds, place); return own?.region || (own?.tax_id ? "" : companyOf(ds, entityOfLocation(ds, place)).region); };
const stateAt = (ds: Dataset, place: string) => ({ tax_id: gstinOf(ds, place), region: regionOf(ds, place) });

export function crossing(ds: Dataset, from: string, to: string): "entity" | "registration" | "" {
  if (!from || !to || from === to) return "";
  if (entityOfLocation(ds, from) !== entityOfLocation(ds, to)) return "entity";
  const a = gstinOf(ds, from).toUpperCase(), b = gstinOf(ds, to).toUpperCase();
  return a && b && a !== b ? "registration" : "";
}

/** Everything sent to another company or registration. A shipment taken back stays with quantity 0: its bill is to be credited. */
function shipmentsOf(ds: Dataset): Shipment[] {
  const orders = new Map([...(ds.closed_orders ?? []), ...(ds.receipts ?? [])].map((o) => [o.id, o])), back = reversedMoves(ds);
  return (ds.movements ?? []).flatMap((m): Shipment[] => {
    if (m.type !== "transfer_out") return [];
    const to = orders.get(m.reference ?? "")?.location ?? m.counterparty ?? "", kind = crossing(ds, m.location, to);
    return kind ? [{ id: m.id, date: m.date, order: m.reference ?? "", product: m.product, from: m.location, to, qty: back.has(m.id) ? 0 : Math.abs(m.qty), crossing: kind }] : [];
  });
}

const signOf = (i: Invoice) => (i.kind === "credit_note" ? -1 : 1);
/** What stands on documents for each shipment: the quantity net of credit notes, the price billed at, the documents. */
function billedOf(ds: Dataset) {
  const out = new Map<string, { qty: number; price: number | null; ids: string[] }>();
  for (const i of ds.intercompany_invoices ?? []) if (!i.cancelled) for (const l of i.lines ?? []) {
    const b = out.get(l.movement) ?? { qty: 0, price: null, ids: [] };
    b.qty = r6(b.qty + signOf(i) * l.qty);
    if (i.kind !== "credit_note") b.price = l.price;
    if (!b.ids.includes(i.id)) b.ids.push(i.id);
    out.set(l.movement, b);
  }
  return out;
}

const splitOf = (ds: Dataset, i: Pick<Invoice, "split" | "ship_from" | "ship_to">) => i.split || splitBetween(stateAt(ds, i.ship_from), stateAt(ds, i.ship_to));
function totalsOf(ds: Dataset, i: Invoice) {
  const round = moneyRounder(currencyOf(ds)), split = splitOf(ds, i);
  const lines = (i.lines ?? []).map((l) => { const net = round(l.qty * l.price), rate = l.tax_rate ?? 0, half = round((net * rate) / 2); return { ...l, tax_rate: rate, net, tax: split === "cgst_sgst" ? round(2 * half) : round(net * rate) }; });
  const net = round(sum(lines, (l) => l.net)), tax = round(sum(lines, (l) => l.tax)), total = round(net + tax);
  const old = (i as { settled_on?: string | null }).settled_on && !i.payments?.length, paid = i.seller === i.buyer || old ? total : round(sum(i.payments ?? [], (p) => p.amount + (p.discount ?? 0)));
  return { split, lines, net, tax, total, paid, open: i.cancelled ? 0 : round(total - paid) };
}

/** The books of the group count without the supplier's bills that were cancelled: vouchers keep the days between, and what they left there would pass for profit. */
const groupBooks = (ds: Dataset, of: "entity" | "group") => stockLedger({ ...ds, supplier_invoices: (ds.supplier_invoices ?? []).filter((i) => !i.cancelled) }, of);

/** The books of both sides as far as this needs them, and each shipment with its cost, price and bills. */
function read(ds: Dataset) {
  const own = groupBooks(ds, "entity"), bills = billedOf(ds), value = unitValues(ds);
  const rows = shipmentsOf(ds).map((s) => {
    const b = bills.get(s.id) ?? { qty: 0, price: null, ids: [] }, entry = own.shipped.get(s.id), posted = own.postings.find((p) => p.doc === s.id && !p.reverses);
    const cost = entry?.cost ?? (posted && posted.qty ? Math.abs(posted.amount / posted.qty) : value(s.from, s.product).value);
    const deal = s.crossing === "registration" ? { price: cost, basis: "at cost" } : entry ?? resolveTransferPrice(ds, entityOfLocation(ds, s.from), entityOfLocation(ds, s.to), s.to, s.product, cost, s.date);
    return { ...s, cost, price: b.price ?? deal.price, basis: b.price == null ? deal.basis : "as billed", billed: b, due: r6(s.qty - b.qty) };
  });
  return { own, rows };
}

/** The financial year so far: from April in India, else from January. */
function yearOf(ds: Dataset, day: string): [string, string] {
  const y = Number(day.slice(0, 4));
  return currencyOf(ds) === "INR" ? [`${day.slice(5, 7) < "04" ? y - 1 : y}-04-01`, day] : [`${y}-01-01`, day];
}

export function runIntercompanyEngine(ds: Dataset): IntercompanyView {
  const day = today(ds), round = moneyRounder(currencyOf(ds)), [from, until] = yearOf(ds, day), within = (d: string) => d >= from && d <= until, { own, rows } = read(ds), group = groupBooks(ds, "group"), value = unitValues(ds);
  const zero = () => ({ sales: 0, cost: 0, purchases: 0, billed: 0, tax: 0, receivable: 0, payable: 0, stock: 0, places: [] as string[] }), by = new Map<string, ReturnType<typeof zero>>();
  const at = (id: string) => by.get(id) ?? by.set(id, zero()).get(id)!;
  for (const id of ["", ...(ds.entities ?? []).map((e) => e.id)]) at(id);
  for (const l of ds.locations ?? []) if (l.type !== "supplier" && l.type !== "customer") at(entityOfLocation(ds, l.id)).places.push(l.id);
  for (const b of own.stock.values()) at(entityOfLocation(ds, b.location)).stock += b.value;
  for (const r of rows) if (r.crossing === "entity" && within(r.date)) {
    const seller = at(entityOfLocation(ds, r.from));
    seller.sales += r.qty * r.price; seller.cost += r.qty * r.cost;
    at(entityOfLocation(ds, r.to)).purchases += r.qty * r.price;
  }
  const invoices = [...(ds.intercompany_invoices ?? [])].sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id)).map((i) => ({ i, t: totalsOf(ds, i) }));
  for (const { i, t } of invoices) {
    if (i.cancelled) continue;
    if (within(i.date)) { at(i.seller).billed += signOf(i) * t.net; at(i.seller).tax += signOf(i) * t.tax; }
    if (i.seller !== i.buyer) { at(i.seller).receivable += signOf(i) * t.open; at(i.buyer).payable += signOf(i) * t.open; }
  }

  const stockOf = (l: typeof own) => sum([...l.stock.values()], (b) => b.value), diff = (l: typeof own) => sum(l.postings, (p) => sum(p.rest.filter((r) => r.account === ACCOUNT.price), (r) => r.amount));
  const soldCost = (l: typeof own) => {   // what left to customers, at the price of these books
    const what = new Map(l.postings.map((p) => [p.doc, p.what])), sold = (p: Posting) => !["transfer out"].includes((p.reverses && what.get(p.reverses)) || p.what);
    return round(sum(l.postings.filter(sold), (p) => sum(p.rest.filter((r) => r.account === ACCOUNT.sold), (r) => r.amount)));
  };
  const stock_entities = round(stockOf(own)), stock_group = round(stockOf(group)), transit_entities = own.in_transit, transit_group = group.in_transit, differences_entities = round(diff(own)), differences_group = round(diff(group));
  const margin = round(own.intercompany_sales - own.intercompany_cost), unrealised = round(stock_entities + transit_entities - stock_group - transit_group), left = round(margin - unrealised - (differences_entities - differences_group));

  const orders = (ds.receipts ?? []).filter((r) => r.kind === "transfer").flatMap((r): IntercompanyView["orders"] => {
    const place = transferOrigin(ds, r), kind = place ? crossing(ds, place, r.location) : "";
    if (!place || !kind) return [];
    const ordered = r.ordered_qty ?? r.qty, sent = movedOn(ds, r.id, "transfer_out", place, r.product), to_ship = r6(Math.max(0, ordered - Math.max(sent, movedOn(ds, r.id, "receipt", r.location, r.product))));
    if (to_ship <= EPS) return [];
    const seller = entityOfLocation(ds, place), buyer = entityOfLocation(ds, r.location), cost = own.stock.get(`${place}\u0001${r.product}`)?.price || value(place, r.product).value;
    const deal = kind === "registration" ? { price: cost, basis: "at cost" } : resolveTransferPrice(ds, seller, buyer, r.location, r.product, cost, r.start_date || r.due_date);
    return [{ order: r.id, product: r.product, product_name: nameOf(ds, r.product), ship_from: place, ship_to: r.location, seller, buyer, due_date: r.due_date, ordered, shipped: sent, to_ship, price: deal.price, basis: deal.basis, value: round(to_ship * deal.price) }];
  }).sort((a, b) => a.due_date.localeCompare(b.due_date) || a.order.localeCompare(b.order));

  const notes: string[] = [
    "Books here exclude cancelled supplier bills (unlike runValuationEngine, which includes their posting and cancellation entries).",
    "Entity sales, cost, purchases and billed totals cover the period above; consolidation totals span all posted history.",
  ];
  if (!ds.entities?.length) notes.push("There is one company here. Add the group's other companies under Companies of the group and give their places to them. Transfers between GST registrations of this company are billed all the same.");
  const unpriced = new Set(rows.filter((r) => r.crossing === "entity" && r.basis.startsWith("at cost:")).map((r) => `No transfer price from ${companyOf(ds, entityOfLocation(ds, r.from)).name} to ${companyOf(ds, entityOfLocation(ds, r.to)).name} for ${nameOf(ds, r.product)}: it moves at cost, with no profit to the seller.`));
  notes.push(...[...unpriced].slice(0, 10));
  if (Math.abs(differences_entities - differences_group) > 0.005) notes.push(`${says(ds, round(differences_entities - differences_group))} of transfer-price profit is in price differences: the receiving place values the product at its standard price.`);

  const due = rows.filter((r) => Math.abs(r.due) > EPS);
  return {
    as_of: day, period_start: from, period_end: until, currency: currencyOf(ds), orders, notes, due: due.length, due_value: round(sum(due, (r) => r.due * r.price)),
    basis: "excluding_cancelled_supplier_invoices",
    entities: [...by].map(([id, e]) => ({ id, name: companyOf(ds, id).name, tax_id: companyOf(ds, id).tax_id, places: e.places.sort(), stock: round(e.stock), sales: round(e.sales), cost: round(e.cost), margin: round(e.sales - e.cost), purchases: round(e.purchases), billed: round(e.billed), tax: round(e.tax), receivable: round(e.receivable), payable: round(e.payable) })),
    shipments: rows.filter((r) => r.qty > EPS || Math.abs(r.due) > EPS || r.billed.ids.length).sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id)).map((r) => ({ movement: r.id, date: r.date, order: r.order, product: r.product, product_name: nameOf(ds, r.product), ship_from: r.from, ship_to: r.to,
      seller: entityOfLocation(ds, r.from), buyer: entityOfLocation(ds, r.to), crossing: r.crossing, qty: r.qty, cost: r.cost, price: r.price, basis: r.basis, amount: round(r.qty * r.price), margin: r.crossing === "entity" ? round(r.qty * (r.price - r.cost)) : 0, billed_qty: r.billed.qty, due_qty: r.due, invoices: r.billed.ids })),
    invoices: invoices.map(({ i, t }) => {
      const seller = companyOf(ds, i.seller), buyer = companyOf(ds, i.buyer), half = t.split === "cgst_sgst" ? round(t.tax / 2) : 0;
      return { id: i.id, kind: i.kind ?? "invoice", date: i.date, seller: i.seller, seller_name: seller.name, seller_gstin: gstinOf(ds, i.ship_from) || seller.tax_id, seller_address: seller.address, buyer: i.buyer, buyer_name: buyer.name, buyer_gstin: gstinOf(ds, i.ship_to) || buyer.tax_id, buyer_address: buyer.address,
        ship_from: i.ship_from, ship_from_name: nameOf(ds, i.ship_from), ship_to: i.ship_to, ship_to_name: nameOf(ds, i.ship_to), place_of_supply: stateName(gstinOf(ds, i.ship_to), regionOf(ds, i.ship_to)), split: t.split,
        lines: t.lines.map((l) => { const p = (ds.products ?? []).find((x) => x.id === l.product); return { movement: l.movement, order: l.order, product: l.product, product_name: nameOf(ds, l.product), hsn: hsnOf(p), unit: p?.base_uom ?? "", qty: l.qty, price: l.price, net: l.net, tax_rate: l.tax_rate, tax: l.tax }; }),
        net: t.net, cgst: half, sgst: half, igst: half ? 0 : t.tax, tax: t.tax, total: t.total, cancelled: !!i.cancelled, note: i.note ?? "", paid: i.seller === i.buyer ? 0 : t.paid, open: t.open };
    }),
    consolidation: { stock_entities, stock_group, transit_entities, transit_group, unrealised, differences_entities, differences_group, sales: own.intercompany_sales, cost: own.intercompany_cost, margin, margin_before: 0,
      realised: Math.abs(left) < 0.05 ? 0 : left, cost_of_sales_entities: soldCost(own), cost_of_sales_group: soldCost(group) },
  } as IntercompanyView;
}

// ------------------------------------------------------------------------------------------------ the steps
interface Done { dataset: Dataset; message: string; invoices: string[] }

function bill(ds: Dataset, q: Request, on: string): Done {
  const round4 = (n: number) => Math.round((n + Number.EPSILON) * 1e4) / 1e4, rows = read(ds).rows.filter((r) => r.date <= on), only = q.movements?.length ? new Set(q.movements) : null;
  const unknown = [...(only ?? [])].filter((m) => !rows.some((r) => r.id === m));
  if (unknown.length) no(`${unknown.slice(0, 5).join(", ")} is no shipment between two companies or registrations up to ${on}.`);
  const groups = new Map<string, Invoice>();
  for (const r of rows) {
    if (Math.abs(r.due) <= EPS || (only && !only.has(r.id))) continue;
    const kind = r.due > 0 ? "invoice" : "credit_note", key = [kind === "invoice" ? 0 : 1, r.from, r.to].join("\u0001");
    const g = groups.get(key) ?? { id: "", kind, date: on, entered_by: "", seller: entityOfLocation(ds, r.from), buyer: entityOfLocation(ds, r.to), ship_from: r.from, ship_to: r.to, split: splitBetween(stateAt(ds, r.from), stateAt(ds, r.to)), lines: [], cancelled: false, cancelled_on: null, note: q.note ?? "", payments: [] };
    g.lines.push({ movement: r.id, order: r.order, product: r.product, qty: Math.abs(r.due), price: round4(r.price), tax_rate: productRate(ds, r.product) });
    groups.set(key, g as Invoice);
  }
  if (!groups.size) no("Nothing is due: every shipment between companies or registrations is billed.");
  const docs = [...groups].sort((a, b) => a[0].localeCompare(b[0])).map(([, g]) => g), taken = new Set((ds.intercompany_invoices ?? []).map((i) => i.id)), own = (q.id ?? "").trim();
  if (own && docs.length > 1) no(`That makes ${count(docs.length, "document")}: leave the number empty, or bill one pair of places at a time.`);
  for (const g of docs) {
    const prefix = companyOf(ds, g.seller).prefix || (g.seller ? `IC-${g.seller}/`.slice(0, 11) : "IC/");
    let n = 1;
    while (taken.has(`${prefix}${String(n).padStart(4, "0")}`)) n++;
    g.id = own || `${prefix}${String(n).padStart(4, "0")}`;
    if (g.id.length > 16) no(`${g.id} is longer than the 16 characters GST allows. ${own ? "Shorten it" : "Shorten the company's invoice prefix"}.`);
    if (taken.has(g.id)) no(`${g.id} exists already. Give another number.`);
    taken.add(g.id);
  }
  const untaxed = [...new Set((currencyOf(ds) === "INR" ? docs : []).flatMap((g) => g.lines.filter((l) => !l.tax_rate).map((l) => l.product)))];
  return { dataset: { ...ds, intercompany_invoices: [...(ds.intercompany_invoices ?? []), ...docs] }, invoices: docs.map((g) => g.id),
    message: `Billed: ${docs.map((g) => { const t = totalsOf(ds, g); return `${g.kind === "credit_note" ? "credit note" : "invoice"} ${g.id} from ${companyOf(ds, g.seller).name} to ${companyOf(ds, g.buyer).name}, ${says(ds, t.net)} and tax ${says(ds, t.tax)}`; }).join("; ")}.${untaxed.length ? ` No GST rate is set for ${untaxed.slice(0, 5).map((p) => nameOf(ds, p)).join(", ")}, so no tax was added: set it on the product, cancel the invoice and bill again.` : ""}` };
}

function invoiceOf(ds: Dataset, id: string | null | undefined): Invoice {
  const i = (ds.intercompany_invoices ?? []).find((x) => x.id === id) ?? no(id ? `There is no inter-company invoice ${id}.` : "Say which invoice.");
  return i.cancelled ? no(`${i.id} is cancelled.`) : i;
}

function cancel(ds: Dataset, q: Request, on: string): Done {
  const i = invoiceOf(ds, q.id), mine = new Set(i.lines.map((l) => l.movement));
  if (on < i.date) no(`${i.id} is dated ${i.date}: it can't be cancelled before that.`);
  const later = i.kind === "credit_note" ? [] : ds.intercompany_invoices!.filter((x) => !x.cancelled && x.kind === "credit_note" && x.lines.some((l) => mine.has(l.movement)));
  if (later.length) no(`${later.map((x) => x.id).join(", ")} credits shipments on ${i.id}: cancel that first.`);
  if (i.payments?.length || (i as { settled_on?: string }).settled_on) no(`${i.id} is paid in full or in part, so it can't be cancelled.`);
  return { dataset: { ...ds, intercompany_invoices: swap(ds.intercompany_invoices, i, { ...i, cancelled: true, cancelled_on: on }) }, invoices: [i.id], message: `${i.id} cancelled: its shipments are to be billed again.` };
}

function pay(ds: Dataset, q: Request, on: string): Done {
  const i = invoiceOf(ds, q.id), open = totalsOf(ds, i).open, round = moneyRounder(currencyOf(ds));
  if (i.seller === i.buyer) no(`${i.id} is between two registrations of one company: there is nothing to pay.`);
  if (open <= 0.005) no(`${i.id} is settled already.`);
  const amount = q.amount == null ? open : round(Number(q.amount));
  if (!(amount > 0)) no("Enter an amount above zero.");
  if (amount > open + 0.005) no(`${i.id} has only ${says(ds, open)} open.`);
  if (on < i.date) no(`${i.id} is dated ${i.date}: it can't be paid before that.`);
  const now = { ...i, payments: [...(i.payments ?? []), { date: on, amount, discount: 0, reference: (q.reference ?? "").trim().slice(0, 64) }] } as Invoice, rest = totalsOf(ds, now).open, [payer, payee] = i.kind === "credit_note" ? [i.seller, i.buyer] : [i.buyer, i.seller];
  return { dataset: { ...ds, intercompany_invoices: swap(ds.intercompany_invoices, i, now) }, invoices: [i.id], message: `${says(ds, amount)} paid by ${companyOf(ds, payer).name} to ${companyOf(ds, payee).name} for ${i.id}. ${rest > 0.005 ? `${says(ds, rest)} is still open.` : "It is settled."}` };
}

const ACTIONS: Record<string, (ds: Dataset, q: Request, on: string) => Done> = { bill, cancel, pay };
export function executeIntercompanyAction(ds: Dataset, action: string, q: Request): Done {
  const act = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : no(`Group companies has no step "${action}".`);
  if (q.date && !isDay(q.date)) no(`${q.date} is not a date.`);
  return act(ds, q, q.date || today(ds));
}
