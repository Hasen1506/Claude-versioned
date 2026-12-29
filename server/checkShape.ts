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
  properties?: Record<string, Spec>; required?: string[]; additionalProperties?: Spec;
  minimum?: number; maximum?: number; exclusiveMinimum?: number; exclusiveMaximum?: number;
  "x-also"?: string[]; "x-loss"?: string[]; "x-unit"?: string;
};
type Obj = Record<string, unknown>;

/** The dataset's lists, and the definition each record follows (DATASET_SCHEMA_DEFS or EXTRA_DEFS). */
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
  cancelled_purchase_orders: "CancelledPurchaseOrder", purchase_valuation: "PurchaseValuationBasis",
  stock_targets: "StockTarget", inventory_docs: "InventoryDoc", warehouse_tasks: "WarehouseTask",
  waves: "Wave", freight_orders: "FreightOrder", carrier_bank_accounts: "CarrierBankAccount",
  carrier_bank_lines: "CarrierBankLine", carrier_bank_periods: "CarrierBankPeriod",
  supplier_payment_instructions: "SupplierPaymentInstruction", third_party_orders: "ThirdPartyOrder",
  challans: "JobWorkChallan", shipping_notices: "ShippingNotice",
  intercompany_invoices: "IntercompanyInvoice", production_cost_postings: "ProductionCostPosting",
};

const GROUPS: Record<string, string> = {
  settings: "Settings", purchasing: "PurchasingSettings", sales: "SalesSettings", forecasting: "ForecastSettings",
  inventory: "InventorySettings", sop: "SopSettings", scheduling: "ScheduleSettings", promising: "PromiseSettings",
  tower: "TowerSettings", execution: "ExecutionSettings", job_work: "JobWorkSettings", transport: "TransportSettings",
  finance: "FinanceSettings",
};

// Reusable specs for fields not on a form and for the 16 collections without a DATASET_SCHEMA_DEFS entry.
const str: Spec = { type: "string" };
const nullableStr: Spec = { anyOf: [str, { type: "null" }] };
const bool: Spec = { type: "boolean" };
const dateSpec: Spec = { type: "string", format: "date" };
const nullableDate: Spec = { anyOf: [dateSpec, { type: "null" }] };
const finiteNum: Spec = { type: "number" };
const intFinite: Spec = { type: "integer" };
const nullableIntFinite: Spec = { anyOf: [intFinite, { type: "null" }] };
const nonNegInt: Spec = { type: "integer", minimum: 0 };
const num: Spec = { type: "number", minimum: 0 };
const nullableNum: Spec = { anyOf: [num, { type: "null" }] };
const positive: Spec = { type: "number", exclusiveMinimum: 0 };
const nullablePositive: Spec = { anyOf: [positive, { type: "null" }] };
const lossShare: Spec = { type: "number", minimum: 0, exclusiveMaximum: 1, "x-unit": "fraction" };
const strArr: Spec = { type: "array", items: str };
const numRecord: Spec = { type: "object", additionalProperties: num };
const stockTypeSpec: Spec = { type: "string", enum: ["unrestricted", "quality", "blocked"] };
const transportModeSpec: Spec = { type: "string", enum: ["truck_ftl", "truck_ltl", "reefer", "rail", "sea", "air", "courier", "pipeline"] };

const SHIFT_SPEC: Spec = {
  type: "object",
  properties: {
    name: str, start: str, end: str, break_minutes: num, break_start: nullableStr,
    weekdays: { anyOf: [{ type: "array", items: { type: "integer", minimum: 0, maximum: 6 } }, { type: "null" }] },
  },
};
const CAPACITY_CHANGE_SPEC: Spec = {
  type: "object",
  required: ["valid_from"],
  properties: {
    valid_from: dateSpec, valid_to: nullableDate, units: nullableNum,
    shifts: { anyOf: [{ type: "array", items: SHIFT_SPEC }, { type: "null" }] },
    shifts_per_day: nullableNum, efficiency: nullableNum, note: str,
  },
};
const SUBCONTRACT_SPEC: Spec = {
  anyOf: [{
    type: "object",
    required: ["supplier"],
    properties: { supplier: str, workdays: num, cost_per_unit: num },
  }, { type: "null" }],
};
const CO_PRODUCT_SPEC: Spec = {
  type: "object",
  required: ["product", "qty"],
  properties: { product: str, qty: positive, cost_share: { type: "number", minimum: 0, maximum: 1 } },
};
const ORDER_STOCK_SPEC: Spec = {
  type: "object",
  required: ["order", "qty"],
  properties: { order: str, qty: num },
};
const BOM_ALT_SPEC: Spec = {
  type: "object",
  properties: {
    id: str, name: str, from_qty: num, to_qty: nullableNum,
    components: { type: "array", items: { $ref: "#/$defs/BomComponent" } },
  },
};
const RESERVATION_SPEC: Spec = {
  type: "object",
  required: ["location", "product", "qty"],
  properties: { location: str, product: str, date: nullableDate, qty: num, required_qty: nullableNum },
};

