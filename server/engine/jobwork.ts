/** Job work: parts of a production order sent to a supplier who works on them, on a numbered delivery challan. They leave
 *  the plant as issues to the order and stay ours at the job worker until the goods come back, the parts come back unused,
 *  or they are written off. GST (section 143, rules 45 and 55) gives inputs a year and capital goods three. */
import type { Dataset, S } from "../types.ts";
import { addDays, diffDays } from "./core.ts";
import { drawReservation, postActual } from "./execution.ts";
import { partsList, stateDraws } from "./firm.ts";
import { hsnOf, stateName } from "./gst.ts";
import { challansOf, lineBook, processedOn } from "./outsideRecords.ts";
import { moneyRounder } from "./money.ts";
import { COUNT_UNITS } from "./plan/model.ts";
import { productRate } from "./prices.ts";
import { vendorOf } from "./purchases.ts";
import { currencyOf, EPS, nameOf, no, numbered, says, sum, today } from "./say.ts";
import { pieceFields, r3, record, serialsOut, takeOut } from "./stocklots.ts";
import { unitValues } from "./unitvalue.ts";

type Request = Omit<Partial<S["OutsideActionRequest"]>, "dataset"> & { date?: string | null; note?: string };
type Challan = S["JobWorkChallan"];
type Receipt = NonNullable<Dataset["receipts"]>[number];
export interface Done { dataset: Dataset; message: string; id: string }

const isOpen = (c: Challan) => !c.cancelled && !c.closed_on && c.lines.some((l) => lineBook(c, l.product).there > EPS);
const openOf = (ds: Dataset, order: string) => challansOf(ds).filter((c) => c.order === order && isOpen(c));
const limitOf = (ds: Dataset, capital: boolean) => (capital ? ds.job_work?.capital_goods_days ?? 1095 : ds.job_work?.inputs_days ?? 365);
const unitOf = (ds: Dataset, product: string): string => { const p = ds.products?.find((x) => x.id === product) as { base_uom?: string; uom?: string } | undefined; return p?.base_uom || p?.uom || "PCS"; };
const isWhole = (ds: Dataset, product: string) => (ds.products?.find((p) => p.id === product) as { whole_units?: boolean | null } | undefined)?.whole_units ?? COUNT_UNITS.has(unitOf(ds, product).trim().toUpperCase());

/** The outside step of an order's routing: who does it and what they charge a unit. */
function outsideStep(ds: Dataset, order: { source?: string | null; location: string; product: string }) {
  const all = ds.production_sources ?? [], ps = all.find((p) => p.id === order.source) ?? all.find((p) => p.location === order.location && p.product === order.product);
  const step = [...(ps?.operations ?? [])].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).find((o) => o.subcontract?.supplier)?.subcontract;
  return step ? { supplier: step.supplier, charge: step.cost_per_unit ?? 0 } : null;
}

/** What an order still needs for the goods it has to make, less what is at job workers for it. */
export function partsToSend(ds: Dataset, rec: Receipt): { product: string; qty: number; location: string }[] {
  const begun = (rec.ordered_qty ?? rec.qty) - rec.qty > EPS, away = openOf(ds, rec.id);
  return (partsList(ds, { ...rec, qty: rec.ordered_qty ?? rec.qty }) ?? []).map((n) => {
    const left = r3(n.per_unit * rec.qty + (begun ? 0 : n.per_order) - sum(away, (c) => (c.lines.some((l) => l.product === n.product) ? lineBook(c, n.product).there : 0)));
    return { product: n.product, qty: isWhole(ds, n.product) ? Math.ceil(left - 1e-6) : left, location: n.location || rec.location };
  }).filter((p) => p.qty > EPS);
}

/** The parts to send for one order, for the screen's form. */
export function getOutsideParts(ds: Dataset, order: string) {
  const parts = partsToSend(ds, runOf(ds, order));
  return parts.length ? parts : no(`Everything ${order} needs is at a job worker already, or its bill of materials is empty.`);
}

function runOf(ds: Dataset, id: string | null | undefined): Receipt {
  return (ds.receipts ?? []).find((r) => r.id === id && r.kind === "production") ?? no(id ? `${id} is not an open production order.` : "Say which production order the parts are for.");
}

