// Lead times and order scheduling (port of scp/plan/leadtime.py).
//   start_date     PO placed / production started / goods picked
//   due_date       goods physically arrive at (or finish in) the receiving location
//   available_date due_date + goods-receipt processing: usable for requirements
import { cmp, nodeKey, nodeLoc, nodeProd, type Calendar, type Data, type LocationProduct, type Operation,
  type ProductionSource, type TransportLane } from "./model.ts";
import type { SupplyOption } from "./network.ts";
import { entering, needs } from "./structure.ts";
import { dayCapacity, mergeIntervals, NoWorkingTime, shiftWindows, toIso, WorkCalendar, type Day } from "./time.ts";

const DEFAULT_CALENDAR: Calendar = { id: "SYS-MON-FRI", workdays: [0, 1, 2, 3, 4], holidays: [] };
const cals = new WeakMap<Calendar, WorkCalendar>();
function work(c: Calendar | null | undefined): WorkCalendar {
  if (!c) return new WorkCalendar(null);
  let w = cals.get(c);
  if (!w) cals.set(c, (w = new WorkCalendar(c)));
  return w;
}

export function locationCalendar(ds: Data, locId: string): WorkCalendar {
  const id = ds.locationById.get(locId)?.calendar || ds.settings.default_calendar;
  return work(id ? ds.calendarById.get(id) : DEFAULT_CALENDAR);
}

export function resourceCalendar(ds: Data, resourceId: string): WorkCalendar {
  const r = ds.resourceById.get(resourceId)!;
  const own = r.calendar ? ds.calendarById.get(r.calendar) : undefined;
  return own ? work(own) : locationCalendar(ds, r.location);
}

/** The freight lane a purchase travels on (first by priority), if modelled. */
export function supplierLane(ds: Data, supplier: string, location: string, product: string): TransportLane | null {
  let best: TransportLane | null = null;
  for (const ln of ds.lanesInto.get(location) ?? []) {
    if (ln.origin !== supplier || (ln.products && !ln.products.includes(product))) continue;
    if (!best || ln.priority < best.priority || (ln.priority === best.priority && cmp(ln.id, best.id) < 0)) best = ln;
  }
  return best;
}

export const planningMode = (ln: TransportLane) => ln.modes.find((m) => m.default) ?? ln.modes[0];

export const grDays = (lp: LocationProduct | undefined): number => lp?.gr_processing_days ?? 0;

const wholeDays = (x: number): number => Math.ceil(x - 1e-9);
/** Goods leave at the start of the day: a route of up to half a day arrives the same day. */
export const transitWholeDays = (x: number): number => Math.max(0, Math.ceil(x - 0.5 - 1e-9));

/** When goods received at loc on d are available. */
export function grAfter(ds: Data, loc: string, product: string, d: Day): Day {
  const gr = grDays(ds.locationProductByKey.get(nodeKey(loc, product)));
  if (gr <= 0) return d;
  return ds.settings.working_day_fences ? locationCalendar(ds, loc).addWorkdays(d, gr) : d + wholeDays(gr);
}

/** The latest receipt that is available on d. */
export function grBefore(ds: Data, loc: string, product: string, d: Day): Day {
  const gr = grDays(ds.locationProductByKey.get(nodeKey(loc, product)));
  if (gr <= 0) return d;
  return ds.settings.working_day_fences ? locationCalendar(ds, loc).addWorkdays(d, -gr) : d - wholeDays(gr);
}

export interface OpWindow {
  seq: number;
  resource: string | null; // null: done outside by a supplier
  labor_resource: string | null;
  start: Day; // first working day
  end: Day; // exclusive
  machine_hours: number;
  labor_hours: number;
  tools: string[];
  /** Hours by day on each machine, crew and tool, when the free hours decided them; else they are spread evenly. */
  daily?: Map<string, [Day, number][]>;
}

export interface Schedule {
  start_date: Day;
  due_date: Day;
  available_date: Day;
  ops: OpWindow[];
  ship_date?: Day;
  component_dates?: Map<string, Day>;
}

/** The good quantity one full batch of the largest batch step yields. */
export function batchMultiple(ps: ProductionSource): number | null {
  const enter = entering(ps);
  let best: number | null = null;
  for (const op of ps.operations) {
    const e = enter.get(op.seq)!;
    if (op.batch_qty && e > 0) best = Math.max(best ?? 0, op.batch_qty / e);
  }
  return best;
}

