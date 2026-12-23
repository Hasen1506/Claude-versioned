/**
 * Loads and freight orders: what waits to leave, in vehicles, by lane and loading day, each group carried the
 * cheapest way. Costs come from a carrier's rate for the lane or, without one, from the lane's own cost, the same
 * figures the supply plan uses. A freight order moves planned -> tendered -> accepted -> shipped -> settled.
 */
import type { Dataset, TransportView } from "../types.ts";
import { addDays } from "./core.ts";
import { transitWholeDays } from "./plan/leadtime.ts";
import { stillToCome } from "./purchases.ts";
import { PostingRefused, issueDelivery, movedOn, postActual, transferOrigin } from "./execution.ts";

type FreightOrder = NonNullable<Dataset["freight_orders"]>[number];
type Lane = NonNullable<Dataset["lanes"]>[number];
type Vehicle = TransportView["groups"][number]["vehicles"][number];

const EPS = 1e-6;
const round = (n: number, places: number) => Math.round((n + Number.EPSILON) * 10 ** places) / 10 ** places;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

interface Item {
  kind: "delivery" | "transfer" | "purchase"; id: string; lane: Lane; day: string;
  kg: number; m3: number; units: number; late: boolean; unweighed: string[];
}

const planningMode = (lane: Lane) => lane.modes?.find((m) => m.default) ?? lane.modes?.[0];
const laneFor = (ds: Dataset, from: string, to: string): Lane | undefined =>
  (ds.lanes ?? []).filter((l) => l.origin === from && l.destination === to)
    .sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1) || String(a.id).localeCompare(String(b.id)))[0];
const placeName = (ds: Dataset, id: string) => (ds.locations ?? []).find((l) => l.id === id)?.name || id;
const carrierName = (ds: Dataset, id: string | null | undefined) =>
  id ? (ds.carriers ?? []).find((c) => c.id === id)?.name || id : "Lane's own cost";