function sendParts(ds: Dataset, q: Request, on: string): Done {
  const next = structuredClone(ds), rec = runOf(next, q.production_order), step = outsideStep(next, rec), worker = q.supplier || step?.supplier || no(`The routing of ${rec.product} names no job worker. Choose one.`);
  if (!next.locations?.some((l) => l.id === worker && l.type === "supplier")) no(`${worker} is not a supplier.`);
  if (vendorOf(next, worker)?.blocked) no(`${nameOf(next, worker)} is blocked: nothing goes to them until that is lifted.`);
  const charge = q.charge ?? (!q.supplier || q.supplier === step?.supplier ? step?.charge ?? 0 : 0);
  if (!Number.isFinite(charge) || charge < 0) no("The job charge must be 0 or more.");
  const due = partsToSend(next, rec), given = (q.parts ?? []).map((p) => ({ ...p, qty: r3(Number(p.qty)) })), parts = given.length ? given : due.map((p) => ({ product: p.product, qty: p.qty, capital_goods: false }));
  if (!parts.length) no(`${rec.id} needs nothing more sent out.`);
  for (const [i, p] of parts.entries()) {
    if (!next.products?.some((x) => x.id === p.product)) no(`${p.product} is not a product.`);
    if (parts.findIndex((x) => x.product === p.product) !== i) no(`${p.product} is listed twice. Put it on one line.`);
    if (!(p.qty > 0)) no(`Say how much of ${p.product} goes out: more than 0.`);
  }
  const id = numbered((next.challans ?? []).map((c) => c.id), "JW"), worth = unitValues(ds), list = partsList(next, rec) ?? [];
  stateDraws(next, rec);
  const lines = parts.map((p) => {
    const location = list.find((n) => n.product === p.product)?.location || rec.location;
    return { product: p.product, qty: p.qty, value: worth(location, p.product).value, capital_goods: !!p.capital_goods, location,
      movements: issueTo(next, rec, worker, { location, product: p.product, qty: p.qty }, on, `To the job worker on ${id}`) };
  });
  const round = moneyRounder(currencyOf(ds)), value = round(sum(lines, (l) => l.qty * l.value)), back = lines.map((l) => addDays(on, limitOf(ds, l.capital_goods))).sort()[0];
  next.challans = [...(next.challans ?? []), { id, job_worker: worker, ship_from: rec.location, order: rec.id, sent_on: on, lines, charge, vehicle: (q.vehicle ?? "").trim(), returns: [], closed_on: null, cancelled: false, note: q.note ?? "" }];
  return { dataset: next, id, message: `Challan ${id}: ${lines.map((l) => `${l.qty} of ${nameOf(ds, l.product)}`).join(", ")} sent to ${nameOf(ds, worker)} for ${rec.id} on ${on}, worth ${says(ds, value)}. `
    + `Back by ${back}, or they count as supplied to the job worker (GST section 143). Print it in three copies.` };
}

/** Parts leave stock for an order, a movement per batch; what the order still waits for goes down by as much. */
function issueTo(ds: Dataset, rec: Receipt | null, worker: string, p: { location: string; product: string; qty: number }, on: string, note: string, order = rec!.id, batch?: string | null): string[] {
  const before = ds.location_products?.find((x) => x.location === p.location && x.product === p.product)?.on_hand ?? 0, serials = serialsOut(ds, p.location, p.product, p.qty, before, null);
  const pieces = takeOut(ds, p.location, p.product, p.qty, { on, ...(batch === undefined ? {} : { batch, expired: true }) });
  if (rec) drawReservation(rec, p.location, p.product, p.qty);
  return pieces.map((x) => {
    const own = serials.splice(0, Math.ceil(x.qty));
    return record(ds, { type: "issue", date: on, location: p.location, product: p.product, qty: x.qty, reference: order, note, counterparty: worker, ...pieceFields(x), ...(own.length ? { serials: own } : {}) } as Parameters<typeof record>[1]);
  });
}

