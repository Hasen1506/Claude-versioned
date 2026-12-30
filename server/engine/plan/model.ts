// The planner's canonical dataset (field names and defaults of the Python model, scp/model) with its lookups.
// Built only by canonicalPlanInput (input.ts). Dates are Day numbers (time.ts), optional values are null.
// A node is a (location, product) pair, keyed nodeKey(location, product).
import type { Day } from "./time.ts";

export type LocationType = "plant" | "dc" | "warehouse" | "store" | "supplier" | "customer";
export type Strategy = "MTS" | "MTS_CONSUME" | "MTO" | "ATO" | "ASSEMBLY";
export type MrpType = "deterministic" | "reorder_point" | "none" | "ddmrp";
export type LotPolicy = "L4L" | "FIXED" | "EOQ" | "POQ" | "MIN_MAX" | "PPB" | "LUC" | "GROFF";
export type SafetyMethod = "none" | "fixed" | "days_of_supply" | "service_level" | "fill_rate";

export interface Settings {
  currency: string;
  planning_start: Day;
  horizon_days: number;
  bucket: "day" | "week" | "month";
  week_start: number;
  fx_rates: Record<string, number>;
  wacc: number;
  holding_spread: number;
  carrying_rate: number;
  default_service_level: number;
  default_calendar: string | null;
  capacity_constrained: boolean;
  default_lot_policy: LotPolicy;
  default_lot_periods: number;
  capacity_overtime: boolean;
  run_reserve_days: number; // working days between the start of a run that begins sooner and its last moment
  working_day_fences: boolean;
  rescheduling_horizon_days: number;
  reschedule_out_tolerance_days: number;
}
export interface Calendar { id: string; workdays: number[]; holidays: Day[] }
export interface Location {
  id: string; type: LocationType; calendar: string | null; handling_cost_per_unit: number;
  pick_pack_workdays: number; loading_workdays: number;
}
export interface Product {
  id: string; family: string | null; base_uom: string; weight_kg: number | null; volume_m3: number | null; shelf_life_days: number | null;
  batches: boolean | null; whole_units: boolean | null; standard_cost: number | null;
  planning_material: string | null; planning_factor: number; setup_group?: string | null;
}
export interface LotSizing {
  policy: LotPolicy; fixed_qty: number | null; periods: number | null; min_qty: number; max_qty: number | null;
  rounding_qty: number | null; ordering_cost: number;
}
export interface SafetyStockPolicy {
  method: SafetyMethod; qty: number | null; days: number | null; service_level: number | null;
  demand_cv: number | null; review_period_days: number; review_from: Day | null;
  distribution: "normal" | "gamma" | "poisson";
  lead_time_std_days: number | null; // this app's per-node override of the sources' lead-time spread
}
export interface LocationProduct {
  location: string; product: string; procurement: "any" | "make" | "external"; phantom: boolean;
  float_before_workdays: number; float_after_workdays: number; strategy: Strategy; mrp_type: MrpType; on_hand: number;
  order_stock: { order: string; qty: number }[]; unit_cost: number | null; lot_sizing: LotSizing;
  safety_stock: SafetyStockPolicy; safety_time_days: number; reorder_point: number | null; max_stock: number | null;
  planning_time_fence_days: number; firming_type: number; demand_time_fence_days: number;
  rescheduling_horizon_days: number | null; reschedule_out_tolerance_days: number | null; gr_processing_days: number;
  consumption_backward_days: number; consumption_forward_days: number; holding_rate: number | null;
  ddmrp_buffer: boolean; mrp_group: string | null; withdraw_from: string | null; direct_production: boolean;
  discontinued_on: Day | null; follow_up: string | null;
}
export type MrpGroup = { id: string } & Partial<Pick<LocationProduct, "strategy" | "lot_sizing" | "safety_time_days" |
  "planning_time_fence_days" | "consumption_backward_days" | "consumption_forward_days" |
  "rescheduling_horizon_days" | "reschedule_out_tolerance_days" | "firming_type" | "demand_time_fence_days">>;