export const batchesOf = (op: Operation, qty: number): number =>
  op.batch_qty && qty > 0 ? Math.ceil(qty / op.batch_qty - 1e-9) : 0;
export const runHours = (op: Operation, qty: number): number => op.run_hours_per_unit * qty + op.batch_hours * batchesOf(op, qty);

interface Dur { seq: number; days: number; machine: number; labor: number }

/** Duration in workdays, machine and labour hours per operation, each sized for the units entering it. */
function opWorkdays(ds: Data, ps: ProductionSource, good: number): Dur[] {
  const enter = entering(ps);
  return ps.operations.map((op) => {
    const q = good * enter.get(op.seq)!;
    if (op.subcontract) return { seq: op.seq, days: op.subcontract.workdays, machine: 0, labor: 0 };
    const res = ds.resourceById.get(op.resource ?? "");
    const hours = op.setup_hours + runHours(op, q);
    let rate = 8;
    if (res) {
      const units = Math.min(op.parallel_units || 1, res.units);
      rate = hoursPerWorkdayPerUnit(res) * units;
    }
    return { seq: op.seq, days: rate > 0 ? hours / rate : 0, machine: hours, labor: op.labor_hours_per_unit * q };
  });
}

/** Productive hours one unit delivers on a usual working day (the average over the weekdays shifts run). */
export function hoursPerWorkdayPerUnit(r: { shifts: { start: string; end: string; break_minutes: number; break_start?: string | null; weekdays: number[] | null }[];
  shifts_per_day: number; hours_per_shift: number; efficiency: number }): number {
  if (!r.shifts.length) return r.shifts_per_day * r.hours_per_shift * r.efficiency;
  const worked: number[] = [];
  for (let d = 0; d < 7; d++) {
    const wins = mergeIntervals(
      r.shifts
        .filter((s) => !s.weekdays?.length || s.weekdays.includes(d))
        .flatMap((s) => shiftWindows({ ...s, break_start: s.break_start ?? null })),
    );
    const h = wins.reduce((sum, [a, b]) => sum + (b - a), 0);
    if (h > 0) worked.push(h);
  }
  return worked.length ? (worked.reduce((a, b) => a + b, 0) / worked.length) * r.efficiency : 0;
}

function shaped(ds: Data, rid: string | null): boolean {
  const r = rid ? ds.resourceById.get(rid) : undefined;
  return !!r && !!(r.calendar || r.shifts.length || r.capacity_changes.length);
}

/** Working days an operation occupies from day forward (or ending on day backward). */
function span(ds: Data, op: Operation, d: number, hours: number, cal: WorkCalendar, day: Day, forward: boolean): number {
  if (op.subcontract || !shaped(ds, op.resource)) return wholeDays(d);
  if (hours <= 1e-9) return 0;
  const res = ds.resourceById.get(op.resource!)!;
  const rcal = resourceCalendar(ds, op.resource!);
  let left = hours;
  let n = 0;
  let cur = day;
  for (let i = 0; i < 3660; i++) {
    if (cal.isWorkday(cur)) {
      n++;
      const dc = dayCapacity(res, rcal, cur);
      left -= dc.clockHours * dc.efficiency * Math.min(op.parallel_units || 1, dc.units);
      if (left <= 1e-9) return n;
    }
    cur += forward ? 1 : -1;
  }
  throw new NoWorkingTime(`${op.resource} has insufficient working time for step ${op.seq} within 3660 calendar days of ${toIso(day)}`);
}

/** The first day from `day` that a step's machine works: a run does not start, or call for its parts, while it is shut. */
function opens(ds: Data, op: Operation, cal: WorkCalendar, day: Day): Day {
  const res = op.subcontract ? undefined : ds.resourceById.get(op.resource!);
  if (!res) return day;
  for (let d = day; d < day + 3660; d++) if (cal.isWorkday(d) && dayCapacity(res, resourceCalendar(ds, res.id), d).clockHours > 0) return d;
  return day;
}

