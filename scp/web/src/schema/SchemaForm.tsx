// One form generator for every master-data object, driven by the engine's JSON schema.
// The schema's `x-unit` picks the unit suffix (fractions are shown as %, stored as 0–1),
// `x-ref` turns a string into a picker of existing ids. No page hand-builds its own inputs.
import { shownValue, withValue } from "./fieldValue";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, type JsonSchema, type JsonSchemaNode } from "../api/client";
import type { Dataset } from "../api/types";
import { useReadOnly, useStore } from "../state/store";

let schemaPromise: Promise<JsonSchema> | null = null;

export function useSchema(): JsonSchema | null {
  const [s, setS] = useState<JsonSchema | null>(null);
  useEffect(() => {
    schemaPromise ??= api.schema();
    schemaPromise.then(setS).catch(() => (schemaPromise = null));
  }, []);
  return s;
}

export type Obj = Record<string, unknown>;
export type FieldErrors = Record<string, string>;

export function deref(schema: JsonSchema, node: JsonSchemaNode): JsonSchemaNode {
  if (node.$ref) return schema.$defs[node.$ref.split("/").pop()!];
  return node;
}

/** Unwrap `anyOf: [X, null]` → X, remembering that null is allowed. */
export function unwrap(schema: JsonSchema, node: JsonSchemaNode): { node: JsonSchemaNode; nullable: boolean } {
  if (node.anyOf) {
    const nonNull = node.anyOf.filter((n) => n.type !== "null");
    const nullable = nonNull.length < node.anyOf.length;
    const inner = deref(schema, nonNull[0] ?? {});
    return { node: { ...inner, ...pick(node) }, nullable };
  }
  if (node.$ref) return { node: { ...deref(schema, node), ...pick(node) }, nullable: false };
  return { node, nullable: false };
}

function pick(n: JsonSchemaNode): JsonSchemaNode {
  const out: JsonSchemaNode = {};
  for (const k of ["title", "description", "x-unit", "x-ref", "x-multiline", "default", "x-also", "x-loss"] as const) {
    if (n[k] !== undefined) (out as Record<string, unknown>)[k] = n[k];
  }
  return out;
}

const ACRONYM: Record<string, string> = {
  id: "Id", moq: "MOQ", gr: "GR", fx: "FX", uom: "UoM", wacc: "WACC", mrp: "MRP", m3: "m³", kg: "kg", lat: "Latitude",
  lon: "Longitude", qty: "quantity", cv: "CV",
};

/** Fields whose name alone reads badly. */
const TITLE: Record<string, string> = {
  float_before_workdays: "Float before production (working days)", float_after_workdays: "Float after production (working days)",
  mrp_controller: "MRP controller (who plans it)", procurement: "Procurement type", phantom: "Phantom assembly",
  send_ahead_qty: "Overlap: send ahead quantity", co_products: "Co-products and by-products", capacity_changes: "Capacity changes",
  fixed_qty: "Fixed quantity per run", change: "Engineering change", subcontract: "Done outside by a supplier",
  tax_id: "Tax number (GSTIN, VAT)", company_tax_id: "Company tax number (GSTIN, VAT)", company_address: "Company address (for invoices)",
  alternatives: "Alternative machines", tools: "Tools it holds (mould, die)", capacity_overtime: "Levelling may plan overtime", break_minutes: "Break (minutes)", cost_share: "Share of the run's cost",
  capacity_constrained: "Plan within machine capacity", step_resources: "Steps on an alternative machine",
  scheduled: "Dated by the shop floor schedule",
  rescheduling_horizon_days: "Rescheduling horizon (working days)",
  firming_type: "Firming type (0–4)",
  sales_order: "Held for sales order", order_stock: "Stock held for sales orders", delivery_check: "Check stock when a delivery is made", carry_forward: "Unused carries forward", single_delivery: "Ship the whole order together", working_day_fences: "Time fence and goods receipt in working days",
  pick_pack_workdays: "Picking and packing (working days)", loading_workdays: "Loading (working days)",
  transport_planning_workdays: "Booking the transport (working days)",
  hsn: "HSN code (GST)", inputs_days: "Inputs back within (days)", capital_goods_days: "Capital goods back within (days)",
  warn_days: "Name a challan this many days before its limit",
  reschedule_out_tolerance_days: "Early by up to this is left alone (days)",
  capacity_direction: "When a day is full, first try", capacity_max_early_days: "Build at most this many days ahead",
  profile: "Scheduling profile", hold: "Not before",
  price_scales: "Price scales (quantity breaks)", from_qty: "From quantity", fixed: "Fixed source (planning uses it first)",
  blocked: "Blocked", vendor_material: "Supplier's part number", payment_terms_days: "Payment terms (days)",
  confirmation_required: "Supplier confirms each order", confirmation_days: "Confirmation expected within (days)",
  over_delivery_tolerance: "Over-delivery allowed", under_delivery_tolerance: "Short delivery that still closes the line",
  min_order_value: "Minimum order value", approval_limit: "Orders above this need approval",
  release_window_days: "Show as due to order within (days)", sent_on: "Sent on", vendor_reference: "Supplier's confirmation number",
  po: "Purchase order", confirmed_date: "Confirmed delivery date", confirmed_qty: "Confirmed quantity",
  block_reason: "Why blocked", incoterms: "Delivery terms (Incoterms)",
  models: "Forecast methods that compete", 
  planning_material: "Planning material: forecast through this base product",
  planning_factor: "Units of the planning material one of these uses up",
  customer_wait_days: "Days customers accept to wait for it",
  // a kept forecast (forecast value add)
  made: "Kept on", naive: "Naïve (last period's sales)", adjusted: "After events and new products", overridden: "Overridden by a planner",
  shelf_life_days: "Keeps for (days)", family: "Product group",
  // stock you can trace (Phase O)
  batches: "Kept by batch, first expiring first out", inspect_on_receipt: "Inspected on receipt",
  serial_numbers: "Serial number per unit", cold_chain: "Kept chilled (needs a refrigerated route)",
  negative_stock: "When a posting takes stock below zero", quality_in_planning: "Stock in inspection counts in planning",
  quality_in_promise: "Stock in inspection can be promised", processing_workdays: "Buyers' processing time (working days)",
  firm_zone_days: "Firm zone (days)", delivery_tolerance: "Short delivery still counted in full",
  // stock in the books and cycle counting (Enterprise 6.2)
  price_control: "Stock valued at (price control)", cycle_counting: "Cycle counting by ABC class",
  a_share: "A: share of the value used up", b_share: "A and B together: share of the value used up",
  counts_a: "Counts a year of an A product", counts_b: "Counts a year of a B product", counts_c: "Counts a year of a C product",
  lookback_days: "Classes made of the last (days)", cycle_count: "Cycle counting class (set by hand)",
  rates: "Rates", per_shipment: "A vehicle (per shipment)", per_kg: "Per kilogram", per_m3: "Per cubic metre",
  min_charge: "Never less than", capacity_kg: "Vehicle carries (kg)", capacity_m3: "Vehicle carries (m³)",
  payment_days: "Pays its bill in (days)", 
  batch: "Batch", expires_on: "Expires on", made_on: "Made on", supplier_batch: "Supplier's batch number",
  stock_type: "Stock", serials: "Serial numbers", reversal_of: "Takes back movement", doc: "Material document",
};