/** Structural/numeric/date checks for collections absent from DATASET_SCHEMA_DEFS. Required lists stay conservative
 *  so legacy records (e.g. third_party_orders with order_date/wanted) continue to validate. */
const EXTRA_DEFS: Record<string, Spec> = {
  CancelledPurchaseOrder: {
    type: "object",
    properties: {
      id: str, supplier: str, location: str, order_date: dateSpec, sent_on: nullableDate, approved: bool, note: str,
    },
  },
  PurchaseValuationBasis: {
    type: "object",
    properties: { id: str, supplier: str, location: str, product: str, currency: str, base: num, duty: num, freight: num, handling: num },
  },
  StockTarget: {
    type: "object",
    properties: { location: str, product: str, date: dateSpec, qty: num, source: str },
  },
  InventoryDoc: {
    type: "object",
    properties: {
      id: str, date: dateSpec, status: str, block: bool, note: str, posted_doc: nullableStr,
      book_basis: { type: "string", enum: ["frozen", "at_count"] }, counted_on: nullableDate,
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            location: str, product: str, batch: nullableStr, stock_type: stockTypeSpec,
            book_qty: finiteNum, counted: nullableNum, counted_by: nullableStr,
          },
        },
      },
    },
  },
  WarehouseTask: {
    type: "object",
    properties: {
      id: str, location: str, kind: { type: "string", enum: ["putaway", "pick", "move"] }, product: str,
      batch: nullableStr, stock_type: stockTypeSpec, qty: num, from_bin: nullableStr, to_bin: nullableStr,
      wave: nullableStr, delivery: nullableStr, order: nullableStr, created_on: dateSpec, status: str,
      done_qty: nullableNum, done_on: nullableDate, done_by: str, movements: strArr, note: str,
    },
  },
  Wave: {
    type: "object",
    properties: { id: str, location: str, created_on: dateSpec, deliveries: strArr, note: str },
  },
  FreightOrder: {
    type: "object",
    properties: {
      id: str, lane: str, mode: transportModeSpec, carrier: nullableStr, ship_from: str, ship_to: str,
      planned_on: dateSpec, deliveries: strArr, transfers: strArr, purchases: strArr,
      weight_kg: num, volume_m3: num, weights: numRecord, units: numRecord,
      capacity_kg: nullableNum, capacity_m3: nullableNum, planned_cost: num, status: str,
      tendered_on: nullableDate, accepted_on: nullableDate, rejected_by: strArr, shipped_on: nullableDate,
      bill: str, billed: nullableNum, settled_on: nullableDate, bill_due_on: nullableDate, bill_entered_by: str, note: str,
      bill_credits: { type: "array" }, bill_payments: { type: "array" }, bill_events: { type: "array" },
    },
  },
  CarrierBankAccount: {
    type: "object",
    properties: { id: str, company: str, starts_on: dateSpec, opening_minor: intFinite, currency: str },
  },
  CarrierBankLine: {
    type: "object",
    properties: {
      id: str, company: str, account: str, statement_line: str, date: dateSpec, reference: str,
      amount_minor: intFinite, currency: str, reversal: bool, return_source_checked: bool,
      trace_ids: strArr, included_fee_minor: nullableIntFinite, unresolved_charges: bool,
      requires_allocation: bool, history: { type: "array" },
    },
  },
  CarrierBankPeriod: {
    type: "object",
    properties: {
      id: str, account: str, number: str, starts_on: dateSpec, ends_on: dateSpec,
      opening_minor: intFinite, closing_minor: intFinite, line_count: nonNegInt, file_sha256: str, line_ids: strArr,
    },
  },
  SupplierPaymentInstruction: {
    type: "object",
    properties: {
      id: str, account: str, supplier: str, currency: str, execute_on: dateSpec, proposed_on: dateSpec,
      proposed_by: str, routing_sha256: str, approved_on: nullableDate, approved_by: str,
      cancelled_on: nullableDate, cancelled_by: str, statement_line: nullableStr,
      legs: { type: "array", items: { type: "object", properties: { invoice: str, amount_minor: nonNegInt } } },
    },
  },
  ThirdPartyOrder: {
    type: "object",
    properties: {
      id: str, customer: str, product: str, qty: num, date: dateSpec, order_date: dateSpec, wanted: dateSpec,
      price: num, supplier: str, cost: num, currency: nullableStr, customer_ref: str, ordered_on: dateSpec,
      sent_on: nullableDate, cancelled: bool, note: str,
      shipments: {
        type: "array",
        items: {
          type: "object",
          properties: {
            date: dateSpec, qty: num, reference: str, final: bool, short: nullableNum,
            fx_rate: nullablePositive, reversed_on: nullableDate, reversal_reason: str,
          },
        },
      },
    },
  },
  JobWorkChallan: {
    type: "object",
    properties: {
      id: str, job_worker: str, ship_from: str, order: str, sent_on: dateSpec, charge: num, vehicle: str,
      closed_on: nullableDate, cancelled: bool, note: str,
      lines: {
        type: "array",
        items: {
          type: "object",
          properties: { product: str, qty: num, value: num, capital_goods: bool, location: str, movements: strArr },
        },
      },
      returns: {
        type: "array",
        items: {
          type: "object",
          properties: {
            date: dateSpec, kind: { type: "string", enum: ["processed", "unused", "lost"] },
            product: str, qty: num, reference: str, movements: strArr, used: numRecord,
          },
        },
      },
    },
  },
  ShippingNotice: {
    type: "object",
    properties: {
      id: str, supplier: str, reference: str, shipped_on: dateSpec, arrives_on: dateSpec,
      source: { type: "string", enum: ["portal", "message", "entered"] }, received_on: nullableDate,
      cancelled: bool, note: str,
      lines: {
        type: "array",
        items: { type: "object", properties: { order: str, product: str, qty: num, batch: nullableStr, expires_on: nullableDate } },
      },
    },
  },
  IntercompanyInvoice: {
    type: "object",
    properties: {
      id: str, kind: { type: "string", enum: ["invoice", "credit_note"] }, date: dateSpec, entered_by: str,
      seller: str, buyer: str, ship_from: str, ship_to: str, split: { type: "string", enum: ["", "cgst_sgst", "igst"] },
      cancelled: bool, cancelled_on: nullableDate, note: str,
      lines: {
        type: "array",
        items: { type: "object", properties: { movement: str, order: str, product: str, qty: num, price: num, tax_rate: num } },
      },
      payments: {
        type: "array",
        items: { type: "object", properties: { date: dateSpec, amount: num, reference: str, discount: num, fx_rate: nullablePositive } },
      },
    },
  },
  ProductionCostPosting: {
    type: "object",
    properties: {
      id: str, order: str, date: dateSpec, location: str, product: str, entity: str,
      kind: { type: "string", enum: ["conversion", "variance"] }, amount_minor: intFinite,
      reference: str, reversal_of: nullableStr,
    },
  },
};