/** Use a declared alternative when the primary cannot complete the operation. */
function datedOperation(ds: Data, op: Operation, d: number, hours: number, cal: WorkCalendar, day: Day,
  forward: boolean): [Operation, number, number] {
  try {
    return [op, d, span(ds, op, d, hours, cal, day, forward)];
  } catch (failure) {
    if (!(failure instanceof NoWorkingTime)) throw failure;
    for (const rid of new Set(op.alternatives)) {
      const res = ds.resourceById.get(rid);
      if (!res || rid === op.resource) continue;
      const cand = { ...op, resource: rid };
      const units = Math.min(op.parallel_units || 1, res.units);
      const rate = hoursPerWorkdayPerUnit(res) * units;
      const duration = rate > 0 ? hours / rate : 0;
      try {
        return [cand, duration, span(ds, cand, duration, hours, cal, day, forward)];
      } catch (e) {
        if (!(e instanceof NoWorkingTime)) throw e;
      }
    }
    throw failure;
  }
}

function margins(ds: Data, ps: ProductionSource): [number, number] {
  const lp = ds.locationProductByKey.get(nodeKey(ps.location, ps.product));
  return lp ? [lp.float_before_workdays, lp.float_after_workdays] : [0, 0];
}

/** The day a run that is ready for use on `ready` (the next working morning) comes off the line: goods can go to a
 *  customer that same day, unless they still wait to be received, checked or let rest. */
export function finishedOn(ds: Data, ps: ProductionSource, start: Day, ready: Day): Day {
  const gr = grDays(ds.locationProductByKey.get(nodeKey(ps.location, ps.product)));
  const [before, after] = margins(ds, ps), cal = locationCalendar(ds, ps.location);
  if (gr > 0 || after > 0 || ps.operations.at(-1)?.queue_workdays || ready <= start) return ready;
  // a lead time in days says when the goods are there at the earliest; when the work takes longer, it is the day of the last hour
  const least = ps.fixed_lead_time_workdays === null ? start : cal.addWorkdays(cal.nextWorkday(start), before + ps.fixed_lead_time_workdays);
  return ready <= least ? ready : Math.max(least, cal.prevWorkday(ready - 1));
}

export function productionWorkdays(ds: Data, ps: ProductionSource, good: number): number {
  const [before, after] = margins(ds, ps);
  if (ps.fixed_lead_time_workdays !== null) return ps.fixed_lead_time_workdays + before + after;
  const durs = opWorkdays(ds, ps, good);
  const days = durs.map((x) => wholeDays(x.days));
  let total = 0;
  ps.operations.forEach((op, i) => {
    if (op.send_ahead_qty && i + 1 < ps.operations.length) {
      // overlapped: the next step starts after the send-ahead batch; it still ends after this step
      const [batchDays] = partialDuration(ps, op, good, share(op, good, ps), durs[i].days, durs[i].machine, true);
      total += Math.max(wholeDays(batchDays), days[i] - days[i + 1]) + op.queue_workdays;
    } else total += days[i] + op.queue_workdays;
  });
  return total + before + after;
}

function share(op: Operation, good: number, ps: ProductionSource): number {
  const q = good * entering(ps).get(op.seq)!;
  return op.send_ahead_qty && q > 0 ? Math.min(1, op.send_ahead_qty / q) : 1;
}

/** Work for a send-ahead batch: its first batch needs the whole setup; its final batch does not. */
function partialDuration(ps: ProductionSource, op: Operation, good: number, sh: number, days: number, hours: number,
  setup: boolean): [number, number] {
  if (op.subcontract) return [days * sh, 0];
  const w = (setup ? op.setup_hours : 0) + runHours(op, good * entering(ps).get(op.seq)! * sh);
  return [hours > 0 ? (days * w) / hours : 0, w];
}

const opWindow = (op: Operation, seq: number, start: Day, end: Day, mh: number, lh: number): OpWindow =>
  ({ seq, resource: op.resource, labor_resource: op.labor_resource, start, end, machine_hours: mh, labor_hours: lh, tools: op.tools });

