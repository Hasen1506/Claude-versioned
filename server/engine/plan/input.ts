// canonicalPlanInput: the one place that knows the other names this app's screens and imports use, and the defaults.
// Where two names mean the same, the name the app's own forms write (server/schema_defs.ts) wins when it holds
// something other than the form's neutral value (0, a multiple of 1, false); else the Python model's name.
// Missing values take the Python model's defaults, except:
//   default_lot_policy  POQ over one bucket (a week's need in one order), as the settings form says
//   efficiency  1: a machine given 8 hours has 8 hours until someone enters its losses
//   working_day_fences  true (goods-receipt time and time fences count working days, as this app does)
//   rescheduling_horizon_days  10 working days, so a firm order a little late is brought in, not ordered twice
//   review_period_days  7 for a service-level or fill-rate safety stock (the safety stock form's default)
//   lead_time_days 7, transit_days 2  (required by the Python model; the forms' defaults)
// A missing calendar means Monday to Friday, as in Python. The input is never changed.
import type { Dataset } from "../../types.ts";
import { leftOfForecast } from "../core.ts";
import { Data, type ScheduledReceipt, type LotSizing, type LotPolicy, type SafetyStockPolicy, type Shift } from "./model.ts";
import { grAfter, planningMode, scheduleMake, transitWholeDays } from "./leadtime.ts";
import { needs } from "./structure.ts";
import { finishedRules } from "../validate/unfinished.ts";
import { NoWorkingTime, toDay, type Day } from "./time.ts";
import { isRework, reworkBatches } from "../rework.ts";
import { batchBalances, readyStock } from "../stocklots.ts";
import { reversalTarget } from "../reversals.ts";
import { heldExpiringLots } from "./lots.ts";

/** What holding stock costs a year on top of the cost of capital, when the settings don't say. */
export const HOLDING_SPREAD = 0.08;

type Raw = Record<string, any>;

const list = (v: any): Raw[] => (Array.isArray(v) ? v : []);
const num = (v: any): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const or = (v: any, d: number): number => num(v) ?? d;
const str = (v: any): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const day = (v: any): Day | null => (str(v) ? toDay(v) : null);
/** The first name holding something other than the neutral value; else the neutral value if any name has it. */
function pick(neutral: number, ...vs: any[]): number | null {
  let seen: number | null = null;
  for (const v of vs) {
    const n = num(v);
    if (n === null) continue;
    if (n !== neutral) return n;
    seen = n;
  }
  return seen;
}
const positive = (v: number | null): number | null => (v !== null && v > 0 ? v : null);
/** A supplier share of 100 % is the form's default, not a split: the source is then chosen by priority. */
const quota = (r: Raw): number | null => num(r.quota) ?? (num(r.share) !== null && r.share > 0 && r.share < 1 ? r.share : null);

function lotSizing(v: Raw | null | undefined, defPolicy: LotPolicy, defPeriods: number): LotSizing {
  const ls = v ?? {};
  let policy: LotPolicy = ls.policy ?? defPolicy;
  const fixed = positive(num(ls.fixed_qty));
  if (policy === "FIXED" && fixed === null) policy = "L4L";
  return {
    policy, fixed_qty: fixed, periods: num(ls.periods) ?? (ls.policy ? (policy === "POQ" ? 1 : null) : defPeriods),
    min_qty: or(ls.min_qty, 0), max_qty: positive(num(ls.max_qty)), rounding_qty: positive(num(ls.rounding_qty)),
    ordering_cost: or(ls.ordering_cost, 0),
  };
}

function safetyStock(v: Raw | null | undefined, mrpType: string): SafetyStockPolicy {
  const p = v ?? {};
  const method = p.method ?? "none";
  const statistical = method === "service_level" || method === "fill_rate";
  return {
    method, qty: num(p.qty), days: num(p.days), service_level: num(p.service_level), demand_cv: num(p.demand_cv),
    review_period_days: or(p.review_period_days, statistical && mrpType !== "reorder_point" ? 7 : 0),
    review_from: day(p.review_from), distribution: p.distribution ?? "normal",
    lead_time_std_days: num(p.lead_time_std_days),
  };
}