// Auto-derive alias and loss fields directly from schema_defs.ts x-also / x-loss annotations so both checkShape
// and validateDataset always validate every alias even when the primary field is also present.
function deriveSchemaAliases(): Record<string, Record<string, Spec>> {
  const out: Record<string, Record<string, Spec>> = {};
  for (const [def, raw] of Object.entries(DATASET_SCHEMA_DEFS)) {
    const props = (raw as Spec).properties;
    if (!props) continue;
    for (const spec of Object.values(props)) {
      if (spec["x-also"]?.length) {
        out[def] ??= {};
        for (const aliasName of spec["x-also"]) out[def][aliasName] = spec;
      }
      if (spec["x-loss"]?.length) {
        out[def] ??= {};
        // loss = 1 - yield: yield in (0, 1] maps to loss in [0, 1).
        const min = spec.maximum !== undefined ? Math.max(0, 1 - spec.maximum) : 0;
        const lossSpec: Spec = { type: "number", minimum: min, exclusiveMaximum: 1, "x-unit": "fraction" };
        for (const aliasName of spec["x-loss"]) out[def][aliasName] = lossSpec;
      }
    }
  }
  return out;
}
const DERIVED_ALIASES = deriveSchemaAliases();

// Numbers, dates, and nested records planning reads that have no field (or no x-also/x-loss) on a form.
const NOT_ON_FORM: Record<string, Record<string, Spec>> = {
  Settings: { week_start: { type: "integer", minimum: 0, maximum: 6 }, default_lot_periods: { type: "integer", minimum: 1 } },
  Location: { handling_cost_per_unit: num, storage_capacity_m3: num },
  LocationProduct: { order_stock: { type: "array", items: ORDER_STOCK_SPEC } },
  Product: { planning_factor: positive },
  Resource: {
    cost_per_hour: num,
    shifts: { type: "array", items: SHIFT_SPEC },
    capacity_changes: { type: "array", items: CAPACITY_CHANGE_SPEC },
  },
  ProductionSource: {
    output_qty: positive, max_lot: positive,
    bom_alternatives: { type: "array", items: BOM_ALT_SPEC },
    co_products: { type: "array", items: CO_PRODUCT_SPEC },
  },
  RoutingOp: { labor_hours_per_unit: num, queue_workdays: num, scrap: lossShare, subcontract: SUBCONTRACT_SPEC },
  PurchasingSource: {
    lead_time_std_days: num, duty_rate: num, ordering_cost: num, capacity_per_week: positive,
  },
  LaneMode: {
    transit_std_days: num, cost_per_kg: num, cost_per_m3: num, cost_per_shipment: num,
    vehicle_capacity_kg: positive, vehicle_capacity_m3: positive,
  },
  DemandRecord: {
    period_days: num, original_date: nullableDate, original_period_days: nullableNum,   // less than a day is read as one day
    original_qty: nullableNum, ordered_qty: nullableNum, made_on: nullableDate, complete_delivery: bool,
  },
  ScheduledReceipt: {
    start_date: dateSpec, reservations: { type: "array", items: RESERVATION_SPEC },
    ordered_qty: nullableNum, delivery_target_qty: nullableNum,
    start_hour: { anyOf: [finiteNum, { type: "null" }] },   // counted from midnight of start_date: a changeover the evening before is below 0
    confirmed_date: nullableDate, confirmed_qty: nullableNum,
  },
  GoodsMovement: {
    reversal_of: nullableStr, serials: strArr, from_bin: nullableStr, to_bin: nullableStr, sales_order: nullableStr,
  },
};

