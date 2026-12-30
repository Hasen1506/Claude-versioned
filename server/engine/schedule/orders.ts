// The orders to put in sequence, with their operations, dates and parts.
import { computePlanBundle, diffDays } from "../core.ts";
import { canonicalPlanInput } from "../plan/input.ts";
import { grAfter, grBefore, locationCalendar, runHours, schedule as leadSchedule, scheduleMake } from "../plan/leadtime.ts";
import { nodeKey } from "../plan/model.ts";
import type { SupplyOption } from "../plan/network.ts";
import { entering, needs } from "../plan/structure.ts";
import type { Placed } from "../plan/mrp.ts";
import { type MachineClock, dayTurn } from "./clock.ts";
import { NoWorkingTime, toDay, toIso, type Day } from "../plan/time.ts";
import type { Dataset } from "../../types.ts";

/** What a customer waits for from an order, straight from it or through what is made and shipped with it: how much of the
 *  order it takes, the hour it has to be off the line by, and which `units` of whose demand (`leaf`, for the customer's line `of`) it is; `late`: how much of that line is late in the plan;
 *  `asks`: the day the plan draws it here, which decides whose turn it is (a load leaves with all that goes on it, also what could have left later);
 *  `through`: it reaches the customer in the goods of another run of this schedule, so whether it is there in time is seen at that one. */
export interface Want { byHr: number; qty: number; priority: number; leaf: string; units: number; of: string; late: number; asks: Day; through?: boolean }

/** A part a step uses: how much of it, what of that comes at which hour, and what it takes from the runs of this schedule:
 *  the units after the first `from` a run makes, which are for others the plan serves first. Runs with the same `pool` may
 *  take each other's: whichever is made first uses what is there first. Null when these are set aside for this run alone. */
export interface PartNeed { product: string; qty: number; needHr: number; pool: string | null; comes: [hr: number, qty: number, supply: string | null][]; made: { id: string; from: number; qty: number }[] }

export interface SchedOrderSpec {
  id: string;
  order: string; // the order it is a run of: a firm order may be worked in more than one
  location: string;
  product: string;
  group: string;
  qty: number;
  releaseHr: number;
  couldHr: number; // the first hour it may start on: before its release, when starting then saves a customer
  early?: boolean; // it may start before its release: `releaseHr` is `couldHr`
  dueHr: number; // when the first of it is wanted
  whole: boolean; // comes in whole units only
  pool: Want[]; // everything wanted from this product's runs here, soonest first: the run that is done first serves it first
  wants: Want[]; // of that, what the plan gives this run's own goods to
  priority: number;
  readyFrom: ((startHr: number) => number) | null; // when it is ready if it starts then, where the recipe gives a lead time in days
  dayStart: number;
  afterHr: number; // hours between the end of the run and the goods being ready to use
  mrpStartDate: string;
  mrpDueDate: string;
  firm: boolean;
  frozen: boolean;
  partsReadyHr: number;
  missingParts: string[];
  totalWorkHours: number;
  placed: Placed | null; // where the plan put it
  after: ((hr: number) => number) | null; // what follows the last machine: waiting, or a step done outside
  rests: boolean; // the last step is followed by days of waiting: the goods are there on a morning
  parts: PartNeed[]; // of a run that is on no machine: it begins when they are there
  steps: {
    seq: number;
    qty: number; // what enters the step
    whole: boolean;
    parts: PartNeed[];
    inOneGo: boolean; // a batch: nothing is ready before all of it is
    resource: string;
    alternatives: string[];
    tools: string[];
    setupHours: number;
    runHours: number;
    laborHours: number;
    labor: string | null;
    before: ((hr: number) => number) | null; // the same between the machine before it and this one
  }[];
}