export interface Shift {
  start: string; end: string; break_minutes: number; break_start: string | null; weekdays: number[] | null;
}
export interface CapacityChange {
  valid_from: Day; valid_to: Day | null; units: number | null; shifts: Shift[] | null; shifts_per_day: number | null;
  efficiency: number | null;
}
export interface Resource {
  id: string; location: string; kind: string; units: number; shifts_per_day: number; hours_per_shift: number;
  shifts: Shift[]; capacity_changes: CapacityChange[]; efficiency: number; calendar: string | null;
  cost_per_hour: number; overtime_hours_per_day: number; overtime_cost_per_hour: number; finite: boolean;
}
export interface BomItem {
  product: string; qty: number; scrap: number; operation: number | null; fixed_qty: boolean;
  valid_from: Day | null; valid_to: Day | null;
}
export interface Operation {
  seq: number; resource: string | null; setup_hours: number; run_hours_per_unit: number; batch_qty: number | null;
  batch_hours: number; labor_resource: string | null; labor_hours_per_unit: number; queue_workdays: number;
  parallel_units: number | null; scrap: number; send_ahead_qty: number | null; alternatives: string[];
  tools: string[]; subcontract: { supplier: string; workdays: number; cost_per_unit: number } | null;
}
export interface ProductionSource {
  id: string; location: string; product: string; output_qty: number; components: BomItem[];
  bom_alternatives: { from_qty: number; to_qty: number | null; components: BomItem[] }[];
  operations: Operation[]; co_products: { product: string; qty: number; cost_share: number }[];
  assembly_scrap: number; fixed_lead_time_workdays: number | null; min_lot: number; max_lot: number | null;
  full_batches: boolean; conversion_cost_per_unit: number; priority: number; quota: number | null;
  valid_from: Day | null; valid_to: Day | null;
}
export interface PurchasingSource {
  id: string; supplier: string; product: string; location: string; price: number; currency: string | null;
  duty_rate: number; ordering_cost: number; moq: number; rounding_qty: number | null; lead_time_days: number;
  lead_time_std_days: number; capacity_per_week: number | null; priority: number; quota: number | null;
  valid_from: Day | null; valid_to: Day | null; price_scales: { from_qty: number; price: number }[];
  fixed: boolean; blocked: boolean;
}
export interface LaneMode {
  mode: string; transit_days: number; transit_std_days: number; cost_per_unit: number; cost_per_kg: number;
  cost_per_m3: number; cost_per_shipment: number; vehicle_capacity_kg: number | null;
  vehicle_capacity_m3: number | null; capacity_units_per_week: number | null; co2_kg_per_unit?: number; default: boolean;
}
export interface TransportLane {
  id: string; origin: string; destination: string; products: string[] | null; modes: LaneMode[];
  priority: number; quota: number | null; transport_planning_workdays: number;
}
export interface Vendor { supplier: string; currency: string | null; blocked: boolean; confirmation_required: boolean; confirmation_days: number }
export interface PurchaseOrder { id: string; supplier: string; sent_on: Day | null }
export interface PurchaseContract {
  id: string; supplier: string; location: string | null; valid_from: Day; valid_to: Day; currency: string | null;
  lines: { product: string; price: number }[];
}
export interface DemandRecord {
  id: string | null; location: string; product: string; date: Day; qty: number; kind: "forecast" | "sales_order";
  priority: number; ordered_qty: number | null; complete_delivery: boolean; period_days: number | null; original_date: Day | null; made_on: Day | null;
  original_period_days: number | null; original_qty: number | null;
}
export interface Allocation {
  id: string; product: string | null; family: string | null; customers: string[]; start: Day; end: Day; qty: number;
  fallback: "next_period" | "reject"; carry_forward: boolean;
}
export interface Reservation { location: string; product: string; date: Day; qty: number }
export interface ScheduledReceipt {
  id: string; kind: "purchase" | "production" | "transfer"; location: string; product: string; qty: number;
  ordered_qty: number | null; delivery_target_qty: number | null; due_date: Day; start_date: Day | null;
  start_hour: number | null; // the hour its first step begins, counted from midnight of its start date
  step_hours: Record<string, [number, number, number]>; // the same for each of its steps, when it ends and on which unit of its machine, where the Schedule gave them
  source: string | null; reservations: Reservation[]; step_resources: Record<string, string>; scheduled: boolean;
  po: string | null; sales_order: string | null; confirmed_date: Day | null; confirmed_qty: number | null;
  confirmations: { date: Day; qty: number }[];
  planned_for: Day | null; // made firm from the plan: the day its goods were needed there
  /** Goods that are there already and come back the same batches, after rework: each with how much. */
  batches: [string, number][];
}
export interface ClosedOrder { kind: string; id: string; location: string; product: string; delivered_qty: number; due_date: Day; last_delivery: Day }
export interface StockTarget { location: string; product: string; date: Day; qty: number }
export interface InventorySettings {
  default_demand_cv: number; adu_window_days: number; order_cycle_days: number; lt_short_days: number;
  lt_long_days: number; ltf_short: number; ltf_medium: number; ltf_long: number; cv_low: number; cv_high: number;
  vf_low: number; vf_medium: number; vf_high: number; spike_factor: number;
}
export interface Batch { product: string; id: string; expires_on: Day | null }
export interface Movement {
  date: Day; type: string; location: string; product: string; qty: number; batch: string | null;
  stock_type: string; sales_order: string | null; reference: string | null;
}