/** Operations one after the other from st; an overlapped step lets the next one start after its send-ahead batch. */
function forwardPass(ds: Data, ps: ProductionSource, good: number, cal: WorkCalendar, st: Day, durs: Dur[]): [OpWindow[], Day] {
  const windows: OpWindow[] = [];
  let cursor = st;
  let prev: { op: Operation; start: Day; d: number; mh: number } | null = null;
  durs.forEach((dur, i) => {
    let op = ps.operations[i];
    let opStart = cal.nextWorkday(cursor);
    let minEnd: Day | null = null;
    let sh = 1;
    if (prev?.op.send_ahead_qty) {
      const { op: pop, start: pstart, d: pd, mh: pmh } = prev;
      sh = share(pop, good, ps);
      const [bd, bh] = partialDuration(ps, pop, good, sh, pd, pmh, true);
      const batch = cal.addWorkdays(pstart, span(ds, pop, bd, bh, cal, pstart, true));
      const early: Day = pop.queue_workdays ? cal.addWorkdays(cal.nextWorkday(batch), pop.queue_workdays) : batch;
      opStart = Math.min(opStart, cal.nextWorkday(early));
    }
    const [o, d, n] = datedOperation(ds, op, dur.days, dur.machine, cal, opStart, true);
    op = o;
    const first = n > 1 ? opens(ds, op, cal, opStart) : opStart;
    const shut = cal.workdaysBetween(opStart, first);
    opStart = first;
    if (prev?.op.send_ahead_qty) {
      const [td, th] = partialDuration(ps, op, good, sh, d, dur.machine, false);
      const tail = span(ds, op, td, th, cal, cal.nextWorkday(cursor), true);
      minEnd = tail > 0 ? cal.addWorkdays(cal.nextWorkday(cursor), tail - 1) + 1 : cursor;
    }
    let opEnd: Day = n > 0 ? cal.addWorkdays(opStart, n - shut - 1) + 1 : opStart;
    if (minEnd !== null && minEnd > opEnd) opEnd = minEnd;
    windows.push(opWindow(op, dur.seq, opStart, opEnd, dur.machine, dur.labor));
    cursor = op.queue_workdays ? cal.addWorkdays(cal.nextWorkday(opEnd), op.queue_workdays) : opEnd;
    prev = { op, start: opStart, d, mh: dur.machine };
  });
  return [windows, cursor];
}

function backwardPass(ds: Data, ps: ProductionSource, cal: WorkCalendar, due: Day, durs: Dur[]): OpWindow[] {
  const windows: OpWindow[] = [];
  let cursor = due;
  for (let i = durs.length - 1; i >= 0; i--) {
    const dur = durs[i];
    let op = ps.operations[i];
    const opEnd = op.queue_workdays ? cal.addWorkdays(cal.prevWorkday(cursor), -op.queue_workdays) : cursor;
    const [o, , n] = datedOperation(ds, op, dur.days, dur.machine, cal, cal.prevWorkday(opEnd - 1), false);
    op = o;
    const opStart = n > 0 ? cal.addWorkdays(cal.prevWorkday(opEnd - 1), -(n - 1)) : opEnd;
    windows.push(opWindow(op, dur.seq, opStart, opEnd, dur.machine, dur.labor));
    cursor = opStart;
  }
  return windows.reverse();
}

const roundHalfEven = (x: number): number => {
  const f = Math.floor(x);
  return x - f === 0.5 ? f + (f % 2) : Math.round(x);
};

/** When each component is needed: at the start of the step that uses it, else when production starts. */
export function componentDates(ds: Data, ps: ProductionSource, windows: OpWindow[], prod: Day): Map<string, Day> {
  const bySeq = new Map(windows.map((w) => [w.seq, w.start]));
  const first = windows.length ? windows[0].start : prod;
  return new Map(needs(ds, ps).map((n) => [n.product, (n.operation ? bySeq.get(n.operation) : undefined) ?? first]));
}

/** Backward from available, or forward from start (give exactly one). The order's start is its release: float
 *  before production, the operations, float after, goods receipt. */