function challanOf(ds: Dataset, id: string | null | undefined, on: string): Challan {
  const c = challansOf(ds).find((x) => x.id === id) ?? no(id ? `There is no challan ${id}.` : "Say which challan.");
  if (c.cancelled) no(`${c.id} is cancelled.`);
  if (c.closed_on) no(`${c.id} is closed since ${c.closed_on}: nothing is left at the job worker.`);
  const last = [c.sent_on, ...(c.returns ?? []).map((r) => r.date)].sort().pop()!;
  return on < last ? no(`${on} is before ${last === c.sent_on ? "the parts were sent" : "the last entry on the challan"} (${last}).`) : c;
}
/** Keep the challan, closed when nothing is left at the job worker. */
const keep = (ds: Dataset, c: Challan, on: string): Dataset => ({ ...ds, challans: (ds.challans ?? []).map((x) => (x.id === c.id ? { ...c, closed_on: isOpen(c) ? null : on } : x)) });
const leftOn = (ds: Dataset, c: Challan) => {
  const left = c.lines.map((l) => ({ ...l, there: lineBook(c, l.product).there })).filter((l) => l.there > EPS);
  return left.length ? `Still there: ${left.map((l) => `${l.there} of ${nameOf(ds, l.product)}`).join(", ")}.` : `${c.id} is closed: nothing is left there.`;
};

function backProcessed(ds: Dataset, q: Request, on: string): Done {
  const c = challanOf(ds, q.id, on), rec = runOf(ds, c.order), qty = r3(Number(q.qty));
  if (!(qty > 0)) no("Say how many finished goods came back: more than 0.");
  if (qty > rec.qty + EPS) no(`${rec.id} has ${rec.qty} left to make, not ${qty}.`);
  const begun = (rec.ordered_qty ?? rec.qty) - rec.qty > EPS, list = partsList(ds, { ...rec, qty: rec.ordered_qty ?? rec.qty }) ?? [];
  const givenUsed = !!q.used && Object.keys(q.used).length > 0;
  const wants = new Map<string, number>(givenUsed ? [] : list.map((n) => [n.product, r3(n.per_unit * qty + (begun ? 0 : n.per_order))]));
  for (const [product, v] of Object.entries(q.used ?? {})) {
    const there = c.lines.some((l) => l.product === product) ? lineBook(c, product).there : no(`${product} was not sent on ${c.id}.`), n = r3(Number(v));
    if (!(n >= 0)) no(`The quantity of ${product} used must be 0 or more.`);
    if (n > there + EPS) no(`${c.id} has ${there} of ${product} left, not ${n}.`);
    if (n > 0) wants.set(product, n);
  }
  // used up on this challan first, then on the order's others with the same job worker
  const same = [c, ...openOf(ds, rec.id).filter((x) => x.id !== c.id && x.job_worker === c.job_worker)], used = same.map(() => ({}) as Record<string, number>), covered: Record<string, number> = {}, more: string[] = [];
  const done = q.final || rec.qty - qty <= EPS, other = openOf(ds, rec.id).filter((x) => x.job_worker !== c.job_worker);
  for (const [product, want] of wants) {
    let open = want;
    const away = same.some((x) => x.lines.some((l) => l.product === product));
    same.forEach((x, i) => { const n = r3(Math.min(open, x.lines.some((l) => l.product === product) ? lineBook(x, product).there : 0)); if (n > EPS) { used[i][product] = n; open = r3(open - n); } });
    if (away && open > EPS) more.push(`${open} of ${nameOf(ds, product)}`);
    covered[product] = other.some((x) => x.lines.some((l) => l.product === product)) ? want : r3(want - open);
  }
  if (givenUsed) for (const n of list) if (same.some((x) => x.lines.some((l) => l.product === n.product))) covered[n.product] = Infinity;
  // the last goods are in: what is left of a part sent in whole units is used up as well
  if (done) same.forEach((x, i) => x.lines.forEach((l) => {
    const left = r3(lineBook(x, l.product).there - (used[i][l.product] ?? 0));
    if (left > EPS && left < 1 && isWhole(ds, l.product) && list.some((n) => n.product === l.product)) used[i][l.product] = r3((used[i][l.product] ?? 0) + left);
  }));
  const posted = postActual(ds, { action: "receive", order: rec.id, qty, date: on, final: q.final, note: q.note || `Back from the job worker on ${c.id}` }, { covered });
  if (!posted.dataset) return no(posted.report.message);
  const receipts = posted.report.movements.filter((m) => posted.dataset!.movements!.some((x) => x.id === m && x.type === "receipt" && x.product === rec.product));
  let next = posted.dataset as Dataset, mine = c;
  same.forEach((x, i) => {
    if (i && !Object.keys(used[i]).length) return;
    const with_ = { ...x, returns: [...x.returns!, { date: on, kind: "processed" as const, product: rec.product, qty: i ? 0 : qty, reference: (q.reference ?? "").trim(), movements: receipts, used: used[i] }] };
    next = keep(next, with_, on);
    if (!i) mine = with_;
  });
  const charge = c.charge > 0 ? ` Their charge is ${says(ds, moneyRounder(currencyOf(ds))(qty * c.charge))}: enter their invoice against ${c.id} on Buying.` : "";
  return { dataset: next, id: c.id, message: `${qty} of ${nameOf(ds, rec.product)} back on ${c.id}. ${more.length ? `They took ${more.join(", ")} more than was sent; that was taken out of stock here. ` : ""}${leftOn(ds, mine)}${charge}` };
}