/** Plain words for enum values; the stored value stays the code. */
const ENUM_LABEL: Record<string, string> = {
  refuse: "Refuse the posting: post the missing receipt or a count first",
  allow: "Allow it, and ask for a count (the plan starts from zero)",
  found: "Allow it, and count the missing stock as found when the week moves on",
  unrestricted: "Unrestricted", quality: "In quality inspection", status: "stock change",
  reefer: "Refrigerated truck",
  any: "Made here or got from outside", make: "Made here only (in-house)", external: "Bought or shipped in only (external)",
  deterministic: "Plan to requirements", reorder_point: "Reorder point", ddmrp: "Demand-driven buffer", none: "None",
  MTS: "Make to stock, orders don't consume the forecast", MTS_CONSUME: "Make to stock, orders consume the forecast",
  MTO: "Make to order (20)", ATO: "Assemble to order (50)",
  ASSEMBLY: "Forecast on an assembly, its parents' needs using it up (70)",
  L4L: "Lot for lot: exactly what is needed", FIXED: "Fixed lot size", EOQ: "Economic order quantity",
  POQ: "Cover a number of periods", MIN_MAX: "Replenish up to the maximum stock",
  PPB: "Part-period balancing (holding ≤ one order's cost)", LUC: "Least unit cost", GROFF: "Groff's rule",
  fixed: "A fixed quantity", days_of_supply: "Days of cover", service_level: "Service level (chance of no stockout)",
  fill_rate: "Fill rate (share of demand served from stock)",
  earlier: "Start earlier (build ahead)", later: "Finish later (delay)",
  edd: "Earliest due date first", spt: "Shortest job first", slack: "Least slack first",
  campaign: "Campaigns by setup group", backward: "Backward from the due date (just in time)",
  // forecast methods and choices (R29)
  naive: "Last value (naive)", seasonal_naive: "Same week last season", moving_average: "Moving average",
  ses: "Exponential smoothing", holt_damped: "Trend, damped (Holt)", holt_winters: "Trend and season (Holt-Winters)",
  croston: "Intermittent demand (Croston)", sba: "Intermittent demand (SBA)", tsb: "Intermittent, fading (TSB)",
  regression: "Trend and season regression", combination: "Average of the best methods", timesfm: "TimesFM (foundation model)",
  mase: "Error against a naive forecast (MASE)", wape: "Error share of volume (WAPE)", rmse: "Root mean squared error (RMSE)",
  mad: "Clip beyond the robust z-score (median/MAD)",
  // Products, locations, resources, demand, transport, execution
  FG: "FG — Finished Good (sold to customers)",
  SFG: "SFG — Semi-Finished / Sub-Assembly",
  RM: "RM — Raw Material / Component",
  PKG: "PKG — Packaging Material",
  plant: "Plant / Factory",
  dc: "Distribution Center (DC)",
  warehouse: "Warehouse",
  store: "Retail Store / Outlet",
  supplier: "External Supplier",
  customer: "Customer",
  subcontractor: "Subcontractor / Job Worker",
  machine: "Machine / Equipment",
  line: "Production / Assembly Line",
  labour: "Labor / Crew",
  tool: "Tool / Mould / Die",
  sales_order: "Customer Sales Order (firm)",
  forecast: "Demand Forecast (planned)",
  normal: "Normal (steady demand)",
  gamma: "Gamma (skewed / spiky demand)",
  poisson: "Poisson (slow-moving / intermittent)",
  truck_ftl: "Full Truckload (FTL)",
  truck_ltl: "Less-than-Truckload (LTL)",
  rail: "Rail Freight",
  sea: "Ocean / Sea Freight",
  air: "Air Freight",
  next_empty: "Next Empty Bin",
  fixed_bin: "Fixed Dedicated Bin",
  open_bulk: "Open Bulk Floor",
  cold_fefo: "Cold-Chain FEFO (first expiring first out)",
  atp: "ATP — Available-to-Promise (stock & firm receipts)",
  ctp: "CTP — Capable-to-Promise (checks plant capacity)",
  rlt: "RLT — Replenishment Lead Time",
  cost_plus: "Cost Plus Markup",
  resale_minus: "Resale Minus Margin",
  weekly: "Weekly buckets",
  monthly: "Monthly buckets",
  daily: "Daily buckets",
};