/** What a customer was promised: how much of an order, from where and when. */
export interface Promised { order: string; ship_from: string; ship_date: Day; date: Day; qty: number }

export interface CanonicalData {
  settings: Settings;
  calendars: Calendar[];
  locations: Location[];
  products: Product[];
  location_products: LocationProduct[];
  mrp_groups: MrpGroup[];
  resources: Resource[];
  production_sources: ProductionSource[];
  purchasing_sources: PurchasingSource[];
  lanes: TransportLane[];
  vendors: Vendor[];
  purchase_orders: PurchaseOrder[];
  contracts: PurchaseContract[];
  demand: DemandRecord[];
  receipts: ScheduledReceipt[];
  closed_orders: ClosedOrder[];
  /** Forecast periods of weeks that are closed, as first planned: orders wanted then were part of them. */
  past_forecasts: { location: string; product: string; date: Day; days: number; qty: number }[];
  stock_targets: StockTarget[];
  batches: Batch[];
  movements: Movement[];
  confirmations: Promised[];
  allocations: Allocation[]; // sales limits
  inventory: InventorySettings;
  processing_workdays: number; // purchasing.processing_workdays
  day_start_hour: number; // scheduling.day_start_hour
  frozen_days: number; // scheduling: released runs that start by then keep their place
  minor_setup_factor: number; // share of a changeover between two products of one setup group
  overtime: boolean; // a run that would be late may use overtime
  changeovers?: { resource: string; from_group: string; to_group: string; hours: number }[];
  quality_in_planning: boolean; // execution.quality_in_planning
  inspection?: { location: string; product: string; qty: number }[]; // open inspection lots, inside on_hand
}

export type Node = string;
export const nodeKey = (location: string, product: string): Node => `${location}\u0001${product}`;
export const nodeLoc = (n: Node): string => n.slice(0, n.indexOf("\u0001"));
export const nodeProd = (n: Node): string => n.slice(n.indexOf("\u0001") + 1);

// Units counted in whole pieces (SAP: a unit of measure with no decimal places).
export const COUNT_UNITS = new Set(("EA EACH PC PCS PCE PIECE PIECES ST NO NOS NR UN UNIT UNITS ITEM BOX BX CS CASE CAR CTN " +
  "CARTON PK PAC PACK PKT PACKET BAG BG SACK BOT BTL BOTTLE CAN TIN DR DRUM PAIL BKT BUCKET JAR TUB TUBE ROL ROLL " +
  "SET KIT PAL PALLET PR PAIR DZ DOZ DOZEN SHEET REEL COIL BALE CRATE").split(" "));