/** The quantity of a part to take off a challan; empty means all of it. */
function partOn(ds: Dataset, c: Challan, q: Request) {
  const product = q.product || (c.lines.length === 1 ? c.lines[0].product : no("Say which part."));
  if (!c.lines.some((l) => l.product === product)) no(`${product} was not sent on ${c.id}.`);
  const there = lineBook(c, product).there, qty = q.qty == null ? there : r3(Number(q.qty));
  if (there <= EPS) no(`No ${product} is left at the job worker on ${c.id}.`);
  if (!(qty > 0)) no("Say how much: more than 0.");
  return qty > there + EPS ? no(`${c.id} has ${there} of ${product} left, not ${qty}.`) : { product, qty };
}

/** Take `qty` of a part back into stock: its issues are reversed, the latest first; the rest of one goes out again. */
function takeBack(ds: Dataset, c: Challan, product: string, qty: number, on: string): { dataset: Dataset; challan: Challan; movements: string[] } {
  let next = ds, open = qty;
  const challan = structuredClone(c), movements: string[] = [];
  for (const l of challan.lines.filter((x) => x.product === product)) {
    for (const id of [...(l.movements ?? [])].reverse()) {
      if (open <= EPS) break;
      const m = next.movements!.find((x) => x.id === id);
      if (!m) continue;
      const r = postActual(next, { action: "reverse", movement: id, date: on }, { challan: c.id });
      if (!r.dataset) return no(r.report.message);
      next = r.dataset as Dataset;
      movements.push(...r.report.movements);
      const rest = r3(m.qty - open), at = l.movements!.indexOf(id);
      open = r3(Math.max(0, open - m.qty));
      l.movements!.splice(at, 1, ...(rest > EPS ? issueTo(next, next.receipts?.find((x) => x.id === c.order) ?? null, c.job_worker, { location: l.location, product, qty: rest }, on, `Still at the job worker on ${c.id}`, c.order, m.batch ?? null) : []));
    }
  }
  if (open > EPS) no(`The issues of ${product} on ${c.id} are not in the journal, so it can't be put back. Count the stock instead.`);
  return { dataset: next, challan, movements };
}

function backUnused(ds: Dataset, q: Request, on: string): Done {
  const c = challanOf(ds, q.id, on), { product, qty } = partOn(ds, c, q), back = takeBack(ds, c, product, qty, on);
  const now = { ...back.challan, returns: [...back.challan.returns!, { date: on, kind: "unused" as const, product, qty, reference: (q.reference ?? "").trim(), movements: back.movements, used: {} }] };
  return { dataset: keep(back.dataset, now, on), id: c.id, message: `${qty} of ${nameOf(ds, product)} back unused from ${c.id} and in stock again. ${leftOn(ds, now)}` };
}

function writeOff(ds: Dataset, q: Request, on: string): Done {
  const c = challanOf(ds, q.id, on), { product, qty } = partOn(ds, c, q), next = structuredClone(ds);
  const now = { ...c, returns: [...c.returns!, { date: on, kind: "lost" as const, product, qty, reference: (q.reference ?? "").trim(), movements: [], used: {} }] };
  const rec = next.receipts?.find((r) => r.id === c.order), line = c.lines.find((l) => l.product === product)!, list = rec ? partsList(next, rec) ?? [] : [];
  const again = !!rec && list.some((n) => n.product === product);
  if (again) { stateDraws(next, rec); drawReservation(rec, line.location, product, -qty); }   // the order needs that much from stock again
  return { dataset: keep(next, now, on), id: c.id, message: `${qty} of ${nameOf(ds, product)} on ${c.id} written off, worth ${says(ds, moneyRounder(currencyOf(ds))(qty * line.value))}. They count as supplied to the job worker, so tax is due on them.${again ? ` ${rec.id} needs as much again: the plan covers it.` : ""} ${leftOn(ds, now)}` };
}

