// The edge of the engine: does the data that arrived have the shape DATASET_SCHEMA_DEFS describes (types, lists of
// choices, limits, required fields, real dates, finite numbers)? Unknown fields are allowed.
import { DATASET_SCHEMA_DEFS } from "./schema_defs.ts";

export interface ShapeError {
  loc: (string | number)[];
  msg: string;
  type: string;
}

export class DatasetRejected extends Error {
  status = 422;
  errors: ShapeError[];
  constructor(errors: ShapeError[]) {
    super(errors[0]?.msg ?? "The data can't be read.");
    this.errors = errors;
  }
}

type Spec = {
  type?: string; format?: string; enum?: unknown[]; anyOf?: Spec[]; $ref?: string; items?: Spec;
  properties?: Record<string, Spec>; required?: string[];
  minimum?: number; maximum?: number; exclusiveMinimum?: number; exclusiveMaximum?: number;
};
type Obj = Record<string, unknown>;

/** The dataset's lists, and the definition each record follows ("" when there is none: only "a list of records"). */
const LISTS: Record<string, string> = {
  calendars: "Calendar", locations: "Location", products: "Product", location_products: "LocationProduct",
  mrp_groups: "MrpGroup", resources: "Resource", production_sources: "ProductionSource",
  purchasing_sources: "PurchasingSource", lanes: "TransportLane", demand: "DemandRecord", receipts: "ScheduledReceipt",
  history: "SalesHistory", events: "DemandEvent", npi: "NpiRule", overrides: "ForecastOverride",
  family_overrides: "FamilyOverride", forecast_snapshots: "ForecastSnapshot", budgets: "Budget",
  changeovers: "Changeover", allocations: "Allocation", substitutions: "Substitution", confirmations: "Confirmation",
  movements: "GoodsMovement", batches: "Batch", closed_orders: "ClosedOrder", accuracy: "AccuracyRecord",
  rolled_weeks: "RolledWeek", vendors: "Vendor", customers: "Customer", customer_prices: "CustomerPrice", variant_options: "VariantOption",
  payment_terms: "PaymentTerms", purchase_orders: "PurchaseOrder", sales_orders: "SalesOrder", quotations: "Quotation",
  deliveries: "Delivery", invoices: "Invoice", returns: "ReturnOrder", contracts: "PurchaseContract",
  supplier_invoices: "SupplierInvoice", supplier_returns: "SupplierReturn", storage_types: "StorageType", bins: "Bin",
  putaway_rules: "PutawayRule", carriers: "Carrier", entities: "LegalEntity", transfer_prices: "TransferPrice",
  cancelled_purchase_orders: "", purchase_valuation: "", stock_targets: "", inventory_docs: "", warehouse_tasks: "",
  waves: "", freight_orders: "", carrier_bank_accounts: "", carrier_bank_lines: "", carrier_bank_periods: "",
  supplier_payment_instructions: "", third_party_orders: "", challans: "", shipping_notices: "",
  intercompany_invoices: "", production_cost_postings: "",
};

const GROUPS: Record<string, string> = {
  settings: "Settings", purchasing: "PurchasingSettings", sales: "SalesSettings", forecasting: "ForecastSettings",
  inventory: "InventorySettings", sop: "SopSettings", scheduling: "ScheduleSettings", promising: "PromiseSettings",
  tower: "TowerSettings", execution: "ExecutionSettings", job_work: "JobWorkSettings", transport: "TransportSettings",
  finance: "FinanceSettings",
};