/** Context-sensitive option labels for integer or overloaded enum fields so 0/1/2/3/4 never collide. */
const FIELD_ENUM_LABEL: Record<string, Record<string, string>> = {
  firming_type: {
    "0": "0 — Nothing is fixed: the plan may change every order",
    "1": "1 — Orders inside the fixed period stay; new needs are met after it",
    "2": "2 — Orders inside the fixed period stay; no new ones are made in it",
    "3": "3 — Only orders you fix stay; new needs are met after the period",
    "4": "4 — Only orders you fix stay; no new ones are made in the period",
  },
  priority: {
    "1": "1 — Critical / Highest priority",
    "2": "2 — Very high priority",
    "3": "3 — High priority",
    "4": "4 — Above standard",
    "5": "5 — Standard (default)",
    "6": "6 — Below standard",
    "7": "7 — Low priority",
    "8": "8 — Very low priority",
    "9": "9 — Lowest / Fill-in",
  },
  source_priority: { "1": "1, first choice", "2": "2, second choice", "3": "3, third choice" },
  strategy: {
    win: "Keep everything: their promises are never cut", gain: "May gain, never lose", redistribute: "Shared out again",
    fill: "Fill what is missing", lose: "Gives way to the others",
  },
  sort: { priority_date: "Priority, then earliest date", date: "Earliest date", qty_desc: "Largest quantity" },
  fallback: { next_period: "Use the next allocation", reject: "Confirm nothing more" },
  shifts_per_day: {
    "1": "1 shift / day (single shift)",
    "2": "2 shifts / day (double shift)",
    "3": "3 shifts / day (24-hour continuous)",
  },
};

export function enumOptionLabel(fieldName: string, value: unknown): string {
  const key = String(value);
  return FIELD_ENUM_LABEL[fieldName]?.[key] ?? ENUM_LABEL[key] ?? (/^[a-z][a-z_]+$/.test(key) ? key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, " ") : key);
}

/** Sentence-case label from a field name: `gr_processing_days` → "GR processing days". */
export function humanize(name: string): string {
  if (TITLE[name]) return TITLE[name];
  const words = name.split("_").map((w) => ACRONYM[w] ?? w);
  const out = words.join(" ");
  return out.charAt(0).toUpperCase() + out.slice(1);
}

export function unitLabel(unit: string | undefined, currency: string): string | null {
  switch (unit) {
    case "fraction": return "%";
    case "days": return "days";
    case "workdays": return "work days";
    case "hours": return "h";
    case "qty": return "units";
    case "kg": return "kg";
    case "m3": return "m³";
    case "money": return currency;
    case "money_per_unit": return `${currency}/unit`;
    case "money_per_hour": return `${currency}/h`;
    case "money_per_kg": return `${currency}/kg`;
    case "money_per_m3": return `${currency}/m³`;
    default: return null;
  }
}

/** Build a new object with schema defaults (required fields without a default get an empty value). */
export function defaults(schema: JsonSchema, defName: string, seed: Obj = {}): Obj {
  const def = schema.$defs?.[defName];
  if (!def) return { ...seed };
  const out: Obj = {};
  for (const [k, raw] of Object.entries(def.properties ?? {})) {
    if (k in seed) continue;
    const { node } = unwrap(schema, raw);
    if (raw.default !== undefined) out[k] = structuredClone(raw.default);
    else if (def.required?.includes(k)) {
      if (node.enum) out[k] = node.enum[0];
      else if (node.type === "number" || node.type === "integer") out[k] = node.minimum ?? 0;
      else if (node.type === "array") out[k] = [];
      else if (node.type === "boolean") out[k] = false;
      else if (node.type === "object" && node.properties && raw.$ref) out[k] = defaults(schema, raw.$ref.split("/").pop()!);
      else out[k] = "";
    }
  }
  return { ...out, ...seed };
}

export interface RefOption {
  id: string;
  label: string;
  name?: string;
  meta?: string;
}