export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function index<T>(items: T[], key: (t: T) => string): Map<string, T> {
  const m = new Map<string, T>();
  for (const x of items) if (!m.has(key(x))) m.set(key(x), x); // the first occurrence wins
  return m;
}
export function group<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of items) {
    const k = key(x);
    const g = m.get(k);
    if (g) g.push(x);
    else m.set(k, [x]);
  }
  return m;
}

export interface Data extends CanonicalData {}
export class Data {
  readonly locationById: Map<string, Location>;
  readonly productById: Map<string, Product>;
  readonly calendarById: Map<string, Calendar>;
  readonly resourceById: Map<string, Resource>;
  readonly productionSourceById: Map<string, ProductionSource>;
  readonly purchasingSourceById: Map<string, PurchasingSource>;
  readonly laneById: Map<string, TransportLane>;
  readonly purchaseOrderById: Map<string, PurchaseOrder>;
  readonly locationProductByKey: Map<Node, LocationProduct>;
  readonly lanesInto: Map<string, TransportLane[]>;
  readonly makesAt: Map<Node, ProductionSource[]>;
  readonly buysAt: Map<Node, PurchasingSource[]>;
  /** Variant → its planning material and the units of it one unit of the variant uses up. */
  readonly planningBase = new Map<string, [string, number]>();
  /** Planning material → its variants, each with its factor. */
  readonly variantsOf = new Map<string, [string, number][]>();
  /** What was promised on each sales order, the first to go out first. */
  readonly promises: Map<string, Promised[]>;
  private vendorBySupplier: Map<string, Vendor>;
  private lpMemo = new Map<string, LocationProduct>();

  constructor(d: CanonicalData) {
    Object.assign(this, d);
    this.locationById = index(d.locations, (x) => x.id);
    this.productById = index(d.products, (x) => x.id);
    this.calendarById = index(d.calendars, (x) => x.id);
    this.resourceById = index(d.resources, (x) => x.id);
    this.productionSourceById = index(d.production_sources, (x) => x.id);
    this.purchasingSourceById = index(d.purchasing_sources, (x) => x.id);
    this.laneById = index(d.lanes, (x) => x.id);
    this.purchaseOrderById = index(d.purchase_orders, (x) => x.id);
    this.vendorBySupplier = index(d.vendors, (x) => x.supplier);
    this.locationProductByKey = index(d.location_products, (x) => nodeKey(x.location, x.product));
    this.promises = group([...d.confirmations].sort((a, b) => a.ship_date - b.ship_date), (x) => x.order);
    this.lanesInto = group(d.lanes, (x) => x.destination);
    this.makesAt = group(d.production_sources, (x) => nodeKey(x.location, x.product));
    this.buysAt = group(d.purchasing_sources, (x) => nodeKey(x.location, x.product));
    for (const p of d.products) {
      const base = this.productById.get(p.planning_material ?? "");
      if (base && base.id !== p.id && base.planning_material === null) this.planningBase.set(p.id, [base.id, p.planning_factor]);
    }
    for (const [v, [base, f]] of [...this.planningBase].sort((a, b) => cmp(a[0], b[0]))) {
      const g = this.variantsOf.get(base);
      if (g) g.push([v, f]);
      else this.variantsOf.set(base, [[v, f]]);
    }
  }