const shift = (s: Raw): Shift => ({
  start: s.start, end: s.end, break_minutes: or(s.break_minutes, 0), break_start: str(s.break_start),
  weekdays: s.weekdays?.length ? s.weekdays : null,
});

function checkScrap(raws: unknown[], picked: number, label: string): number {
  for (const r of raws) {
    if (typeof r === "number" && !Number.isFinite(r)) {
      throw new RangeError(`${label} must be a finite number in [0, 1), got ${r}`);
    }
  }
  if (!Number.isFinite(picked) || picked < 0 || picked >= 1) {
    throw new RangeError(`${label} must be in [0, 1), got ${picked}`);
  }
  return picked;
}

function checkYield(raw: unknown, label: string): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw > 1) {
    throw new RangeError(`${label} must be in (0, 1], got ${String(raw)}`);
  }
  return raw;
}

const bomItem = (c: Raw) => ({
  product: c.product, qty: pick(1, c.qty_per, c.qty) ?? 1,
  scrap: checkScrap([c.scrap_rate, c.scrap], pick(0, c.scrap_rate, c.scrap) ?? 0, `component ${c.product} scrap`),
  operation: num(c.operation), fixed_qty: !!c.fixed_qty, valid_from: day(c.valid_from), valid_to: day(c.valid_to),
});

/** Firm orders in the order they begin, so that nobody's date hangs on the rows they stand in: by day and hour, then by the day they are done, then by number. */
const asTheyRun = (a: ScheduledReceipt, b: ScheduledReceipt): number => (a.start_date ?? a.due_date) - (b.start_date ?? b.due_date) || (a.start_hour ?? 0) - (b.start_hour ?? 0) || a.due_date - b.due_date || a.id.localeCompare(b.id, "en", { numeric: true });