export function refOptions(ds: Dataset | null, kind: string): RefOption[] {
  if (!ds) return [];
  if (kind === "family") {
    const fams = [...new Set((ds.products ?? []).map((p) => p.family).filter(Boolean) as string[])].sort();
    return fams.map((f) => ({ id: f, label: f, name: f, meta: "family" }));
  }
  if (kind === "region") {
    const regs = [...new Set((ds.locations ?? []).map((l) => l.region).filter(Boolean) as string[])].sort();
    return regs.map((r) => ({ id: r, label: r, name: r, meta: "region" }));
  }
  if (kind === "storage_type") {
    const seen = new Map<string, string>();
    for (const s of ds.storage_types ?? []) {
      if (s.id && !seen.has(s.id)) seen.set(s.id, s.name || s.id);
    }
    return [...seen.entries()].map(([id, name]) => ({ id, label: name !== id ? `${name} · ${id}` : id, name, meta: "zone" }));
  }
  if (kind === "bin") {
    return (ds.bins ?? []).map((b) => ({ id: b.id, label: `${b.id} · ${b.location}`, name: b.id, meta: b.location }));
  }
  if (kind === "uom") {
    const uoms = [...new Set(["EA", "kg", "L", "box", "case", "pallet", ...(ds.products ?? []).map((p) => p.base_uom).filter(Boolean) as string[]])];
    return uoms.map((u) => ({ id: u, label: u, name: u, meta: "unit" }));
  }
  const list =
    kind === "location" ? ds.locations : kind === "product" ? ds.products : kind === "resource" ? ds.resources
      : kind === "calendar" ? ds.calendars ?? [] : kind === "mrp_group" ? ds.mrp_groups ?? []
      : kind === "payment_terms" ? ds.payment_terms ?? [] : kind === "lane" ? ds.lanes ?? []
      : kind === "carrier" ? ds.carriers ?? [] : kind === "entity" ? ds.entities ?? [] : [];
  return (list ?? []).map((x) => {
    const o = x as { id: string; name?: string; type?: string; kind?: string; region?: string };
    const name = o.name && o.name !== o.id ? o.name : undefined;
    const meta = o.type || o.kind || o.region || undefined;
    return {
      id: o.id,
      label: name ? `${name} · ${o.id}` : o.id,
      name,
      meta,
    };
  });
}

/** Infer master-entity autocomplete source for plain string fields even without explicit schema x-ref. */
export function inferEntityKind(fieldName: string): string | null {
  const k = fieldName.toLowerCase();
  if (k === "product" || k === "component" || k === "planning_material" || k === "similar_product" || k === "like_product" || k === "substitute") return "product";
  if (k === "location" || k === "origin" || k === "destination" || k === "supplier" || k === "customer" || k === "plant" || k === "ship_from") return "location";
  if (k === "resource" || k === "machine") return "resource";
  if (k === "calendar" || k === "default_calendar") return "calendar";
  if (k === "lane") return "lane";
  if (k === "carrier") return "carrier";
  if (k === "family") return "family";
  if (k === "region") return "region";
  if (k === "storage_type") return "storage_type";
  if (k === "bin" || k === "from_bin" || k === "to_bin") return "bin";
  if (k === "uom") return "uom";
  if (k === "mrp_group") return "mrp_group";
  return null;
}

const SHOWN = 60;
/** Custom Swiss-editorial searchable combobox hydrated from live Master Data.
 *  Opens immediately on focus/click showing all available options and matches the app UI seamlessly. */