const amount = (ds: Dataset, v: number) =>
  `${ds.settings?.currency ?? "INR"} ${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function measure(ds: Dataset, lines: { product: string; qty: number }[]) {
  const m = { kg: 0, m3: 0, units: 0, unweighed: [] as string[] };
  for (const { product, qty } of lines) {
    const p = (ds.products ?? []).find((x) => x.id === product);
    m.units += qty;
    if (p?.weight_kg == null) m.unweighed.push(product);
    m.kg += qty * (p?.weight_kg ?? 0);
    m.m3 += qty * (p?.volume_m3 ?? 0);
  }
  return m;
}

/** Delivery terms that leave the main carriage to the buyer. */
const COLLECT = new Set(["EXW", "FCA", "FAS", "FOB"]);

/** Every open delivery, transfer and collection that is not on a freight order and loads within the horizon. */
function toLoad(ds: Dataset, on: string): { items: Item[]; unplanned: TransportView["unplanned"] } {
  const last = addDays(on, ds.transport?.horizon_days ?? 14);
  const carried = new Set((ds.freight_orders ?? []).filter((f) => f.status !== "cancelled").flatMap((f) => [
    ...(f.deliveries ?? []).map((x) => `delivery:${x}`), ...(f.transfers ?? []).map((x) => `transfer:${x}`),
    ...(f.purchases ?? []).map((x) => `purchase:${x}`)]));
  const items: Item[] = [];
  const unplanned: TransportView["unplanned"] = [];
  const add = (kind: Item["kind"], id: string, lane: Lane, day: string, lines: { product: string; qty: number }[], gross?: number | null) => {
    if (day > last) return;
    const m = measure(ds, lines);
    items.push({ kind, id, lane, day: day < on ? on : day, ...m, ...(gross ? { kg: gross, unweighed: [] } : {}), late: day < on });
  };
  const leaves = (lane: Lane, arrives: string) => addDays(arrives, -transitWholeDays(planningMode(lane)?.transit_days ?? 0));

  for (const d of ds.deliveries ?? []) {
    if (d.issued_on || carried.has(`delivery:${d.id}`)) continue;
    const day = d.planned_on || on;
    if (day > last) continue;
    const lane = laneFor(ds, d.ship_from, d.customer);
    if (!lane) {
      unplanned.push({ kind: "delivery", id: d.id, why: `no lane from ${placeName(ds, d.ship_from)} to ${placeName(ds, d.customer)}` });
      continue;
    }
    add("delivery", d.id, lane, day, (d.lines ?? []).map((l) => ({ product: l.product, qty: l.picked ?? l.qty })), d.gross_kg);
  }
  for (const r of ds.receipts ?? []) {
    if (carried.has(`${r.kind}:${r.id}`)) continue;
    if (r.kind === "transfer") {
      const from = transferOrigin(ds, r);
      if (!from) continue;
      const left = (r.ordered_qty ?? r.qty) - movedOn(ds, r.id, "transfer_out", from, r.product);
      if (left <= EPS) continue;
      const named = (ds.lanes ?? []).find((l) => l.id === r.source && l.origin === from);
      const lane = named ?? laneFor(ds, from, r.location);
      if (!lane) unplanned.push({ kind: "transfer", id: r.id, why: `no lane from ${placeName(ds, from)} to ${placeName(ds, r.location)}` });
      else add("transfer", r.id, lane, leaves(lane, r.due_date), [{ product: r.product, qty: left }]);
    } else if (r.kind === "purchase") {
      const po = (ds.purchase_orders ?? []).find((p) => p.id === r.po);
      const terms = (ds.vendors ?? []).find((v) => v.supplier === po?.supplier)?.incoterms?.trim().split(/\s+/)[0];
      const open = stillToCome(r);
      if (!po?.sent_on || !terms || !COLLECT.has(terms.toUpperCase()) || open <= EPS) continue;
      const lane = laneFor(ds, po.supplier, r.location);
      if (!lane) unplanned.push({ kind: "purchase", id: r.id, why: `collected from ${placeName(ds, po.supplier)}, but no lane goes from there to ${placeName(ds, r.location)}` });
      else add("purchase", r.id, lane, leaves(lane, r.confirmed_date ?? r.due_date), [{ product: r.product, qty: open }]);
    }
  }
  return { items, unplanned };
}

/** One way to carry a lane. */
interface Option {
  carrier: string | null; mode: Vehicle["mode"]; capKg: number | null; capM3: number | null;
  cost: (kg: number, m3: number, units: number) => number;
}
const fits = (o: Option, kg: number, m3: number) =>
  (o.capKg === null || kg <= o.capKg + EPS) && (o.capM3 === null || m3 <= o.capM3 + EPS);

/** Each carrier's rate for the lane; the lane's own cost where no carrier has one, or when asked for. */
function options(ds: Dataset, lane: Lane, skip: string[] = [], own = false): Option[] {
  const main = planningMode(lane);
  const out: Option[] = [];
  for (const c of [...(ds.carriers ?? [])].sort((a, b) => a.id.localeCompare(b.id))) {
    if (c.blocked || skip.includes(c.id)) continue;
    for (const r of c.rates ?? []) {
      const mode = (lane.modes ?? []).find((m) => m.mode === r.mode);
      if (r.lane ? r.lane !== lane.id : !mode) continue;
      const m = mode ?? main;
      out.push({ carrier: c.id, mode: r.mode, capKg: r.capacity_kg || m?.vehicle_capacity_kg || null, capM3: r.capacity_m3 || m?.vehicle_capacity_m3 || null,
        cost: (kg, m3) => round(Math.max(r.min_charge ?? 0, (r.per_shipment ?? 0) + (r.per_kg ?? 0) * kg + (r.per_m3 ?? 0) * m3), 2) });
    }
  }
  if (main && (!out.length || own)) {
    const fixed = main.cost_per_shipment || Number((main as { fixed_cost?: number }).fixed_cost ?? 0);
    out.push({ carrier: null, mode: main.mode, capKg: main.vehicle_capacity_kg ?? null, capM3: main.vehicle_capacity_m3 ?? null,
      cost: (kg, m3, units) => round(fixed + (main.cost_per_kg ?? 0) * kg + (main.cost_per_m3 ?? 0) * m3 + (main.cost_per_unit ?? 0) * units, 2) });
  }
  return out;
}

/** First fit, heaviest first (then bulkiest), by the vehicle's kilograms and cubic metres. */
function pack(items: Item[], o: Option): Item[][] {
  const vehicles: { load: Item[]; kg: number; m3: number }[] = [];
  for (const it of [...items].sort((a, b) => b.kg - a.kg || b.m3 - a.m3 || a.id.localeCompare(b.id))) {
    let v = vehicles.find((x) => fits(o, x.kg + it.kg, x.m3 + it.m3));
    if (!v) vehicles.push(v = { load: [], kg: 0, m3: 0 });
    v.load.push(it);
    v.kg += it.kg;
    v.m3 += it.m3;
  }
  return vehicles.map((v) => v.load);
}

function toVehicle(lane: Lane, o: Option, load: Item[], on: string): Vehicle {
  const kg = sum(load.map((x) => x.kg)), m3 = sum(load.map((x) => x.m3)), units = sum(load.map((x) => x.units));
  const fills = [o.capKg ? kg / o.capKg : null, o.capM3 ? m3 / o.capM3 : null].filter((x): x is number => x !== null);
  const ids = (kind: Item["kind"]) => load.filter((x) => x.kind === kind).map((x) => x.id).sort();
  return {
    lane: String(lane.id), ship_from: lane.origin, ship_to: lane.destination, mode: o.mode, carrier: o.carrier, planned_on: on,
    deliveries: ids("delivery"), transfers: ids("transfer"), purchases: ids("purchase"),
    weight_kg: round(kg, 3), volume_m3: round(m3, 4), capacity_kg: o.capKg, capacity_m3: o.capM3,
    fill: fills.length ? round(Math.max(...fills), 4) : null, cost: o.cost(kg, m3, units),
    over: load.length === 1 && !fits(o, kg, m3), early: load.filter((x) => x.day > on).map((x) => x.id).sort(),
    late: load.filter((x) => x.late).map((x) => x.id).sort(), unweighed: [...new Set(load.flatMap((x) => x.unweighed))].sort(),
    weights: Object.fromEntries(load.map((x) => [x.id, round(x.kg, 3)])), units: Object.fromEntries(load.map((x) => [x.id, round(x.units, 6)])),
  };
}

function planLoads(ds: Dataset, on: string): Pick<TransportView, "groups" | "unplanned"> {
  const { items, unplanned } = toLoad(ds, on);
  const groups: TransportView["groups"] = [];
  const window = ds.transport?.window_days ?? 0;
  for (const lane of [...new Set(items.map((x) => x.lane))].sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
    let left = items.filter((x) => x.lane === lane).sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
    while (left.length) {
      const first = left[0].day;
      const until = addDays(first, window);
      const batch = left.filter((x) => x.day <= until);
      left = left.filter((x) => x.day > until);
      // a vehicle too small for something it must carry is the last resort, whatever it costs
      const costed = options(ds, lane).map((o) => {
        const vehicles = pack(batch, o).map((load) => toVehicle(lane, o, load, first));
        return { o, vehicles, cost: round(sum(vehicles.map((v) => v.cost)), 2), over: vehicles.some((v) => v.over) };
      }).sort((a, b) => Number(a.over) - Number(b.over) || a.cost - b.cost);
      if (!costed.length) {
        for (const x of batch) unplanned.push({ kind: x.kind, id: x.id, why: `lane ${lane.id} has no way of transport` });
        continue;
      }
      groups.push({ lane: String(lane.id), ship_from: lane.origin, ship_to: lane.destination, planned_on: first, vehicles: costed[0].vehicles, cost: costed[0].cost,
        choices: costed.map((c) => ({ carrier: c.o.carrier, name: carrierName(ds, c.o.carrier), mode: c.o.mode, vehicles: c.vehicles.length, cost: c.cost, too_small: c.over })) });
    }
  }
  return { groups, unplanned };
}

/** A freight order's cost (as billed once settled) shared by weight, by units where nothing has a weight, to the cent. */
function costLines(f: FreightOrder): TransportView["orders"][number]["lines"] {
  const ids = [...(f.deliveries ?? []).map((id) => ["delivery", id]), ...(f.transfers ?? []).map((id) => ["transfer", id]),
    ...(f.purchases ?? []).map((id) => ["purchase", id])];
  const kg = ids.map(([, id]) => f.weights?.[id] ?? 0);
  const units = ids.map(([, id]) => f.units?.[id] ?? 0);
  const basis = sum(kg) > EPS ? kg : sum(units) > EPS ? units : ids.map(() => 1);
  const total = sum(basis);
  const cents = Math.round((f.billed ?? f.planned_cost ?? 0) * 100);
  const quota = basis.map((b) => (cents * b) / total);
  const got = quota.map((q) => Math.floor(q + 1e-9));
  const rest = cents - sum(got);
  quota.map((q, i) => ({ i, part: q - got[i] })).sort((a, b) => b.part - a.part || a.i - b.i).slice(0, rest).forEach(({ i }) => { got[i] += 1; });
  return ids.map(([kind, id], i) => ({ kind, id, weight_kg: round(kg[i], 3), share: round(basis[i] / total, 4), cost: got[i] / 100 }));
}

const OPEN = ["planned", "tendered", "accepted", "shipped"];

export function runTransportEngine(ds: Dataset): TransportView {
  const on = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const { groups, unplanned } = planLoads(ds, on);
  const freight = ds.freight_orders ?? [];
  const per = new Map<string, TransportView["carriers"][number]>();
  const row = (id: string) => {
    if (!per.has(id)) per.set(id, { carrier: id, name: carrierName(ds, id), orders: 0, planned: 0, billed: 0, to_pay: 0, rejected: 0 });
    return per.get(id)!;
  };
  const orders = [...freight].sort((a, b) => b.id.localeCompare(a.id)).map((f) => {
    for (const id of new Set(f.rejected_by ?? [])) row(id).rejected += 1;
    if (f.carrier && f.status !== "cancelled") {
      const c = row(f.carrier);
      c.orders += 1;
      c.planned = round(c.planned + (f.planned_cost ?? 0), 2);
      c.billed = round(c.billed + (f.billed ?? 0), 2);
      c.to_pay = round(c.to_pay + Math.max(0, (f.billed ?? 0) - sum((f.bill_payments ?? []).map((p) => p.amount))), 2);
    }
    return { order: f, lines: costLines(f), difference: f.billed != null ? round(f.billed - (f.planned_cost ?? 0), 2) : null,
      pay_by: f.billed != null && f.carrier ? f.bill_due_on ?? null : null, active_voucher: null };
  });
  const settled = freight.filter((f) => f.billed != null);
  const vehicles = groups.flatMap((g) => g.vehicles);
  const notes: string[] = [];
  const low = ds.transport?.low_fill ?? 0.5;
  const light = vehicles.filter((v) => v.fill !== null && v.fill < low).length;
  if (light) notes.push(`${light} proposed vehicle${light > 1 ? "s are" : " is"} filled less than ${Math.round(low * 100)}%: a longer window (Transport settings) lets later loads share one.`);
  const unweighed = [...new Set(vehicles.flatMap((v) => v.unweighed))].sort();
  if (unweighed.length) notes.push(`${unweighed.slice(0, 6).join(", ")} ${unweighed.length > 1 ? "have" : "has"} no weight: the vehicles count them as weighing nothing. Give them a weight on the product.`);
  return {
    as_of: on, currency: ds.settings?.currency ?? "INR", groups, unplanned, orders, notes,
    carriers: [...per.values()].sort((a, b) => a.name.localeCompare(b.name)),
    planned_cost: round(sum(freight.filter((f) => OPEN.includes(f.status)).map((f) => f.planned_cost ?? 0)), 2),
    billed: round(sum(settled.map((f) => f.billed ?? 0)), 2),
    difference: round(sum(settled.map((f) => (f.billed ?? 0) - (f.planned_cost ?? 0))), 2),
  };
}

const refuse = (message: string): never => { throw new PostingRefused(message); };

export function executeTransportAction(ds: Dataset, action: string, input: Record<string, unknown>) {
  let next = structuredClone(ds);
  next.freight_orders ??= [];
  const day = typeof input.date === "string" && input.date ? input.date : next.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const report = { message: "", orders: [] as string[], documents: [] as string[], movements: [] as string[] };
  const done = (message: string) => ({ dataset: next, patch: null, report: { ...report, message }, view: runTransportEngine(next) });

  if (action === "plan") {
    const vehicles = planLoads(next, day).groups.flatMap((g) => g.vehicles);
    if (!vehicles.length) refuse("Nothing is waiting to be loaded.");
    let last = Math.max(0, ...next.freight_orders.map((f) => Number(/^FO-?(\d+)$/i.exec(f.id)?.[1] ?? 0)));
    for (const v of vehicles) {
      const id = `FO-${String(++last).padStart(4, "0")}`;
      const { cost, fill: _fill, over, early: _early, late: _late, unweighed: _unweighed, ...load } = v;
      next.freight_orders.push({ id, ...load, planned_cost: cost, status: "planned", rejected_by: [], bill: "", bill_entered_by: "",
        note: over ? "bigger than one vehicle: split it" : "" });
      report.orders.push(id);
    }
    return done(`Planned ${vehicles.length} freight order${vehicles.length > 1 ? "s" : ""}, ${amount(next, sum(vehicles.map((v) => v.cost)))}.`);
  }

  const id = String(input.order ?? "");
  const f = next.freight_orders.find((x) => x.id === id) ?? refuse(`Freight order ${id} not found.`);
  report.orders.push(id);
  const must = (status: string, verb: string) => { if (f.status !== status) refuse(`${id} is ${f.status}: only a ${status} freight order is ${verb}.`); };

  switch (action) {
    case "tender":
      must("planned", "tendered");
      if (!f.carrier) refuse(`${id} has no carrier: give the lane a carrier's rate, or ship it at the lane's own cost.`);
      Object.assign(f, { status: "tendered", tendered_on: day });
      return done(`${id} tendered to ${carrierName(next, f.carrier)} for ${amount(next, f.planned_cost)}.`);
    case "accept":
      must("tendered", "accepted");
      Object.assign(f, { status: "accepted", accepted_on: day });
      return done(`${carrierName(next, f.carrier)} accepted ${id}: it loads on ${f.planned_on}.`);
    case "reject": {
      must("tendered", "rejected");
      const lane = (next.lanes ?? []).find((l) => l.id === f.lane) ?? refuse(`Lane ${f.lane} no longer exists: cancel ${id}.`);
      const was = carrierName(next, f.carrier);
      f.rejected_by = [...(f.rejected_by ?? []), f.carrier!];
      const price = (o: Option) => o.cost(f.weight_kg, f.volume_m3, sum(Object.values(f.units ?? {})));
      const best = options(next, lane, f.rejected_by, true).filter((o) => fits(o, f.weight_kg, f.volume_m3))
        .sort((a, b) => Number(a.carrier === null) - Number(b.carrier === null) || price(a) - price(b))[0];
      if (!best?.carrier) {
        Object.assign(f, { status: "planned", carrier: null, tendered_on: null, planned_cost: best ? price(best) : f.planned_cost });
        return done(`${was} rejected ${id}; no other carrier's vehicle takes it: it is planned at the lane's own cost, ${amount(next, f.planned_cost)}.`);
      }
      Object.assign(f, { carrier: best.carrier, mode: best.mode, tendered_on: day, capacity_kg: best.capKg, capacity_m3: best.capM3, planned_cost: price(best) });
      return done(`${was} rejected ${id}; tendered to ${carrierName(next, best.carrier)} for ${amount(next, f.planned_cost)}.`);
    }
    case "ship": {
      if (f.status !== "accepted" && !(f.status === "planned" && !f.carrier))
        refuse(`${id} is ${f.status}: ${["planned", "tendered"].includes(f.status) ? "tender it and have the carrier accept it first" : "it cannot ship"}.`);
      const said: string[] = (f.purchases ?? []).map((x) => `${x} (collected)`);
      const take = (what: string, r: { dataset: Dataset | null; report: { ok: boolean; message: string; movements: string[] } }) => {
        if (!r.report.ok || !r.dataset) return refuse(`${id} cannot ship: ${r.report.message}`);
        next = r.dataset;
        report.movements.push(...r.report.movements);
        said.unshift(what);
      };
      for (const d of f.deliveries ?? []) {
        if ((next.deliveries ?? []).find((x) => x.id === d)?.issued_on) continue;
        take(d, issueDelivery(next, d, day));
        report.documents.push(d);
      }
      for (const t of f.transfers ?? [])
        if ((next.receipts ?? []).some((r) => r.id === t)) take(t, postActual(next, { action: "ship", order: t, date: day }));
      Object.assign(next.freight_orders!.find((x) => x.id === id)!, { status: "shipped", shipped_on: day });
      return done(`${id} left ${placeName(next, f.ship_from)} for ${placeName(next, f.ship_to)} on ${day} with ${said.join(", ") || "nothing new"}.`);
    }
    case "settle": {
      must("shipped", "settled");
      const billed = Number(input.billed);
      if (input.billed == null || !Number.isFinite(billed) || billed < 0) refuse("Enter the amount on the carrier's bill, 0 or more.");
      if (f.shipped_on && day < f.shipped_on) refuse("A freight bill cannot be dated before the goods left.");
      const bill = String(input.bill ?? input.reference ?? "").trim();
      const twin = bill && next.freight_orders.find((o) => o.status === "settled" && o.carrier === f.carrier && o.bill?.trim().toLowerCase() === bill.toLowerCase());
      if (twin) refuse(`Carrier bill ${bill} is already booked on ${twin.id}.`);
      const carrier = (next.carriers ?? []).find((c) => c.id === f.carrier);
      Object.assign(f, { status: "settled", billed: round(billed, 2), bill, settled_on: day, bill_due_on: addDays(day, carrier?.payment_days ?? 0) });
      const diff = round(billed - f.planned_cost, 2);
      return done(`${id} settled: ${amount(next, billed)}, ${diff >= 0 ? "+" : "−"}${amount(next, Math.abs(diff))} against the plan.`);
    }
    case "cancel":
      if (["shipped", "settled", "cancelled"].includes(f.status)) refuse(`${id} is ${f.status}: it cannot be cancelled.`);
      f.status = "cancelled";
      return done(`${id} cancelled: what it carried is waiting to be loaded again.`);
    default:
      return refuse(`"${action}" is not something this server can do with a freight order.`);
  }
}