/** Of a list one after the other, the `qty` that come after the first `from`: of each how much, and how much of it is before that. */
function cutFrom<T extends { qty: number }>(list: T[], from: number, qty: number): [of: T, qty: number, off: number][] {
  const out: [T, number, number][] = [];
  let at = 0;
  for (const x of list) {
    const off = Math.max(0, from - at), n = Math.min(x.qty - off, from + qty - Math.max(at, from));
    if (n > 1e-9) out.push([x, n, off]);
    at += x.qty;
  }
  return out;
}

export function buildOrderSpecs(
  ds: Dataset,
  origin: string,
  dayStart: number,
  frozenDays: number,
  clocks: Map<string, MachineClock>,
): { specs: SchedOrderSpec[]; withoutRouting: number } {
  const { plan, requirements, pegs, reqCoverage, placed } = computePlanBundle(ds), data = canonicalPlanInput(ds);
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const psById = new Map((ds.production_sources ?? []).map((p) => [p.id, p]));
  const reqById = new Map(requirements.map((r) => [r.id, r]));
  const day = (iso: string) => Math.max(0, diffDays(origin, iso)), turn = dayTurn(clocks.values(), dayStart);

  // Who waits for each order, and by when: the plan's own links, followed to the customers. A customer at the plant has
  // the whole of the day asked for; a run or a shipment that draws on the order starts in the morning, in time to be there.
  const pegsFrom = new Map<string, typeof pegs>();
  for (const p of pegs) {
    if ((p.supply_kind !== "order" && p.supply_kind !== "receipt") || p.qty <= 1e-9) continue;
    if (!pegsFrom.has(p.supply_id)) pegsFrom.set(p.supply_id, []);
    pegsFrom.get(p.supply_id)!.push(p);
  }
  const planned = new Map(plan.orders.map((o) => [o.id, o])), firm = new Map(data.receipts.map((r) => [r.id, r]));
  type Wait = Omit<Want, "byHr"> & { on: Day; allDay: boolean; past?: boolean }; // past: its date was gone when the plan began
  const waits = new Map<string, Wait[]>();
  /** What `id` draws on the day `drawn`: the day it is drawn when `id` is to be there on `on`, as much later or sooner as its
   *  start would be. */
  const drawnBy = (id: string, drawn: Day, on: Day): Day => {
    const o = planned.get(id), rc = firm.get(id), was = o ? toDay(o.available_date) : rc ? rc.confirmed_date ?? rc.due_date : on;
    if (was === on) return drawn;
    const ps = rc?.kind === "production" ? data.productionSourceById.get(rc.source ?? "") : undefined;
    // a load leaves so many days before it arrives, whether all of it goes at once or some of it later
    const lane = o?.kind === "transfer" ? o : rc?.kind === "transfer" && rc.source ? { kind: rc.kind, source_id: rc.source, location: rc.location, product: rc.product } : null;
    if (lane && on >= toDay(origin)) return leadSchedule(data, { kind: "transfer", source_id: lane.source_id, node: nodeKey(lane.location, lane.product) } as SupplyOption, o?.qty ?? rc!.qty, { available: on }).start_date;
    const start = (available: Day) => (o ? leadSchedule(data, { kind: o.kind, source_id: o.source_id, node: nodeKey(o.location, o.product) } as SupplyOption, o.qty, { available }).start_date
      : ps ? scheduleMake(data, ps, rc!.qty, { available }).start_date : available);
    try {
      return drawn + start(on) - start(was);
    } catch (e) {
      if (!(e instanceof NoWorkingTime)) throw e;
    }
    return drawn + on - was;
  };
  const pegsOn = new Map<string, typeof pegs>();
  for (const p of pegs) if (p.qty > 1e-9) (pegsOn.get(p.requirement_id) ?? pegsOn.set(p.requirement_id, []).get(p.requirement_id)!).push(p);
  /** Who waits for what an order draws, shared out over the supplies it draws from: the first to come serves the first. */
  const shares = new Map<string, Map<string, Wait[]>>();
  const shareOf = (r: (typeof requirements)[number], supply: string): Wait[] => {
    let by = shares.get(r.id);
    if (!by) {
      shares.set(r.id, (by = new Map()));
      const parent = r.parent_order!, total = planned.get(parent)?.qty ?? firm.get(parent)?.qty ?? 0, each = total > 0 ? r.qty / total : 0;
      const queue = each > 0 ? waitsOf(parent).map((w) => ({ ...w, on: drawnBy(parent, toDay(r.date), w.on), allDay: false, asks: toDay(r.date), ...(planned.get(parent)?.kind === "make" || firm.get(parent)?.kind === "production" ? { through: true } : {}), qty: w.qty * each })) : [];
      // a run of several days works off what it takes day by day: the last of it can come as many days later
      const uses = (reqCoverage.get(r.id)?.uses ?? []).map(([d, qty]) => ({ later: diffDays(r.date, d), qty }));
      let i = 0, k = 0;
      const there = new Map((reqCoverage.get(r.id)?.comes ?? []).map((c) => [c.supply ?? "", c.day ?? "9999"]));
      const comes = (p: (typeof pegs)[number]) => (p.supply_kind === "on_hand" ? "" : there.get(p.supply_id) ?? "9999");
      for (const p of [...(pegsOn.get(r.id) ?? [])].sort((a, b) => (comes(a) < comes(b) ? -1 : comes(a) > comes(b) ? 1 : 0))) {
        const mine = by.get(p.supply_id) ?? by.set(p.supply_id, []).get(p.supply_id)!;
        for (let left = p.qty; i < queue.length && left > 1e-9;) {
          while (k < uses.length - 1 && uses[k].qty <= 1e-9) k++;
          const w = queue[i], qty = Math.min(left, w.qty, k < uses.length - 1 ? uses[k].qty : Infinity), units = (w.units * qty) / w.qty;
          mine.push({ ...w, on: w.on + (uses[k]?.later ?? 0), qty, units });
          if (uses[k]) uses[k].qty -= qty;
          left -= qty;
          w.qty -= qty;
          w.units -= units;
          if (w.qty <= 1e-9) i++;
        }
      }
    }
    return by.get(supply) ?? [];
  };
  const waitsOf = (id: string): Wait[] => {
    const known = waits.get(id);
    if (known) return known;
    const out: Wait[] = [], seen = new Set<string>();
    waits.set(id, out); // goods that come round again (repairs) are followed once
    for (const p of pegsFrom.get(id) ?? []) {
      const r = reqById.get(p.requirement_id);
      if (!r) continue;
      if (r.kind === "forecast" || r.kind === "sales_order") {
        out.push({ on: toDay(r.date), asks: toDay(r.date), allDay: true, past: r.past_due, qty: p.qty, priority: r.priority, leaf: `${id}\u0001${r.id}`, units: p.qty, of: r.id, late: reqCoverage.get(r.id)?.lateQty ?? 0 });
      } else if (r.parent_order && !seen.has(r.id)) {
        seen.add(r.id);
        out.push(...shareOf(r, id));
      }
    }
    return out.sort((a, b) => a.on - b.on || Number(a.allDay) - Number(b.allDay) || a.priority - b.priority);
  };
  const wantsOf = (id: string, location: string, product: string): Want[] => waitsOf(id).map(({ on, allDay, past, ...w }) => {
    const off = grBefore(data, location, product, on); // off the line in time to be received and checked
    return { ...w, byHr: past ? 0 : Math.max(0, off - toDay(origin)) * 24 + (allDay && off === on ? 24 + turn : dayStart) };
  });
  // What each order draws, with the stock, purchase or order the plan sets aside for it, so nothing is counted on twice.
  const partsOf = new Map<string, typeof requirements>();
  for (const r of requirements) {
    if (r.kind !== "dependent" || !r.parent_order || r.qty <= 1e-9) continue;
    if (!partsOf.has(r.parent_order)) partsOf.set(r.parent_order, []);
    partsOf.get(r.parent_order)!.push(r);
  }
  // Which units of a run each of those that draw on it gets: the first it makes go to who needs them first, as in the plan.
  const after = new Map<string, number>();
  for (const [id, of] of pegsFrom) {
    let given = 0;
    const needed = (p: (typeof of)[number]) => reqById.get(p.requirement_id)?.date ?? "";
    for (const p of [...of].sort((a, b) => needed(a).localeCompare(needed(b)))) {
      if (!after.has(`${id}\u0001${p.requirement_id}`)) after.set(`${id}\u0001${p.requirement_id}`, given);
      given += p.qty;
    }
  }

  // Collect both firmed production receipts & planned make orders inside scheduling horizon
  const rawOrders: {
    id: string;
    order: string;
    location: string;
    product: string;
    qty: number;
    startDate: string;
    dueDate: string;
    needDate: string;
    sourceId: string;
    firm: boolean;
  }[] = [];

  for (const r of ds.receipts ?? []) {
    if (r.kind !== "production" || (r.qty ?? 0) <= 0) continue;
    const ps = (ds.production_sources ?? []).find((p) => p.id === r.source) ?? (ds.production_sources ?? []).find((p) => p.location === r.location && p.product === r.product);
    // when it was planned to start, else as long before its date as the run takes
    const source = data.productionSourceById.get(ps?.id ?? "");
    const estStart = r.start_date ?? (source ? toIso(scheduleMake(data, source, r.qty, { available: toDay(r.due_date) }).start_date) : r.due_date);
    rawOrders.push({
      id: r.id,
      order: r.id,
      location: r.location,
      product: r.product,
      qty: r.qty,
      startDate: estStart < origin ? origin : estStart,
      dueDate: r.due_date,
      needDate: r.due_date,
      sourceId: ps?.id ?? r.source ?? "",
      firm: true,
    });
  }

  const allMakePlanned = plan.orders.filter((o) => o.kind === "make");
  for (const o of allMakePlanned) {
    rawOrders.push({
      id: o.id,
      order: o.id,
      location: o.location,
      product: o.product,
      qty: o.qty,
      startDate: placed.get(o.id)?.planned_start ?? o.start_date,
      dueDate: placed.get(o.id)?.planned_due ?? o.due_date,
      needDate: o.need_date,
      sourceId: o.source_id,
      firm: false,
    });
  }

  const pools = new Map<string, Want[]>();
  const dated = new Set(data.batches.filter((b) => b.expires_on !== null).map((b) => b.product));
  const goesOff = (product: string) => dated.has(product) || !!(data.productById.get(product)?.shelf_life_days && data.batchManaged(product));
  const here = new Map(rawOrders.map((o) => [o.id, o]));
  /** The goes a firm order is worked in, each a run of this schedule: the first has the order's own number. */
  const inRuns = (o: (typeof rawOrders)[number]): { ord: typeof o; from: number; at: Placed | null }[] => {
    const at = placed.get(o.id) ?? null;
    let from = 0;
    return at?.runs?.map((x, i) => {
      const ord = { ...o, id: i ? `${o.id}/${i + 1}` : o.id, qty: x.qty, startDate: x.start };
      from += x.qty;
      return { ord, from: from - x.qty, at: { ...at, steps: x.steps, end: x.end, out: x.out, start: x.start, due: x.due } };
    }) ?? [{ ord: o, from: 0, at }];
  };
  let withoutRouting = 0;
  const specs: SchedOrderSpec[] = [];

  for (const whole of rawOrders) for (const { ord, from, at } of inRuns(whole)) {
    const share = whole.qty > 0 ? ord.qty / whole.qty : 1, before = whole.qty > 0 ? from / whole.qty : 0; // its part of what the order takes, and what the runs before it take
    const ps = psById.get(ord.sourceId) ?? (ds.production_sources ?? []).find((p) => p.location === ord.location && p.product === ord.product);
    const source = data.productionSourceById.get(ps?.id ?? ""), enter = source ? entering(source) : null;
    const steps: SchedOrderSpec["steps"] = [], cal = locationCalendar(data, ord.location), rank = new Map((source?.operations ?? []).map((op, i) => [op.seq, i]));
    let tail: ((hr: number) => number) | null = null;
    const then = (f: (on: Day) => Day) => { // the morning of a day some working days on
      const was = tail;
      tail = (hr) => (f(toDay(origin) + Math.max(0, Math.floor(((was ? was(hr) : hr) - 1e-6 - turn) / 24))) - toDay(origin)) * 24 + turn;
    };
    for (const op of source?.operations ?? []) {
      const enters = Math.round(ord.qty * enter!.get(op.seq)! * 1e6) / 1e6, runHoursOf = runHours(op, enters);
      if (op.subcontract) then((on) => cal.addWorkdays(cal.nextWorkday(on), Math.ceil(op.subcontract!.workdays - 1e-9)));
      else if (op.resource && clocks.has(op.resource) && runHoursOf + op.setup_hours > 1e-9) {
        // a step runs everything that enters it: the good units and what this step and the ones after it lose
        steps.push({ seq: op.seq, qty: enters, whole: data.whole(ord.product), parts: [], inOneGo: !!op.batch_qty, resource: op.resource, alternatives: op.alternatives.filter((a) => a !== op.resource && clocks.has(a)),
          tools: op.tools.filter((t) => clocks.has(t)), setupHours: op.setup_hours, runHours: runHoursOf, labor: op.labor_resource, laborHours: Math.round(op.labor_hours_per_unit * enters * 1000) / 1000, before: tail });
        tail = null;
      }
      if (op.queue_workdays) then((on) => cal.addWorkdays(cal.nextWorkday(on + 1), op.queue_workdays));
    }
    if (!steps.length) withoutRouting += 1;

    const prod = prodById.get(ord.product);
    const group = prod?.setup_group || prod?.family || ord.product;
    const releaseDay = day(ord.startDate);
    const releaseHr = releaseDay * 24 + dayStart;
    const all = wantsOf(ord.order, ord.location, ord.product), wants = share < 1 ? cutFrom([...all].sort((a, b) => a.byHr - b.byHr), from, ord.qty).map(([w, qty]) => ({ ...w, qty, units: (w.units * qty) / w.qty })) : all;
    const reserved = planned.get(ord.order)?.sales_order ?? firm.get(ord.order)?.sales_order ?? "", pooled = [ord.location, ord.product, reserved].join("\u0001");
    const pool = pools.get(pooled) ?? pools.set(pooled, []).get(pooled)!;
    pool.push(...wants);
    const dueHr = wants[0]?.byHr ?? day(ord.needDate) * 24 + 24 + turn;

    // Parts: each is there when the supply the plan gives it to this order arrives. The step that uses it waits.
    const missingParts: string[] = [], loose: PartNeed[] = [];
    let partsReadyHr = releaseHr;
    const usedAt = new Map((source ? needs(data, source) : []).map((n) => [n.product, n.operation]));
    for (const r of partsOf.get(ord.order) ?? []) {
      const cover = reqCoverage.get(r.id);
      if (!cover) continue;
      let had = 0;
      const comes = (cover.comes ?? []).map((c) => ({ ...c, at: (had += c.qty) - c.qty })), used = new Map<string, number>();
      const mine = share < 1 ? cutFrom(comes, before * had, share * had).map(([c, qty, off]) => ({ ...c, qty, off })) : comes.map((c) => ({ ...c, off: 0 }));
      if (cover.arrives === null && (share === 1 || mine.some((c) => c.day === null))) {
        missingParts.push(r.product);
        continue;
      }
      const at = rank.get(usedAt.get(r.product) ?? -1) ?? 0, step = steps.find((x) => rank.get(x.seq)! >= at) ?? steps[0], needHr = Math.max(releaseHr, day(r.date) * 24 + dayStart);
      const part: PartNeed = { product: r.product, qty: r.qty * share, needHr, pool: null, comes: [], made: [] };
      for (const { supply, day: on, qty, at: was, off } of mine) {
        if (supply && here.has(supply)) {
          // made in this same schedule: there as that run hands it over
          if (!used.has(supply)) used.set(supply, (after.get(`${supply}\u0001${r.id}`) ?? 0) + off + comes.reduce((q, c) => q + (c.supply === supply && c.at < was ? c.qty : 0), 0));
          const first = used.get(supply)!;
          used.set(supply, first + qty);
          for (const [m, n, skip] of cutFrom(inRuns(here.get(supply)!).map((x) => ({ id: x.ord.id, qty: x.ord.qty })), first, qty)) {
            const same = part.made.find((x) => x.id === m.id);
            if (same) same.qty += n;
            else part.made.push({ id: m.id, from: skip, qty: n });
          }
          continue;
        }
        const hr = supply ? day(on!) * 24 + dayStart : 0;
        const same = part.comes.find((c) => c[0] === hr && c[2] === supply);
        if (same) same[1] += qty;
        else part.comes.push([hr, qty, supply]);
      }
      // what goes off, what is bought or made for one order, and what a released run has set aside is no other run's to take
      const own = ord.firm || goesOff(r.product) || (cover.comes ?? []).some((c) => c.supply && (planned.get(c.supply)?.sales_order ?? firm.get(c.supply)?.sales_order));
      if (!own) part.pool = [r.location, r.product].join("\u0001");
      (step?.parts ?? loose).push(part);
      partsReadyHr = Math.max(partsReadyHr, ...part.comes.map(([hr]) => hr));
    }

    const totalWorkHours = steps.reduce((s, st) => s + st.setupHours + st.runHours, 0);
    const known = new Map<number, number>();
    const readyFrom = source && source.fixed_lead_time_workdays !== null ? (startHr: number) => {
      const on = Math.max(0, Math.floor((startHr - turn) / 24));
      if (!known.has(on)) {
        let end = startHr;
        try {
          end = (scheduleMake(data, source, ord.qty, { start: toDay(origin) + on }).due_date - toDay(origin)) * 24 + dayStart;
        } catch (e) {
          if (!(e instanceof NoWorkingTime)) throw e;
        }
        known.set(on, end);
      }
      return known.get(on)!;
    } : null;
    const frozen = ord.firm && frozenDays > 0 && releaseDay < frozenDays;

    specs.push({
      id: ord.id,
      order: ord.order,
      location: ord.location,
      product: ord.product,
      group,
      qty: ord.qty,
      releaseHr,
      couldHr: ord.firm ? releaseHr : Math.min(releaseHr, dayStart),
      dueHr,
      mrpStartDate: ord.startDate,
      mrpDueDate: ord.dueDate,
      firm: ord.firm,
      frozen,
      whole: data.whole(ord.product),
      wants,
      pool,
      priority: Math.min(9, ...wants.map((w) => w.priority)),
      readyFrom,
      dayStart,
      afterHr: Math.max(0, grAfter(data, ord.location, ord.product, toDay(ord.dueDate)) - toDay(ord.dueDate)) * 24,
      partsReadyHr,
      missingParts,
      totalWorkHours,
      placed: at,
      after: tail,
      rests: !!source?.operations.at(-1)?.queue_workdays,
      parts: loose,
      steps,
    });
  }

  for (const p of [...pools.values(), ...specs.map((x) => x.wants)]) p.sort((a, b) => a.asks - b.asks || a.byHr - b.byHr || a.priority - b.priority);
  return { specs, withoutRouting };
}