// Numbers and dates planning reads that have no field on a form.
const num: Spec = { type: "number", minimum: 0 };
const positive: Spec = { type: "number", exclusiveMinimum: 0 };
const share: Spec = { anyOf: [{ type: "number", minimum: 0, maximum: 1 }, { type: "null" }] };
const lossShare: Spec = { type: "number", minimum: 0, exclusiveMaximum: 1 };
const NOT_ON_FORM: Record<string, Record<string, Spec>> = {
  Settings: { week_start: { type: "integer", minimum: 0, maximum: 6 }, default_lot_periods: { type: "integer", minimum: 1 } },
  Location: { handling_cost_per_unit: num, storage_capacity_m3: num },
  Product: { planning_factor: positive },
  Resource: { cost_per_hour: num },
  ProductionSource: {
    output_qty: positive, assembly_scrap: lossShare, fixed_lead_time_workdays: num, max_lot: positive,
    conversion_cost_per_unit: num, quota: share,
  },
  RoutingOp: { labor_hours_per_unit: num, queue_workdays: num, scrap: lossShare },
  PurchasingSource: {
    moq: num, rounding_qty: positive, lead_time_std_days: num, duty_rate: num, ordering_cost: num,
    capacity_per_week: positive, quota: share,
  },
  TransportLane: { quota: share },
  LaneMode: {
    transit_std_days: num, cost_per_kg: num, cost_per_m3: num, cost_per_shipment: num, vehicle_capacity_kg: positive,
    vehicle_capacity_m3: positive,
  },
  DemandRecord: { period_days: num },
  ScheduledReceipt: { start_date: { type: "string", format: "date" } },
};

/** A second name a saved record may use for a field, checked like the field itself. */
const SPELLINGS: Record<string, string> = { labour: "labor" };
const ALIASES: Record<string, Record<string, string>> = { BomComponent: { qty: "qty_per", scrap: "scrap_rate" } };

const WORDS: Record<string, string> = {
  modes: "transport mode", qty: "quantity", wacc: "WACC", origin: "from", destination: "to",
  seq: "operation number", components: "part", operations: "step",
};

/** ["modes", 0, "transit_days"] → "transport mode 1: transit days". */
export function fieldWords(path: (string | number)[]): string {
  const parts: string[] = [];
  for (const p of path) {
    if (typeof p === "number") {
      if (parts.length) parts[parts.length - 1] += ` ${p + 1}`;
    } else parts.push(WORDS[p] ?? p.replace(/_/g, " "));
  }
  return parts.join(": ");
}

export const isRecord = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function isDate(v: unknown): boolean {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
}

const pct = (s: Spec & { "x-unit"?: string }, n: number) => (s["x-unit"] === "fraction" ? `${Math.round(n * 1e6) / 1e4}%` : String(n));

type Report = (type: string, loc: (string | number)[], words: string) => void;

function checkValue(v: unknown, spec: Spec, loc: (string | number)[], report: Report): void {
  if (spec.anyOf) {
    const inner = spec.anyOf.find((s) => s.type !== "null") as Spec;
    if (v !== null) checkValue(v, { ...spec, ...inner, anyOf: undefined }, loc, report);
    return;
  }
  if (spec.$ref) return checkRecord(v, spec.$ref.split("/").pop() as string, loc, report);
  switch (spec.type) {
    case "array":
      if (!Array.isArray(v)) return report("list_type", loc, "must be a list");
      if (spec.items) v.forEach((x, i) => checkValue(x, spec.items as Spec, [...loc, i], report));
      return;
    case "object":
      if (!isRecord(v)) report("model_type", loc, "must be a record");
      return;
    case "number":
    case "integer": {
      if (typeof v !== "number") return report("float_type", loc, "must be a number");
      if (!Number.isFinite(v)) return report("finite_number", loc, "must be a finite number");
      if (spec.type === "integer" && !Number.isInteger(v)) return report("int_type", loc, "must be a whole number");
      if (spec.minimum !== undefined && v < spec.minimum) return report("greater_than_equal", loc, `must be ${pct(spec, spec.minimum)} or more`);
      if (spec.exclusiveMinimum !== undefined && v <= spec.exclusiveMinimum) return report("greater_than", loc, `must be more than ${pct(spec, spec.exclusiveMinimum)}`);
      if (spec.maximum !== undefined && v > spec.maximum) return report("less_than_equal", loc, `must be ${pct(spec, spec.maximum)} or less`);
      if (spec.exclusiveMaximum !== undefined && v >= spec.exclusiveMaximum) return report("less_than", loc, `must be less than ${pct(spec, spec.exclusiveMaximum)}`);
      return; // a numeric list of choices only labels the form's options; the limits decide
    }
    case "boolean":
      if (typeof v !== "boolean") report("bool_type", loc, "must be yes or no");
      return;
    case "string":
      if (spec.format === "date") {
        if (!isDate(v)) report("date_parsing", loc, "is not a date (write it as YYYY-MM-DD, e.g. 2026-10-05)");
        return;
      }
      if (typeof v !== "string") return report("string_type", loc, "must be text");
      if (spec.enum && !spec.enum.includes(v) && !spec.enum.includes(SPELLINGS[v])) report("enum", loc, `must be one of: ${spec.enum.join(", ")}`);
  }
}