export function canonicalPlanInput(ds: Dataset): Data {
  const d = ds as unknown as Raw;
  const s: Raw = d.settings ?? {};
  const currency = String(s.currency ?? "INR").toUpperCase();
  const defPolicy: LotPolicy = s.default_lot_policy ?? "POQ";
  const defPeriods = or(s.default_lot_periods, 1);
  const fx: Record<string, number> = {};
  for (const [k, v] of Object.entries(s.fx_rates ?? {})) if ((v as number) > 0) fx[k.toUpperCase()] = v as number;

  // blocked stock can't be used; stock in inspection counts unless the company says it doesn't
  const inspected = d.execution?.quality_in_planning ?? true;
  const balances = ds.batches?.length ? batchBalances(ds) : undefined;
  const undone = new Set(list(d.movements).map((m) => reversalTarget(m)).filter((id): id is string => id !== null));
  const usable = (lp: Raw): number => {
    const s = readyStock(ds, lp.location, lp.product, balances);   // batches past their last day are not planned with
    return s.blocked || s.inspection || s.expired ? s.ready + (inspected ? s.inspection : 0) : Math.max(0, or(lp.on_hand, 0));
  };

  const data = new Data({
    settings: {
      currency,
      planning_start: day(s.planning_start) ?? toDay(new Date().toISOString().slice(0, 10)),
      horizon_days: or(s.horizon_days, 182), bucket: s.bucket ?? "week", week_start: or(s.week_start, 0),
      fx_rates: fx, wacc: or(s.wacc, 0.12), holding_spread: or(s.holding_spread, HOLDING_SPREAD),
      carrying_rate: or(s.wacc, 0.12) + or(s.holding_spread, HOLDING_SPREAD),
      default_service_level: or(s.default_service_level, 0.95), default_calendar: str(s.default_calendar),
      capacity_constrained: !!s.capacity_constrained,
      default_lot_policy: defPolicy, default_lot_periods: defPeriods, capacity_overtime: !!s.capacity_overtime, run_reserve_days: Math.max(0, Math.round(or(s.run_reserve_days, 1))),
      working_day_fences: s.working_day_fences ?? true,
      rescheduling_horizon_days: or(s.rescheduling_horizon_days, 10),
      reschedule_out_tolerance_days: or(s.reschedule_out_tolerance_days, 3),
    },
    calendars: list(d.calendars).map((c) => ({
      id: c.id, workdays: c.workdays?.length ? c.workdays : [0, 1, 2, 3, 4], holidays: (c.holidays ?? []).map(toDay),
    })),
    locations: list(d.locations).map((l) => ({
      id: l.id, type: l.type, calendar: str(l.calendar), handling_cost_per_unit: or(l.handling_cost_per_unit, 0),
      pick_pack_workdays: or(l.pick_pack_workdays, 0), loading_workdays: or(l.loading_workdays, 0),
    })),
    products: list(d.products).map((p) => ({
      id: p.id, family: str(p.family), base_uom: p.base_uom ?? "EA", weight_kg: num(p.weight_kg), volume_m3: num(p.volume_m3),
      shelf_life_days: positive(num(p.shelf_life_days)), batches: p.batches ?? null, whole_units: p.whole_units ?? null,
      standard_cost: num(p.standard_cost), planning_material: str(p.planning_material),
      planning_factor: positive(num(p.planning_factor)) ?? 1, setup_group: str(p.setup_group),
    })),
    location_products: list(d.location_products).map((lp) => finishedRules(lp).policy).map((lp) => ({
      location: lp.location, product: lp.product, procurement: lp.procurement ?? "any", phantom: !!lp.phantom,
      float_before_workdays: or(lp.float_before_workdays, 0), float_after_workdays: or(lp.float_after_workdays, 0),
      strategy: lp.strategy ?? "MTS_CONSUME", mrp_type: lp.mrp_type ?? "deterministic",
      on_hand: usable(lp),
      order_stock: list(lp.order_stock).map((o) => ({ order: o.order, qty: or(o.qty, 0) })),
      unit_cost: pick(0, lp.unit_value, lp.unit_cost),
      lot_sizing: lotSizing(lp.lot_sizing, defPolicy, defPeriods),
      safety_stock: safetyStock(lp.safety_stock, lp.mrp_type),
      safety_time_days: or(lp.safety_time_days, 0), reorder_point: num(lp.reorder_point), max_stock: num(lp.max_stock),
      planning_time_fence_days: or(lp.planning_time_fence_days, 0), firming_type: num(lp.firming_type) ?? 3,
      demand_time_fence_days: or(lp.demand_time_fence_days, 0),
      rescheduling_horizon_days: num(lp.rescheduling_horizon_days),
      reschedule_out_tolerance_days: num(lp.reschedule_out_tolerance_days),
      gr_processing_days: or(lp.gr_processing_days, 0),
      consumption_backward_days: or(lp.consumption_backward_days, 7),
      consumption_forward_days: or(lp.consumption_forward_days, 7), holding_rate: num(lp.holding_rate),
      ddmrp_buffer: !!lp.ddmrp_buffer, mrp_group: str(lp.mrp_group), withdraw_from: str(lp.withdraw_from),
      direct_production: !!lp.direct_production, discontinued_on: day(lp.discontinued_on), follow_up: str(lp.follow_up),
    })),
    mrp_groups: list(d.mrp_groups).map((g) => {
      const fence = pick(0, g.time_fence_days, g.planning_time_fence_days);
      const over: Raw = {
        strategy: g.strategy, lot_sizing: g.lot_sizing ? lotSizing(g.lot_sizing, defPolicy, defPeriods) : null,
        safety_time_days: positive(num(g.safety_time_days)), planning_time_fence_days: positive(fence),
        consumption_backward_days: num(g.consumption_backward_days),
        consumption_forward_days: num(g.consumption_forward_days),
        rescheduling_horizon_days: num(g.rescheduling_horizon_days),
        reschedule_out_tolerance_days: num(g.reschedule_out_tolerance_days),
        firming_type: num(g.firming_type), demand_time_fence_days: num(g.demand_time_fence_days),
      };
      for (const k of Object.keys(over)) if (over[k] === null || over[k] === undefined) delete over[k];
      return { id: g.id, ...over };
    }),
    resources: list(d.resources).map((r) => ({
      id: r.id, location: r.location, kind: r.kind === "labour" ? "labor" : (r.kind ?? "machine"), units: or(r.units, 1),
      shifts_per_day: or(r.shifts_per_day, 1), hours_per_shift: or(r.hours_per_shift, 8),
      shifts: list(r.shifts).map(shift),
      capacity_changes: list(r.capacity_changes).map((c) => ({
        valid_from: toDay(c.valid_from), valid_to: day(c.valid_to), units: num(c.units),
        shifts: c.shifts ? list(c.shifts).map(shift) : null, shifts_per_day: num(c.shifts_per_day),
        efficiency: num(c.efficiency),
      })),
      efficiency: or(r.efficiency, 1), calendar: str(r.calendar), cost_per_hour: or(r.cost_per_hour, 0),
      overtime_hours_per_day: or(r.overtime_hours_per_day, 0),
      overtime_cost_per_hour: or(r.overtime_cost_per_hour, 0), finite: r.finite ?? true,
    })),
    production_sources: list(d.production_sources).map((p) => {
      const yieldRate = checkYield(p.yield_rate, `production_source ${p.id} yield_rate`);
      return {
        id: p.id, location: p.location, product: p.product, output_qty: positive(num(p.output_qty)) ?? 1,
        components: list(p.components).map(bomItem),
        bom_alternatives: list(p.bom_alternatives).map((a) => ({
          from_qty: or(a.from_qty, 0), to_qty: num(a.to_qty), components: list(a.components).map(bomItem),
        })),
        operations: list(p.operations).map((o, i) => ({
          seq: or(o.seq, (i + 1) * 10), resource: str(o.resource), setup_hours: or(o.setup_hours, 0),
          run_hours_per_unit: or(o.run_hours_per_unit, 0), batch_qty: positive(num(o.batch_qty)),
          batch_hours: or(o.batch_hours, 0), labor_resource: str(o.labor_resource),
          labor_hours_per_unit: or(o.labor_hours_per_unit, 0), queue_workdays: or(o.queue_workdays, 0),
          parallel_units: positive(num(o.parallel_units)),
          scrap: checkScrap([o.scrap], or(o.scrap, 0), `operation ${p.id}:${or(o.seq, (i + 1) * 10)} scrap`),
          send_ahead_qty: positive(num(o.send_ahead_qty)), alternatives: o.alternatives ?? [], tools: o.tools ?? [],
          subcontract: o.subcontract
            ? { supplier: o.subcontract.supplier, workdays: or(o.subcontract.workdays, 0), cost_per_unit: or(o.subcontract.cost_per_unit, 0) }
            : null,
        })).sort((a, b) => a.seq - b.seq),
        co_products: list(p.co_products).map((c) => ({ product: c.product, qty: c.qty, cost_share: or(c.cost_share, 0) })),
        assembly_scrap: checkScrap(
          [p.scrap_rate, p.assembly_scrap],
          pick(0, p.scrap_rate, yieldRate !== null ? 1 - yieldRate : null, p.assembly_scrap) ?? 0,
          `production_source ${p.id} scrap`,
        ),
        fixed_lead_time_workdays: num(p.fixed_lead_time_workdays) ?? num(p.lead_time_days),
        min_lot: or(p.min_lot, 0), max_lot: positive(num(p.max_lot)), full_batches: p.full_batches ?? true,
        conversion_cost_per_unit: pick(0, p.unit_cost, p.conversion_cost_per_unit) ?? 0,
        priority: or(p.priority, 1), quota: quota(p), valid_from: day(p.valid_from), valid_to: day(p.valid_to),
      };
    }),
    purchasing_sources: list(d.purchasing_sources).map((p) => ({
      id: p.id, supplier: p.supplier, product: p.product, location: p.location, price: or(p.price, 0),
      currency: str(p.currency)?.toUpperCase() ?? null, duty_rate: or(p.duty_rate, 0),
      ordering_cost: or(p.ordering_cost, 0), moq: pick(0, p.min_order_qty, p.moq) ?? 0,
      rounding_qty: positive(pick(1, p.order_multiple, p.rounding_qty)), lead_time_days: or(p.lead_time_days, 7),
      lead_time_std_days: or(p.lead_time_std_days, 0), capacity_per_week: positive(num(p.capacity_per_week)),
      priority: or(p.priority, 1), quota: quota(p), valid_from: day(p.valid_from), valid_to: day(p.valid_to),
      price_scales: list(p.price_scales).map((x) => ({ from_qty: x.from_qty, price: x.price }))
        .sort((a, b) => a.from_qty - b.from_qty),
      fixed: !!(p.fixed_vendor || p.fixed), blocked: !!p.blocked,
    })),
    lanes: list(d.lanes).map((l) => ({
      id: l.id, origin: l.origin, destination: l.destination, products: l.products?.length ? l.products : null,
      priority: or(l.priority, 1), quota: quota(l), transport_planning_workdays: or(l.transport_planning_workdays, 0),
      modes: (list(l.modes).length ? list(l.modes) : [{} as Raw]).map((m) => ({
        mode: m.mode ?? "truck_ftl", transit_days: or(m.transit_days, 2), transit_std_days: or(m.transit_std_days, 0),
        cost_per_unit: or(m.cost_per_unit, 0), cost_per_kg: or(m.cost_per_kg, 0), cost_per_m3: or(m.cost_per_m3, 0),
        cost_per_shipment: pick(0, m.fixed_cost, m.cost_per_shipment) ?? 0,
        vehicle_capacity_kg: positive(num(m.vehicle_capacity_kg)),
        vehicle_capacity_m3: positive(num(m.vehicle_capacity_m3)),
        capacity_units_per_week: positive(num(m.capacity_units_per_week)), co2_kg_per_unit: Math.max(0, num(m.co2_kg_per_unit) ?? 0), default: !!m.default,
      })),
    })),
    vendors: list(d.vendors).map((v) => ({
      supplier: v.supplier, currency: str(v.currency)?.toUpperCase() ?? null, blocked: !!v.blocked,
      confirmation_required: !!v.confirmation_required, confirmation_days: or(v.confirmation_days, 3),
    })),
    purchase_orders: list(d.purchase_orders).map((p) => ({ id: p.id, supplier: p.supplier, sent_on: day(p.sent_on) })),
    contracts: list(d.contracts).map((k) => ({
      id: k.id, supplier: k.supplier, location: str(k.location), valid_from: toDay(k.valid_from),
      valid_to: toDay(k.valid_to), currency: str(k.currency)?.toUpperCase() ?? null,
      lines: list(k.lines).map((l) => ({ product: l.product, price: l.price })),
    })),
    demand: list(d.demand).filter((r) => str(r.date)).map((r) => ({
      id: str(r.id), location: r.location, product: r.product, date: toDay(r.date), qty: r.original_date ? leftOfForecast(d as Dataset, { ...r, qty: or(r.qty, 0) } as never) : or(r.qty, 0),
      kind: r.kind === "sales_order" ? "sales_order" : "forecast", priority: or(r.priority, 5),
      ordered_qty: num(r.ordered_qty), complete_delivery: !!r.complete_delivery, period_days: positive(num(r.period_days)), original_date: day(r.original_date), made_on: day(r.made_on),
      original_period_days: num(r.original_period_days), original_qty: num(r.original_qty),
    })),
    receipts: list(d.receipts).filter((r) => str(r.due_date)).map((r) => ({
      id: r.id, kind: r.kind ?? "purchase", location: r.location, product: r.product, qty: Math.max(0, or(r.qty, 0)),
      ordered_qty: num(r.ordered_qty), delivery_target_qty: num(r.delivery_target_qty), due_date: toDay(r.due_date),
      start_date: day(r.start_date), start_hour: num(r.start_hour), source: str(r.source),
      step_hours: Object.fromEntries(Object.entries(r.step_hours ?? {}).flatMap(([seq, at]): [string, [number, number, number]][] => { const [from, to, unit] = list(at).map(num); return typeof from === "number" && typeof to === "number" ? [[seq, [from, to, unit ?? 0]]] : []; })),
      reservations: list(r.reservations).map((v) => ({ location: v.location, product: v.product, date: toDay(v.date), qty: or(v.qty, 0) })),
      step_resources: r.step_resources ?? {}, scheduled: !!r.scheduled, po: str(r.po), sales_order: str(r.sales_order), planned_for: day(r.planned_for),
      confirmed_date: day(r.confirmed_date), confirmed_qty: num(r.confirmed_qty),
      confirmations: list(r.confirmations).map((c) => ({ date: toDay(c.date), qty: or(c.qty, 0) })), batches: isRework(r) || r.batch ? (reworkBatches(ds, r as never) ?? []).map((b): [string, number] => [b.batch, b.qty]) : [],
    })).sort(asTheyRun),
    closed_orders: list(d.closed_orders).map((c) => ({
      kind: c.kind, id: c.id, location: c.location, product: c.product, delivered_qty: or(c.delivered_qty, 0),
      due_date: toDay(c.due_date), last_delivery: day(c.last_delivery) ?? toDay(c.due_date),
    })),
    past_forecasts: list(d.rolled_weeks).flatMap((w: Raw) => list(w.forecast)).filter((f: Raw) => str(f.date)).map((f: Raw) => ({ location: f.location, product: f.product, date: toDay(f.date), days: Math.max(1, or(f.period_days, 1)), qty: or(f.qty, 0) })),
    stock_targets: list(d.stock_targets).map((t) => ({ location: t.location, product: t.product, date: toDay(t.date), qty: or(t.qty, 0) })),
    batches: list(d.batches).map((b) => ({ product: b.product, id: b.id, expires_on: day(b.expires_on) })),
    allocations: list(d.allocations).filter((a) => str(a.start) && str(a.end)).map((a) => ({ id: a.id, product: str(a.product), family: str(a.family), customers: list(a.customers).map(String), start: toDay(a.start), end: toDay(a.end),
      qty: Math.max(0, or(a.qty, 0)), fallback: a.fallback === "reject" ? "reject" as const : "next_period" as const, carry_forward: !!a.carry_forward })),
    confirmations: list(d.confirmations).filter((c) => str(c.ship_date) && str(c.date)).map((c) => ({ order: c.order, ship_from: c.ship_from, ship_date: toDay(c.ship_date), date: toDay(c.date), qty: Math.max(0, or(c.qty, 0)) })),
    movements: list(d.movements).filter((m) => str(m.date)).map((m) => ({
      date: toDay(m.date), type: m.type, location: m.location, product: m.product, qty: m.reversal_of ? -or(m.qty, 0) : or(m.qty, 0),
      batch: str(m.batch), stock_type: m.stock_type ?? "unrestricted", sales_order: str(m.sales_order), reference: undone.has(m.id) ? null : str(m.reference),   // a movement taken back moved nothing on that order
    })),
    inventory: {
      default_demand_cv: 0.3, adu_window_days: 28, order_cycle_days: 7, lt_short_days: 14, lt_long_days: 42,
      ltf_short: 0.7, ltf_medium: 0.5, ltf_long: 0.3, cv_low: 0.3, cv_high: 0.6, vf_low: 0.25, vf_medium: 0.5,
      vf_high: 0.75, spike_factor: 0.5,
      ...Object.fromEntries(Object.entries(d.inventory ?? {}).filter(([, v]) => typeof v === "number")),
    },
    processing_workdays: or(d.purchasing?.processing_workdays, 0),
    day_start_hour: or(d.scheduling?.day_start_hour, 6), frozen_days: or(d.scheduling?.frozen_days, 0),
    minor_setup_factor: or(d.scheduling?.minor_setup_factor, 0.2),
    overtime: !!(d.scheduling?.overtime || s.capacity_overtime),
    changeovers: list(d.changeovers).map((c) => ({ resource: str(c.resource) ?? "", from_group: c.from_group, to_group: c.to_group, hours: or(c.hours, 0) })),
    quality_in_planning: inspected,
    inspection: list((ds as unknown as Raw).quality_lots).filter((l) => l.status !== "closed" && l.remaining_qty > 0).map((l) => ({ location: l.location, product: l.product, qty: l.remaining_qty })),
  });
  if (data.batches.length) {
    const start = data.settings.planning_start;
    const heldLots = heldExpiringLots(data, inspected);
    for (const lp of data.location_products) {
      if (!lp.order_stock.length) continue;
      const node = `${lp.location}\u0001${lp.product}`;
      const rem = new Map<string, [Day, number, string][]>();
      for (const os of lp.order_stock) {
        if (os.qty <= 1e-9) continue;
        const heldKey = `${node}\u0001${os.order}`;
        let lots = rem.get(heldKey);
        if (!lots) {
          lots = (heldLots.get(heldKey) ?? []).map(([exp, q, b]): [Day, number, string] => [exp, q, b]);
          rem.set(heldKey, lots);
        }
        let undated = os.qty;
        let expired = 0;
        for (let i = lots.length - 1; i >= 0 && undated > 1e-9; i--) {
          const [last, qty] = lots[i];
          const take = Math.min(qty, undated);
          if (take > 1e-9) {
            if (last < start) expired += take;
            lots[i][1] -= take;
            undated -= take;
          }
        }
        if (expired > 1e-9) os.qty = Math.max(0, os.qty - expired);
      }
    }
  }
  drawsToCome(data, d);
  return data;
}