  vendor(supplier: string): Vendor {
    return this.vendorBySupplier.get(supplier) ??
      { supplier, currency: null, blocked: false, confirmation_required: false, confirmation_days: 3 };
  }
  /** The currency a source's price is in; null = the company's. */
  priceCurrency(pu: PurchasingSource): string | null {
    const cur = pu.currency || this.vendor(pu.supplier).currency;
    return !cur || cur === this.settings.currency ? null : cur;
  }
  sourceBlocked(pu: PurchasingSource): boolean {
    return pu.blocked || this.vendor(pu.supplier).blocked;
  }
  whole(product: string): boolean {
    const p = this.productById.get(product);
    return p ? (p.whole_units ?? COUNT_UNITS.has(p.base_uom.trim().toUpperCase())) : false;
  }
  batchManaged(product: string): boolean {
    const p = this.productById.get(product);
    return p ? (p.batches ?? !!p.shelf_life_days) : false;
  }
  locationType(loc: string): LocationType | null {
    return this.locationById.get(loc)?.type ?? null;
  }
  lotSizing(lp: LocationProduct): LotSizing {
    return lp.lot_sizing;
  }
  /** The node's planning policy as planning uses it: its record (or the defaults), with its MRP group applied. */
  planningLp(node: Node): LocationProduct {
    let lp = this.lpMemo.get(node);
    if (lp) return lp;
    lp = this.locationProductByKey.get(node) ?? this.defaultLp(nodeLoc(node), nodeProd(node));
    const grp = lp.mrp_group ? this.mrp_groups.find((g) => g.id === lp!.mrp_group) : undefined;
    if (grp) {
      const { id: _id, ...over } = grp;
      lp = { ...lp, ...over };
    }
    this.lpMemo.set(node, lp);
    return lp;
  }
  /** The policy whose strategy plans demand at a node: a customer channel without a record of its own follows the
   *  nearest place upstream that has one. */
  demandLp(node: Node): LocationProduct {
    const lp = this.planningLp(node);
    const at = this.demandLpAt(node);
    const loc = nodeLoc(node);
    if (at === null || at === loc) return lp;
    const up = this.planningLp(nodeKey(at, nodeProd(node)));
    return { ...lp, strategy: up.strategy, consumption_backward_days: up.consumption_backward_days,
      consumption_forward_days: up.consumption_forward_days, demand_time_fence_days: up.demand_time_fence_days };
  }
  demandLpAt(node: Node): string | null {
    const loc = nodeLoc(node);
    const prod = nodeProd(node);
    if (this.locationProductByKey.has(node) || this.locationType(loc) !== "customer") return loc;
    const seen = new Set([loc]);
    let level = [loc];
    while (level.length) {
      const next: string[] = [];
      for (const dest of level) {
        for (const ln of this.lanesInto.get(dest) ?? []) {
          if (seen.has(ln.origin) || (ln.products?.length && !ln.products.includes(prod))) continue;
          if (this.locationProductByKey.has(nodeKey(ln.origin, prod))) return ln.origin;
          seen.add(ln.origin);
          next.push(ln.origin);
        }
      }
      level = next;
    }
    return null;
  }

  private defaultLp(location: string, product: string): LocationProduct {
    const s = this.settings;
    return {
      location, product, procurement: "any", phantom: false, float_before_workdays: 0, float_after_workdays: 0,
      strategy: "MTS_CONSUME", mrp_type: "deterministic", on_hand: 0, order_stock: [], unit_cost: null,
      lot_sizing: { policy: s.default_lot_policy, fixed_qty: null, periods: s.default_lot_periods, min_qty: 0,
        max_qty: null, rounding_qty: null, ordering_cost: 0 },
      safety_stock: { method: "none", qty: null, days: null, service_level: null, demand_cv: null,
        review_period_days: 0, review_from: null, distribution: "normal", lead_time_std_days: null },
      safety_time_days: 0, reorder_point: null, max_stock: null, planning_time_fence_days: 0, firming_type: 3,
      demand_time_fence_days: 0, rescheduling_horizon_days: null, reschedule_out_tolerance_days: null,
      gr_processing_days: 0, consumption_backward_days: 7, consumption_forward_days: 7, holding_rate: null,
      ddmrp_buffer: false, mrp_group: null, withdraw_from: null, direct_production: false, discontinued_on: null,
      follow_up: null,
    };
  }
}