export function scheduleMake(ds: Data, ps: ProductionSource, good: number, at: { available?: Day; start?: Day }): Schedule {
  const cal = locationCalendar(ds, ps.location);
  const [before, after] = margins(ds, ps);
  const durs = opWorkdays(ds, ps, good);
  let windows: OpWindow[] = [];
  let st: Day, prod: Day, end: Day, due: Day;
  const done = (): Schedule => {
    return { start_date: st, due_date: due, available_date: grAfter(ds, ps.location, ps.product, due), ops: windows, component_dates: componentDates(ds, ps, windows, prod) };
  };
  if (ps.fixed_lead_time_workdays !== null || !ps.operations.length) {
    const lt = ps.fixed_lead_time_workdays ?? 0;
    if (at.available !== undefined) {
      due = grBefore(ds, ps.location, ps.product, at.available);
      end = after ? cal.addWorkdays(cal.prevWorkday(due), -after) : due;
      prod = lt > 0 ? cal.addWorkdays(cal.prevWorkday(end), -lt) : end;
      st = before ? cal.addWorkdays(prod, -before) : prod;
    } else {
      st = cal.nextWorkday(at.start!);
      prod = before ? cal.addWorkdays(st, before) : st;
      end = lt > 0 ? cal.addWorkdays(prod, lt) : prod;
      due = after ? cal.addWorkdays(end, after) : end;
    }
    // routing present but lead time fixed: spread the operations evenly over the fixed window
    if (ps.operations.length) {
      const total = Math.max(1, cal.workdaysBetween(prod, end)), rests = ps.operations.reduce((n, o) => n + (o.queue_workdays || 0), 0);
      let cur = prod, rested = 0;
      const per = Math.max(0, total - rests) / ps.operations.length; // (the days it waits after a step are part of the lead time)
      durs.forEach((dur, i) => {
        rested += ps.operations[i].queue_workdays || 0;
        const nxt = i < durs.length - 1 ? cal.addWorkdays(prod, Math.min(total, roundHalfEven(per * (i + 1)) + rested)) : end;
        windows.push(opWindow(ps.operations[i], dur.seq, cur, Math.max(nxt, cur), dur.machine, dur.labor));
        cur = Math.max(nxt, cur);
      });
    }
    return done();
  }
  if (at.available !== undefined) {
    due = grBefore(ds, ps.location, ps.product, at.available);
    end = after ? cal.addWorkdays(cal.prevWorkday(due), -after) : due;
    windows = backwardPass(ds, ps, cal, end, durs);
    if (ps.operations.slice(0, -1).some((op) => op.send_ahead_qty)) {
      // overlap only shortens: from the plain backward start, move later while the order still ends in time
      let st0 = windows[0].start;
      for (let i = 0; i < 400; i++) {
        const nxt = cal.addWorkdays(st0, 1);
        try {
          const [, e2] = forwardPass(ds, ps, good, cal, nxt, durs);
          if (e2 > end) break;
        } catch (e) {
          if (!(e instanceof NoWorkingTime)) throw e;
          break;
        }
        st0 = nxt;
      }
      [windows] = forwardPass(ds, ps, good, cal, st0, durs);
    }
    prod = windows[0].start;
    st = before ? cal.addWorkdays(prod, -before) : prod;
  } else {
    st = cal.nextWorkday(at.start!);
    prod = before ? cal.addWorkdays(st, before) : st;
    [windows, end] = forwardPass(ds, ps, good, cal, prod, durs);
    if (windows[0].start > prod) st = before ? cal.addWorkdays(windows[0].start, -before) : windows[0].start; // its machine was shut until then
    due = after ? cal.addWorkdays(cal.nextWorkday(end), after) : end;
  }
  return done();
}

/** Purchasing processing time (working days), then the supplier's lead time, the lane's transit and goods receipt.
 *  requisition false: start is the day the purchase order is placed. */
export function scheduleBuy(ds: Data, srcId: string, at: { available?: Day; start?: Day; requisition?: boolean }): Schedule {
  const pu = ds.purchasingSourceById.get(srcId)!;
  const lane = supplierLane(ds, pu.supplier, pu.location, pu.product);
  const transit = transitWholeDays(lane ? planningMode(lane).transit_days : 0);
  const buyer = locationCalendar(ds, pu.location);
  const proc = at.requisition === false ? 0 : ds.processing_workdays;
  let st: Day, placed: Day;
  if (at.available !== undefined) {
    const latest = grBefore(ds, pu.location, pu.product, at.available) - transit - wholeDays(pu.lead_time_days);
    placed = buyer.prevWorkday(latest);
    st = proc > 0 ? buyer.addWorkdays(placed, -proc) : placed;
  } else {
    st = buyer.nextWorkday(at.start!);
    placed = proc > 0 ? buyer.addWorkdays(st, proc) : st;
  }
  const ship = placed + wholeDays(pu.lead_time_days);
  const due = ship + transit;
  return { start_date: st, due_date: due, available_date: grAfter(ds, pu.location, pu.product, due), ops: [], ship_date: ship };
}