function checkRecord(v: unknown, def: string, loc: (string | number)[], report: Report): void {
  if (!isRecord(v)) return report("model_type", loc, "must be a record");
  if (!def) return;
  const schema = DATASET_SCHEMA_DEFS[def] as Spec;
  const alias = ALIASES[def] ?? {};
  for (const [key, spec] of Object.entries({ ...schema.properties, ...NOT_ON_FORM[def] })) {
    const name = v[key] === undefined && alias[key] && v[alias[key]] !== undefined ? alias[key] : key;
    const x = v[name];
    const required = schema.required?.includes(key);
    if (x === undefined || x === null || (required && x === "")) {
      if (required) report("missing", [...loc, key], "is not filled in");
    } else checkValue(x, spec, [...loc, name], report);
  }
}

/** Every way `raw` differs from the shape of a dataset. */
export function shapeErrors(raw: unknown): ShapeError[] {
  const out: ShapeError[] = [];
  const report: Report = (type, loc, words) => {
    // a record is named by the client from loc; the message names the field
    const field = typeof loc[1] === "number" ? loc.slice(2) : loc.length > 1 ? loc.slice(1) : loc;
    out.push({ type, loc, msg: `${field.length ? fieldWords(field) : `${fieldWords(loc.slice(0, 1))} ${Number(loc[1]) + 1}`} ${words}` });
  };
  if (!isRecord(raw)) {
    return [{ type: "model_type", loc: ["dataset"], msg: "The dataset must be a record with settings and lists, not text, a list or nothing." }];
  }
  for (const [key, def] of Object.entries(GROUPS)) {
    if (raw[key] !== undefined && raw[key] !== null) checkRecord(raw[key], def, [key], report);
  }
  const fx = (raw.settings as Obj | undefined)?.fx_rates;
  if (fx !== undefined && fx !== null) {
    if (!isRecord(fx)) report("model_type", ["settings", "fx_rates"], "must be a record of currency and rate");
    else for (const [cur, rate] of Object.entries(fx)) checkValue(rate, positive, ["settings", "fx_rates", cur], report);
  }
  for (const [key, def] of Object.entries(LISTS)) {
    const list = raw[key];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) report("list_type", [key], "must be a list");
    else list.forEach((rec, i) => checkRecord(rec, def, [key, i], report));
  }
  return out;
}

/** The 422 detail for an error thrown while reading a request, or null when it is not about the dataset. */
export function refusalOf(err: unknown): ShapeError[] | null {
  if (err instanceof DatasetRejected) return err.errors;
  // express.json refuses a bare string or null before a route sees it: the same answer as any unreadable dataset
  const bad = err as { type?: string; body?: string };
  return bad?.type === "entity.parse.failed" && /^\s*("[\s\S]*"|null|true|false|-?[\d.]+)\s*$/.test(bad.body ?? "") ? shapeErrors(null) : null;
}