function cancelChallan(ds: Dataset, q: Request, on: string): Done {
  const c = challanOf(ds, q.id, on);
  if (c.returns!.length) no(`Something came back on ${c.id} already, so it can't be cancelled. Take back what is left there.`);
  let next = ds, now = c;
  for (const l of c.lines) { const back = takeBack(next, now, l.product, l.qty, on); next = back.dataset; now = back.challan; }
  next = { ...next, challans: next.challans!.map((x) => (x.id === c.id ? { ...c, cancelled: true, note: q.note || c.note } : x)) };
  return { dataset: next, id: c.id, message: `${c.id} cancelled: its parts are in stock again.` };
}

export const JOBWORK = { send_parts: sendParts, back_processed: backProcessed, back_unused: backUnused, write_off: writeOff, cancel_challan: cancelChallan } as const;

/** The unit code a GST return wants for a unit of measure. */
const UQC: Record<string, string> = { KG: "KGS", KGS: "KGS", G: "GMS", GM: "GMS", GMS: "GMS", T: "TON", MT: "TON", TON: "TON", L: "LTR", LTR: "LTR", ML: "MLT", M: "MTR", MTR: "MTR", CM: "CMS", M2: "SQM", SQM: "SQM", M3: "CBM", CBM: "CBM",
  EA: "NOS", NO: "NOS", NOS: "NOS", UNIT: "UNT", PC: "PCS", PCS: "PCS", BOX: "BOX", SET: "SET", PAIR: "PRS", ROLL: "ROL", BAG: "BAG", DOZ: "DOZ" };