/** Working days at the shipping place between the goods being there and their leaving over the lane. */
export function outboundWorkdays(ds: Data, ln: TransportLane): number {
  const origin = ds.locationById.get(ln.origin);
  return (origin?.loading_workdays ?? 0) + Math.max(origin?.pick_pack_workdays ?? 0, ln.transport_planning_workdays);
}

/** A shipment over a lane: start_date is the day the goods must be there to pick, ship_date the goods issue. */
export function scheduleTransfer(ds: Data, laneId: string, product: string, at: { available?: Day; start?: Day }): Schedule {
  const ln = ds.laneById.get(laneId)!;
  const transit = transitWholeDays(planningMode(ln).transit_days);
  const shipCal = locationCalendar(ds, ln.origin);
  const handling = outboundWorkdays(ds, ln);
  let st: Day, gi: Day;
  if (at.available !== undefined) {
    gi = shipCal.prevWorkday(grBefore(ds, ln.destination, product, at.available) - transit);
    st = handling > 0 ? shipCal.addWorkdays(gi, -handling) : gi;
  } else {
    st = shipCal.nextWorkday(at.start!);
    gi = handling > 0 ? shipCal.addWorkdays(st, handling) : st;
  }
  const due = gi + transit;
  return { start_date: st, due_date: due, available_date: grAfter(ds, ln.destination, product, due), ops: [], ship_date: gi };
}

export function schedule(ds: Data, opt: SupplyOption, qty: number, at: { available?: Day; start?: Day }): Schedule {
  if (opt.kind === "make") return scheduleMake(ds, ds.productionSourceById.get(opt.source_id)!, qty, at);
  if (opt.kind === "buy") return scheduleBuy(ds, opt.source_id, at);
  return scheduleTransfer(ds, opt.source_id, nodeProd(opt.node), at);
}

/** Calendar-day replenishment lead time of an option (for safety stock and checks). */
export function nominalLeadTimeDays(ds: Data, opt: SupplyOption, qty = 1): number | null {
  const loc = nodeLoc(opt.node);
  const prod = nodeProd(opt.node);
  const perWeek = (at: string) => Math.max(1, [...locationCalendar(ds, at).workdays].filter((d) => d >= 0 && d < 7).length);
  let gr = grDays(ds.locationProductByKey.get(opt.node));
  if (gr > 0 && ds.settings.working_day_fences) gr = (gr * 7) / perWeek(loc);
  if (opt.kind === "buy") {
    const pu = ds.purchasingSourceById.get(opt.source_id);
    if (!pu) return null;
    const lane = supplierLane(ds, pu.supplier, loc, prod);
    let proc = ds.processing_workdays;
    if (proc > 0) proc = (proc * 7) / perWeek(loc);
    return proc + pu.lead_time_days + (lane ? planningMode(lane).transit_days : 0) + gr;
  }
  if (opt.kind === "transfer") {
    const ln = ds.laneById.get(opt.source_id);
    if (!ln) return null;
    let handling = outboundWorkdays(ds, ln);
    if (handling > 0) handling = (handling * 7) / perWeek(ln.origin);
    return handling + planningMode(ln).transit_days + gr;
  }
  const ps = ds.productionSourceById.get(opt.source_id);
  if (!ps) return null;
  return (productionWorkdays(ds, ps, qty) * 7) / perWeek(loc) + gr;
}

export function leadTimeStdDays(ds: Data, opt: SupplyOption): number {
  if (opt.kind === "buy") {
    const pu = ds.purchasingSourceById.get(opt.source_id);
    if (!pu) return 0;
    const lane = supplierLane(ds, pu.supplier, nodeLoc(opt.node), nodeProd(opt.node));
    const laneSd = lane ? planningMode(lane).transit_std_days : 0;
    return Math.sqrt(pu.lead_time_std_days ** 2 + laneSd ** 2);
  }
  if (opt.kind === "transfer") {
    const ln = ds.laneById.get(opt.source_id);
    return ln ? planningMode(ln).transit_std_days : 0;
  }
  return 0;
}