/** An open run or transfer that doesn't say what it still draws from stock (an imported one, say) will draw it when it
 *  is received: its parts by the parts list, its goods where they leave from. The plan counts on that too. */
function drawsToCome(data: Data, d: Raw): void {
  const silent = new Set(list(d.receipts).filter((r) => r.kind !== "purchase" && !r.reservations && !/^RWK-/.test(r.id ?? "")).map((r) => r.id));
  if (!silent.size) return;
  const rawMoves = list(d.movements);
  const moveIds = new Set(rawMoves.map((m) => m.id).filter(Boolean));
  const undone = new Set(rawMoves.map((m) => reversalTarget(m)).filter((id): id is string => id !== null));
  for (const rc of data.receipts) {
    if (!silent.has(rc.id) || rc.qty <= 0) continue;
    if (rc.kind === "transfer") {
      const lane = data.laneById.get(rc.source ?? ""), from = lane?.origin ?? (data.locationById.has(rc.source ?? "") ? rc.source! : null);
      if (!from || from === rc.location) continue;
      const moved = (type: string, at: string) => rawMoves.reduce((t, m) => {
        if (m.reference !== rc.id || m.type !== type || m.location !== at || m.product !== rc.product) return t;
        if (undone.has(m.id)) return t;
        const rev = reversalTarget(m);
        if (rev !== null && moveIds.has(rev)) return t;
        return t + (rev !== null ? -or(m.qty, 0) : or(m.qty, 0));
      }, 0);
      const left = rc.qty + moved("receipt", rc.location) - moved("transfer_out", from);
      if (left > 1e-6) rc.reservations = [{ location: from, product: rc.product, qty: left, date: rc.start_date ?? rc.due_date - (lane ? transitWholeDays(planningMode(lane).transit_days) : 0) }];
      continue;
    }
    const ps = data.productionSourceById.get(rc.source ?? "") ?? data.production_sources.find((p) => p.location === rc.location && p.product === rc.product);
    if (!ps) continue;
    const begun = (rc.ordered_qty ?? rc.qty) - rc.qty > 1e-6;
    let days: Map<string, Day> | null = null, start = rc.start_date ?? rc.due_date;
    try {
      const run = scheduleMake(data, ps, rc.qty, rc.start_date !== null ? { start: rc.start_date } : { available: grAfter(data, rc.location, rc.product, rc.due_date) });
      days = run.component_dates ?? null; start = run.start_date;
    } catch (e) { if (!(e instanceof NoWorkingTime)) throw e; }   // no working days: its parts are due with the order
    rc.reservations = needs(data, ps, start, [], rc.ordered_qty ?? rc.qty).filter((n) => data.productById.has(n.product))
      .map((n) => ({ location: n.location || rc.location, product: n.product, qty: n.per_unit * rc.qty + (begun ? 0 : n.per_order), date: days?.get(n.product) ?? start }))
      .filter((v) => v.qty > 1e-6);
  }
}