/** A second name a saved record may use for a field lacking x-also in schema_defs.ts, checked like the field itself. */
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

function checkObject(v: Obj, spec: Spec, loc: (string | number)[], report: Report): void {
  if (spec.properties) {
    for (const [key, prop] of Object.entries(spec.properties)) {
      const x = v[key];
      const required = spec.required?.includes(key);
      if (x === undefined || x === null || (required && x === "")) {
        if (required) report("missing", [...loc, key], "is not filled in");
      } else checkValue(x, prop, [...loc, key], report);
    }
  }
  if (spec.additionalProperties) {
    for (const [key, x] of Object.entries(v)) {
      if (x === undefined || x === null || spec.properties?.[key]) continue;
      checkValue(x, spec.additionalProperties, [...loc, key], report);
    }
  }
}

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
      if (!isRecord(v)) return report("model_type", loc, "must be a record");
      checkObject(v, spec, loc, report);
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
  const schema = (DATASET_SCHEMA_DEFS[def] ?? EXTRA_DEFS[def]) as Spec | undefined;
  if (!schema) return;
  const alias = ALIASES[def] ?? {};
  const specs: Record<string, Spec> = { ...schema.properties, ...DERIVED_ALIASES[def], ...NOT_ON_FORM[def] };
  for (const [key, spec] of Object.entries(specs)) {
    const alt = alias[key];
    const x = v[key];
    const required = schema.required?.includes(key);
    const hasAlt = alt !== undefined && v[alt] !== undefined && v[alt] !== null && v[alt] !== "";
    if (x === undefined || x === null || (required && x === "")) {
      if (required && !hasAlt) report("missing", [...loc, key], "is not filled in");
    } else checkValue(x, spec, [...loc, key], report);
    // Validate manual aliases (e.g. BomComponent.qty_per / scrap_rate) even when the primary field is also set.
    if (alt !== undefined && v[alt] !== undefined && v[alt] !== null) {
      checkValue(v[alt], spec, [...loc, alt], report);
    }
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