export function EntityAutocomplete({
  id,
  kind,
  value,
  onChange,
  placeholder,
  className = "input",
  nullable = false,
  strict = false,
  ariaLabel,
}: {
  id: string;
  kind: string;
  value: string;
  onChange: (v: string | null) => void;
  placeholder?: string;
  className?: string;
  nullable?: boolean;
  strict?: boolean;
  ariaLabel?: string;
}) {
  const ds = useStore((s) => s.dataset);
  const opts = useMemo(() => refOptions(ds, kind), [ds, kind]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(value);
  const [hi, setHi] = useState(-1);   // none until something is typed or an arrow pressed: passing through picks nothing
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setQuery(value);
  }, [value]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    return () => document.removeEventListener("mousedown", onDocDown);
  }, [open]);

  const matched = opts.find((o) => o.id === value);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    // When the field already holds an exact matched ID and the user clicks it, show all options so they can easily switch!
    if (!q || (matched && q === matched.id.toLowerCase())) return opts;
    return opts.filter(
      (o) =>
        o.id.toLowerCase().includes(q) ||
        (o.name ?? "").toLowerCase().includes(q) ||
        (o.meta ?? "").toLowerCase().includes(q),
    );
  }, [opts, query, matched]);

  useEffect(() => {
    if (!open) setHi(-1);
  }, [open]);
  useEffect(() => {
    if (open && hi >= 0) wrapRef.current?.querySelector(".entity-ac-opt.hi")?.scrollIntoView({ block: "nearest" });
  }, [open, hi]);

  const selectOption = (opt: RefOption) => {
    setQuery(opt.id);
    onChange(opt.id);
    setOpen(false);
  };

  const handleInputChange = (raw: string) => {
    setQuery(raw);
    setOpen(true);
    const t = raw.trim();
    setHi(t ? 0 : -1);
    if (!t) {
      onChange(nullable ? null : "");
      return;
    }
    const exact = opts.find((o) => o.id === t || o.id.toLowerCase() === t.toLowerCase() || o.label.toLowerCase() === t.toLowerCase());
    onChange(exact ? exact.id : t);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setHi((i) => Math.min(i < 0 ? Math.max(0, filtered.findIndex((o) => o.id === value)) : i + 1, Math.min(filtered.length, SHOWN) - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      setHi((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter" && open && filtered.length > 0) {
      e.preventDefault();
      if (hi < 0) setOpen(false);
      else selectOption(filtered[Math.min(hi, filtered.length - 1)]);
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };

  const listId = `ac-list-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

  return (
    <div className="entity-ac-wrap" ref={wrapRef}>
      <div className="entity-ac-box">
        <input
          id={id}
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && hi >= 0 ? `${listId}-${hi}` : undefined}
          className={`${className} entity-ac-input`}
          value={query}
          aria-label={ariaLabel}
          placeholder={placeholder ?? (opts.length ? `Pick ${kind.replace(/_/g, " ")} (${opts.length})…` : `Enter ${kind.replace(/_/g, " ")}…`)}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onChange={(e) => handleInputChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={() => setOpen(false)}
          autoComplete="off"
        />
        <button
          type="button"
          tabIndex={-1}
          className="entity-ac-caret"
          aria-label={`Toggle ${kind.replace(/_/g, " ")} options`}
          onMouseDown={(e) => {
            e.preventDefault();
            setOpen((v) => !v);
          }}
        >
          {open ? "▴" : "▾"}
        </button>
      </div>

      {open && (
        <div
          id={listId}
          role="listbox"
          className="entity-ac-menu"
          data-testid={`ac-menu-${kind}`}
        >
          {filtered.length === 0 ? (
            <div className="entity-ac-empty">
              {opts.length === 0
                ? `No ${kind.replace(/_/g, " ")}s defined yet`
                : `No match for “${query.trim()}”`}
            </div>
          ) : (
            filtered.slice(0, SHOWN).map((o, idx) => (
              <button
                key={o.id}
                id={`${listId}-${idx}`}
                type="button"
                role="option"
                aria-selected={o.id === value}
                className={`entity-ac-opt ${idx === hi ? "hi" : ""} ${o.id === value ? "sel" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  selectOption(o);
                }}
              >
                <span className="entity-ac-opt-main">
                  <span className="entity-ac-opt-name">{o.name ?? o.id}</span>
                  {o.name && <span className="entity-ac-opt-id mono">{o.id}</span>}
                </span>
                {o.meta && <span className="entity-ac-opt-meta">{o.meta}</span>}
              </button>
            ))
          )}
        </div>
      )}

      {matched && matched.name && !open && (
        <span className="entity-ac-hint" title={matched.label}>{matched.name}</span>
      )}
      {strict && value && !matched && opts.length > 0 && !open && (
        <span className="entity-ac-warn">not in Master Data</span>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
export function SchemaForm({ defName, value, onChange, errors = {}, path = "", hide = [], only, compact }: {
  defName: string; value: Obj; onChange: (next: Obj) => void; errors?: FieldErrors; path?: string;
  hide?: string[]; compact?: boolean;
  /** Show only these fields, in this order (a tab of a larger record). */
  only?: string[];
}) {
  const schema = useSchema();
  const ro = useReadOnly();
  if (!schema) return <div className="faint small">Loading form…</div>;
  const def = schema.$defs[defName];
  if (!def) return <div className="faint">Unknown object type {defName}</div>;
  const props = def.properties ?? {};
  const entries = only ? only.filter((k) => k in props).map((k) => [k, props[k]] as const) : Object.entries(props);
  return (
    <fieldset className={compact ? "form compact edits-form" : "form edits-form"} disabled={ro} title={ro ? "View only: you are a viewer of this company" : undefined}>
      {entries.filter(([k]) => !hide.includes(k)).map(([key, raw]) => (
        <FieldFor key={key} schema={schema} name={key} raw={raw} required={!!def.required?.includes(key)}
          value={shownValue(raw, value, key)} errors={errors} path={path ? `${path}.${key}` : key}
          onChange={(v) => onChange(withValue(raw, value, key, v))} />
      ))}
    </fieldset>
  );
}

/** Clean (i) info icon with click/Esc popover showing plain-English definition, allowed range, and fixed options. */
export function FieldInfoTip({ name, title, description, node, currency }: {
  name: string; title: string; description?: string; node: JsonSchemaNode; currency?: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const isPct = node["x-unit"] === "fraction";
  const fmtBound = (n: number) => (isPct ? `${+(n * 100).toFixed(4)}%` : String(n));
  const lo = node.minimum ?? node.exclusiveMinimum;
  const hi = node.maximum ?? node.exclusiveMaximum;
  const rangeText =
    lo !== undefined || hi !== undefined
      ? `Allowed range: ${lo !== undefined ? fmtBound(lo) : "−∞"} to ${hi !== undefined ? fmtBound(hi) : "∞"}${
          !isPct && currency && unitLabel(node["x-unit"], currency) ? ` ${unitLabel(node["x-unit"], currency)}` : ""
        }`
      : null;

  const hasEnums = Array.isArray(node.enum) && node.enum.length > 0;
  if (!description && !rangeText && !hasEnums) return null;

  return (
    <span className="field-info-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`field-info-btn ${open ? "on" : ""}`}
        aria-label={`Info about ${title}`}
        aria-expanded={open}
        title={description ?? `Info about ${title}`}
        data-testid={`info-tip-${name}`}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        i
      </button>
      {open && (
        <div className="field-info-pop" role="dialog" aria-label={`${title} help`} data-testid={`info-pop-${name}`}>
          <div className="field-info-pop-head">
            <b>{title}</b>
            <button type="button" className="field-info-close" aria-label="Close info" onClick={() => setOpen(false)}>×</button>
          </div>
          {description && <p className="field-info-pop-body">{description}</p>}
          {rangeText && <div className="field-info-meta">{rangeText}</div>}
          {hasEnums && (
            <div className="field-info-opts">
              <div className="field-info-meta">Allowed choices (locked dropdown):</div>
              <ul>
                {node.enum!.map((opt) => (
                  <li key={String(opt)}>
                    <b>{String(opt)}</b>{enumOptionLabel(name, opt) !== String(opt) ? ` — ${enumOptionLabel(name, opt).replace(new RegExp(`^${String(opt)}\\s*[—–-]\\s*`), "")}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </span>
  );
}

function FieldFor({ schema, name, raw, required, value, onChange, errors, path }: {
  schema: JsonSchema; name: string; raw: JsonSchemaNode; required: boolean; value: unknown;
  onChange: (v: unknown) => void; errors: FieldErrors; path: string;
}) {
  const currency = useStore((s) => s.dataset?.settings.currency ?? "INR");
  const { node, nullable } = unwrap(schema, raw);
  const title = raw.title || humanize(name);
  const err = errors[path];
  const help = raw.description || node.description;

  // nested object → fieldset
  if (node.type === "object" && node.properties) {
    const defName = (raw.$ref ?? raw.anyOf?.find((a) => a.$ref)?.$ref ?? "").split("/").pop()!;
    const obj = (value as Obj | null | undefined) ?? (nullable ? null : defaults(schema, defName));
    return (
      <div className="fieldset">
        <div className="legend field-label-wrap">
          <span>{title}</span>
          <FieldInfoTip name={name} title={title} description={help} node={node} currency={currency} />
        </div>
        {obj === null ? (
          <button className="btn sm" onClick={() => onChange(defaults(schema, defName))}>+ Add {title.toLowerCase()}</button>
        ) : (
          <SchemaForm defName={defName} value={obj as Obj} onChange={onChange} errors={errors} path={path} />
        )}
      </div>
    );
  }
  // list of enum values → a checkbox set
  const itemNode = node.type === "array" && node.items ? deref(schema, node.items) : null;
  if (itemNode?.enum) {
    const list = (value as (string | number)[] | null | undefined) ?? [];
    return (
      <div className="field">
        <label className="field-label-wrap">
          <span>{title}{required && <span className="req">*</span>}</span>
          <FieldInfoTip name={name} title={title} description={help} node={itemNode} currency={currency} />
        </label>
        <div className="chips" role="group" aria-label={title}>
          {itemNode.enum.map((opt) => (
            <label key={String(opt)} className="chip" style={{ cursor: "pointer" }}>
              <input type="checkbox" checked={list.includes(opt)}
                onChange={(e) => onChange(itemNode.enum!.filter((x) => (x === opt ? e.target.checked : list.includes(x))))} />
              {typeof opt === "number" ? opt : enumOptionLabel(name, opt)}
            </label>
          ))}
        </div>
        {err && <div className="err">{err}</div>}
      </div>
    );
  }
  // list of nested objects → repeatable cards
  if (node.type === "array" && node.items && (node.items.$ref || node.items.properties)) {
    const itemDef = (node.items.$ref ?? "").split("/").pop()!;
    const list = (value as Obj[] | undefined) ?? [];
    return (
      <div className="fieldset">
        <div className="row">
          <div className="legend field-label-wrap">
            <span>{title} <span className="faint">({list.length})</span></span>
            <FieldInfoTip name={name} title={title} description={help} node={node} currency={currency} />
          </div>
          <span className="spacer" />
          <button className="btn sm" onClick={() => onChange([...list, defaults(schema, itemDef)])}>+ Add</button>
        </div>
        {err && <div className="err small">{err}</div>}
        {list.map((item, i) => (
          <div key={i} className="panel" style={{ margin: "8px 0", padding: "4px 10px 6px", boxShadow: "none" }}>
            <div className="row small faint" style={{ paddingTop: 4 }}>
              #{i + 1}
              <span className="spacer" />
              <button className="btn ghost sm" disabled={i === 0} title="Move up"
                onClick={() => { const n = [...list]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; onChange(n); }}>↑</button>
              <button className="btn ghost sm danger" onClick={() => onChange(list.filter((_, j) => j !== i))}>Remove</button>
            </div>
            <SchemaForm defName={itemDef} value={item} errors={errors} path={`${path}.${i}`}
              onChange={(v) => onChange(list.map((x, j) => (j === i ? v : x)))} />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="field">
      <label htmlFor={path} className="field-label-wrap">
        <span>{title}{required && <span className="req">*</span>}</span>
        <FieldInfoTip name={name} title={title} description={help} node={node} currency={currency} />
      </label>
      <div>
        <Widget id={path} name={name} node={node} nullable={nullable} value={value} required={required}
          onChange={onChange} currency={currency} invalid={!!err} />
      </div>
      {err && <div className="err">{err}</div>}
    </div>
  );
}

function Widget({ id, name, node, nullable, value, onChange, currency, invalid, required = false }: {
  id: string; name: string; node: JsonSchemaNode; nullable: boolean; value: unknown;
  onChange: (v: unknown) => void; currency: string; invalid: boolean; required?: boolean;
}): ReactNode {
  const ds = useStore((s) => s.dataset);
  const cls = `input ${invalid ? "invalid" : ""}`;

  if (node.enum) {
    const isNumericEnum = node.type === "integer" || node.type === "number" || node.enum.every((v) => typeof v === "number");
    const strVal = value === null || value === undefined ? "" : String(value);
    return (
      <select
        id={id}
        className="select"
        value={strVal}
        data-testid={`select-${name}`}
        onChange={(e) => {
          const rawVal = e.target.value;
          if (rawVal === "") {
            onChange(nullable ? null : undefined);
          } else {
            onChange(isNumericEnum ? Number(rawVal) : rawVal);
          }
        }}
      >
        {(nullable || strVal === "") && <option value="">Not set</option>}
        {node.enum.map((v) => (
          <option key={String(v)} value={String(v)}>
            {enumOptionLabel(name === "priority" && node.default === 1 ? "source_priority" : name, v)}
          </option>
        ))}
      </select>
    );
  }
  if (node["x-ref"] && node.type === "array") {
    return <RefMulti id={id} options={refOptions(ds, node["x-ref"])} value={(value as string[] | null) ?? []}
      onChange={(v) => onChange(v.length ? v : nullable ? null : [])} />;
  }
  if (node["x-ref"]) {
    const v = (value as string | null | undefined) ?? "";
    return (
      <EntityAutocomplete
        id={id}
        kind={node["x-ref"]}
        value={v}
        nullable={nullable}
        strict
        className={`input ${invalid ? "invalid" : ""}`}
        onChange={(next) => onChange(next)}
      />
    );
  }
  if (node.type === "boolean") {
    return <input id={id} type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} style={{ marginTop: 9 }} />;
  }
  if (node.type === "number" || node.type === "integer") {
    return <NumberInput id={id} node={node} nullable={nullable} value={value as number | null | undefined}
      onChange={onChange} unit={unitLabel(node["x-unit"], currency)} integer={node.type === "integer"}
      invalid={invalid} />;
  }
  if (node.type === "array" && node.items?.type === "integer" && name === "workdays") {
    return <Weekdays value={(value as number[]) ?? []} onChange={onChange} />;
  }
  if (node.type === "array" && node.items?.format === "date") {
    return <DateList value={(value as string[]) ?? []} onChange={onChange} />;
  }
  if (node.type === "array" && (node.items?.type === "integer" || node.items?.type === "number")) {
    return <NumberList id={id} cls={cls} value={(value as number[]) ?? []} onChange={onChange} />;
  }
  if (node.type === "array" && node.items?.type === "string") {
    return <TextList id={id} cls={cls} value={(value as string[]) ?? []} onChange={onChange} />;
  }
  if (node.type === "object" && node.additionalProperties) {
    return <KeyValue value={(value as Record<string, number>) ?? {}} onChange={onChange} />;
  }
  if (node.format === "date") {
    return <input id={id} type="date" className={cls} value={(value as string) ?? ""}
      onChange={(e) => onChange(e.target.value || (nullable ? null : ""))} />;
  }
  if (node["x-multiline"]) {
    return <textarea id={id} className={cls} rows={3} value={(value as string) ?? ""}
      onChange={(e) => onChange(e.target.value === "" && nullable ? null : e.target.value)} />;
  }
  if (name === "id" && required) return <IdInput id={id} cls={cls} value={(value as string) ?? ""} onChange={onChange} />;
  const inferred = inferEntityKind(name);
  if (inferred) {
    return (
      <EntityAutocomplete
        id={id}
        kind={inferred}
        value={(value as string) ?? ""}
        nullable={nullable}
        className={cls}
        onChange={(next) => onChange(next)}
      />
    );
  }
  return <input id={id} className={cls} value={(value as string) ?? ""}
    onChange={(e) => onChange(e.target.value === "" && nullable ? null : e.target.value)} />;
}

/** A record's id: kept as typed until the field is left, and never saved empty (QA: an empty id was saved and
 *  stopped planning). Leaving it empty puts the id back and says why. */
function IdInput({ id, cls, value, onChange }: { id: string; cls: string; value: string; onChange: (v: unknown) => void }) {
  const [text, setText] = useState(value);
  const [why, setWhy] = useState<string | null>(null);
  useEffect(() => setText(value), [value]);
  const commit = () => {
    const t = text.trim();
    if (!t) { setText(value); setWhy("An id is required: it was put back."); return; }
    setWhy(null);
    if (t !== value) onChange(t);
    else setText(value);
  };
  return <>
    <input id={id} className={`${cls} ${why ? "invalid" : ""}`} value={text} aria-required="true" aria-invalid={!!why}
      onChange={(e) => { setText(e.target.value); if (e.target.value.trim()) setWhy(null); }} onBlur={commit}
      onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
    {why && <div className="err" role="alert">{why}</div>}
  </>;
}

/** A list of names typed as "a, b, c", kept as typed until the field is left. */
function TextList({ id, cls, value, onChange }: { id: string; cls: string; value: string[]; onChange: (v: unknown) => void }) {
  const [text, setText] = useState(value.join(", "));
  const saved = value.join(", ");
  useEffect(() => setText(saved), [saved]);
  const commit = () => {
    const next = [...new Set(text.split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean))];
    if (next.join(", ") !== saved) onChange(next);
    else setText(saved);
  };
  return <input id={id} className={cls} value={text} placeholder="none" onChange={(e) => setText(e.target.value)}
    onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />;
}

/** A list of numbers typed as "7, 21, 35", kept as typed until the field is left. */
function NumberList({ id, cls, value, onChange }: { id: string; cls: string; value: number[]; onChange: (v: unknown) => void }) {
  const [text, setText] = useState(value.join(", "));
  useEffect(() => setText(value.join(", ")), [value]);
  const commit = () => {
    const nums = text.split(/[,;\s]+/).filter(Boolean).map(Number);
    if (nums.every(Number.isFinite)) onChange(nums);
    else setText(value.join(", "));
  };
  return <input id={id} className={cls} value={text} inputMode="numeric" placeholder="none"
    onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />;
}

function NumberInput({ id, node, nullable, value, onChange, unit, integer, invalid }: {
  id: string; node: JsonSchemaNode; nullable: boolean; value: number | null | undefined;
  onChange: (v: unknown) => void; unit: string | null; integer: boolean; invalid: boolean;
}) {
  const isPct = node["x-unit"] === "fraction";
  const shown = (v: number | null | undefined) =>
    v === null || v === undefined ? "" : isPct ? String(+(v * 100).toFixed(6)) : String(v);
  const [text, setText] = useState(shown(value));
  // re-sync when the stored value changes from outside (undo, another editor)
  useEffect(() => setText(shown(value)), [value, isPct]);
  const lo = node.minimum ?? node.exclusiveMinimum;
  const hi = node.maximum ?? node.exclusiveMaximum;
  // a fraction is typed and shown as a percentage, so its limits are said as percentages too (QA: "0 … 1" next to
  // a WACC of 13 % read as if 13 were out of range)
  const pct = (x: number) => +(x * 100).toFixed(6);
  const allowed = lo !== undefined || hi !== undefined
    ? `Allowed: ${lo === undefined ? "−∞" : isPct ? pct(lo) : lo} … ${hi === undefined ? "∞" : isPct ? pct(hi) : hi}${isPct ? " %" : ""}`
    : undefined;
  const outside = (v: number) =>
    (node.minimum !== undefined && v < node.minimum) || (node.exclusiveMinimum !== undefined && v <= node.exclusiveMinimum)
    || (node.maximum !== undefined && v > node.maximum) || (node.exclusiveMaximum !== undefined && v >= node.exclusiveMaximum);
  const [why, setWhy] = useState<string | null>(null);
  const commit = (t: string) => {
    if (t.trim() === "") { setWhy(null); return onChange(nullable ? null : undefined); }
    const n = Number(t);
    if (!Number.isFinite(n)) { setText(shown(value)); return; }
    const v = isPct ? n / 100 : integer ? Math.round(n) : n;
    // QA: a value outside its allowed range is not saved; the field goes back to the value it had and says why
    if (outside(v)) { setText(shown(value)); setWhy(`${t.trim()} is outside the range. ${allowed}.`); return; }
    setWhy(null);
    onChange(v);
  };
  const n = Number(text);
  const outOfRange = text !== "" && Number.isFinite(n) && outside(isPct ? n / 100 : n);
  return (
    <div className={`input-wrap ${unit ? "has-unit" : ""}`}>
      <input id={id} className={`input num ${invalid || outOfRange || why ? "invalid" : ""}`} inputMode="decimal" value={text}
        placeholder={nullable ? "—" : ""} onChange={(e) => setText(e.target.value)} onBlur={(e) => commit(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && commit((e.target as HTMLInputElement).value)}
        aria-invalid={!!why || outOfRange} title={allowed} />
      {unit && <span className="unit">{unit}</span>}
      {why && <div className="err" role="alert">{why}</div>}
    </div>
  );
}

const WD = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
function Weekdays({ value, onChange }: { value: number[]; onChange: (v: unknown) => void }) {
  return (
    <div className="toggle-days">
      {WD.map((d, i) => (
        <button key={d} type="button" className={value.includes(i) ? "on" : ""} aria-pressed={value.includes(i)}
          onClick={() => onChange(value.includes(i) ? value.filter((x) => x !== i) : [...value, i].sort())}>{d}</button>
      ))}
    </div>
  );
}

function DateList({ value, onChange }: { value: string[]; onChange: (v: unknown) => void }) {
  const [d, setD] = useState("");
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="chips">
        {value.map((x) => (
          <span key={x} className="chip">{x}<button aria-label={`Remove ${x}`} onClick={() => onChange(value.filter((y) => y !== x))}>×</button></span>
        ))}
        {!value.length && <span className="faint small">None</span>}
      </div>
      <div className="row">
        <input type="date" className="input" value={d} onChange={(e) => setD(e.target.value)} style={{ maxWidth: 180 }} />
        <button className="btn sm" disabled={!d || value.includes(d)} onClick={() => { onChange([...value, d].sort()); setD(""); }}>Add</button>
      </div>
    </div>
  );
}

function KeyValue({ value, onChange }: { value: Record<string, number>; onChange: (v: unknown) => void }) {
  const [k, setK] = useState("");
  const [v, setV] = useState("");
  return (
    <div className="stack" style={{ gap: 6 }}>
      {Object.entries(value).map(([key, val]) => (
        <div key={key} className="row">
          <code style={{ width: 50 }}>{key}</code>
          <input className="input num" defaultValue={val} style={{ maxWidth: 140 }}
            onBlur={(e) => Number(e.target.value) > 0 && onChange({ ...value, [key]: Number(e.target.value) })} />
          <button className="btn ghost sm danger" onClick={() => { const n = { ...value }; delete n[key]; onChange(n); }}>Remove</button>
        </div>
      ))}
      <div className="row">
        <input className="input" placeholder="USD" value={k} onChange={(e) => setK(e.target.value.toUpperCase())} style={{ width: 70 }} maxLength={3} />
        <input className="input num" placeholder="rate" value={v} onChange={(e) => setV(e.target.value)} style={{ maxWidth: 140 }} />
        <button className="btn sm" disabled={k.length !== 3 || !(Number(v) > 0)}
          onClick={() => { onChange({ ...value, [k]: Number(v) }); setK(""); setV(""); }}>Add</button>
      </div>
    </div>
  );
}

function RefMulti({ id, options, value, onChange }: {
  id: string; options: { id: string; label: string }[]; value: string[]; onChange: (v: string[]) => void;
}) {
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="chips">
        {value.map((x) => (
          <span key={x} className="chip">{x}<button aria-label={`Remove ${x}`} onClick={() => onChange(value.filter((y) => y !== x))}>×</button></span>
        ))}
        {!value.length && <span className="faint small">All</span>}
      </div>
      <select id={id} className="select" value="" onChange={(e) => e.target.value && onChange([...value, e.target.value])}>
        <option value="">Add…</option>
        {options.filter((o) => !value.includes(o.id)).map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
    </div>
  );
}