export function jobWorkView(ds: Dataset, asOf = today(ds)): S["JobWorkView"] {
  const cur = currencyOf(ds), round = moneyRounder(cur), warn = ds.job_work?.warn_days ?? 30, place = (id: string) => (ds.locations ?? []).find((l) => l.id === id), product = (id: string) => (ds.products ?? []).find((p) => p.id === id);
  const own = String((ds.settings as { company_tax_id?: string | null }).company_tax_id ?? "").trim(), entity = (id: string) => (ds.entities ?? []).find((e) => e.id === (place(id) as { entity?: string } | undefined)?.entity);
  const gstin = (id: string) => (place(id)?.tax_id || (place(id)?.type === "supplier" ? "" : entity(id)?.tax_id || own) || "").trim(), unit = (id: string) => unitOf(ds, id);
  const orders = new Map([...(ds.closed_orders ?? []), ...(ds.receipts ?? [])].map((o) => [o.id, o])), openRun = new Set((ds.receipts ?? []).map((r) => r.id));
  const deemed: S["DeemedSupply"][] = [], stock = new Map<string, S["StockAtJobWorker"]>(), challans = challansOf(ds);
  const rows = challans.map((c): S["ChallanRow"] => {
    const lines = c.lines.map((l) => {
      const { there, ...went } = lineBook(c, l.product), due = addDays(c.sent_on, limitOf(ds, l.capital_goods)), value = round(there * l.value);
      if (there > EPS) {
        const k = `${c.job_worker}\u0001${l.product}`, s = stock.get(k);
        stock.set(k, { job_worker: c.job_worker, job_worker_name: nameOf(ds, c.job_worker), product: l.product, product_name: nameOf(ds, l.product), unit: unit(l.product), qty: r3((s?.qty ?? 0) + there), value: round((s?.value ?? 0) + value),
          challans: [...(s?.challans ?? []), c.id], first_due: s && s.first_due < due ? s.first_due : due });
        if (due < asOf) deemed.push({ challan: c.id, job_worker: c.job_worker, job_worker_name: nameOf(ds, c.job_worker), product: l.product, product_name: nameOf(ds, l.product), qty: there, value, tax_rate: productRate(ds, l.product), tax: round(value * productRate(ds, l.product)), sent_on: c.sent_on, due });
      }
      return { product: l.product, product_name: nameOf(ds, l.product), hsn: hsnOf(product(l.product)), unit: unit(l.product), location: l.location, qty: l.qty, value: l.value, capital_goods: l.capital_goods, ...went, at_job_worker: there, due, days_left: diffDays(asOf, due) };
    });
    const out = lines.filter((l) => l.at_job_worker > EPS).sort((a, b) => a.due.localeCompare(b.due)), due = out[0]?.due ?? null, left = due ? diffDays(asOf, due) : null, made = orders.get(c.order)?.product ?? null;
    return { id: c.id, job_worker: c.job_worker, job_worker_name: nameOf(ds, c.job_worker), job_worker_gstin: gstin(c.job_worker), ship_from: c.ship_from, ship_from_name: nameOf(ds, c.ship_from), ship_from_gstin: gstin(c.ship_from),
      order: c.order, order_product: made, order_product_name: made ? nameOf(ds, made) : "", order_open: openRun.has(c.order), sent_on: c.sent_on, vehicle: c.vehicle, charge: c.charge, processed: processedOn(c),
      status: c.cancelled ? "cancelled" : !out.length ? "closed" : left! < 0 ? "overdue" : left! <= warn ? "due soon" : "at job worker", due, days_left: left,
      value_out: round(sum(out, (l) => l.at_job_worker * l.value)), value_sent: round(sum(lines, (l) => l.qty * l.value)), lines, returns: c.returns!, note: c.note } as S["ChallanRow"];
  }).sort((a, b) => b.sent_on.localeCompare(a.sent_on) || b.id.localeCompare(a.id));

  const to_send = (ds.receipts ?? []).filter((r) => r.kind === "production").flatMap((r): S["OrderToSend"][] => {
    const step = outsideStep(ds, r), on = challans.filter((c) => c.order === r.id && !c.cancelled);
    if (!step && !on.length) return [];
    const parts = partsToSend(ds, r), who = step?.supplier ?? on[0].job_worker;
    return parts.length ? [{ order: r.id, product: r.product, product_name: nameOf(ds, r.product), location: r.location, qty: r.qty, start: r.start_date ?? null, job_worker: who, job_worker_name: nameOf(ds, who), charge: step?.charge ?? on[0].charge, parts, on_challans: on.map((c) => c.id) }] : [];
  }).sort((a, b) => (a.start ?? "").localeCompare(b.start ?? ""));

  // ITC-04 covers April to September and October to March
  const year = Number(asOf.slice(0, 4)), month = Number(asOf.slice(5, 7)), first = month >= 4 && month <= 9, y = month < 4 ? year - 1 : year;
  const [period_start, period_end] = first ? [`${y}-04-01`, `${y}-09-30`] : [`${y}-10-01`, `${y + 1}-03-31`], within = (d: string) => d >= period_start && d <= period_end;
  const row = (table: string, c: Challan, date: string, id: string, qty: number, value: number | null, capital: boolean, theirs = ""): S["Itc04Row"] => ({ table, challan: c.id, date, job_worker: c.job_worker, job_worker_gstin: gstin(c.job_worker), job_worker_state: stateName(place(c.job_worker)?.tax_id, place(c.job_worker)?.region),
    their_challan: theirs, product: id, description: nameOf(ds, id), hsn: hsnOf(product(id)), uqc: UQC[unit(id).toUpperCase()] ?? "OTH", qty, value, goods: capital ? "Capital goods" : "Inputs", kind: table === "4" ? "sent" : "back" });
  const live = challans.filter((c) => !c.cancelled), itc04 = [
    ...live.filter((c) => within(c.sent_on)).flatMap((c) => c.lines.map((l) => row("4", c, c.sent_on, l.product, l.qty, round(l.qty * l.value), l.capital_goods))),
    ...live.flatMap((c) => c.returns!.filter((r) => r.kind !== "lost" && r.qty > EPS && within(r.date)).map((r) => row("5A", c, r.date, r.product, r.qty, null, r.kind === "unused" && c.lines.some((l) => l.product === r.product && l.capital_goods), r.reference))),
  ].sort((a, b) => a.table.localeCompare(b.table) || a.date.localeCompare(b.date) || a.challan.localeCompare(b.challan));
  return { as_of: asOf, currency: cur, company_gstin: own || (ds.entities ?? []).find((e) => e.tax_id)?.tax_id || "", challans: rows, stock: [...stock.values()].sort((a, b) => a.first_due.localeCompare(b.first_due)), deemed, to_send,
    period: `${first ? "April to September" : "October to March"} ${first ? y : `${y}-${String(y + 1).slice(2)}`}`, period_start, period_end, itc04, value_out: round(sum([...stock.values()], (s) => s.value)), deemed_tax: round(sum(deemed, (d) => d.tax)) };
}
