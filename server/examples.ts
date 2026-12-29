import fs from "node:fs";
import path from "node:path";
import type { CaseInfo, Dataset, ExampleInfo, ForecastModels, ScenarioInfo, ScheduleCatalogue } from "./types.ts";
import { DATASET_SCHEMA_DEFS } from "./schema_defs.ts";
import { INDUSTRY_PACKS, INDUSTRY_PACK_MAP } from "./industryPacks.ts";

const EXAMPLES_DIR = path.resolve(process.cwd(), "scp", "examples");

const CASE_LABEL = "Example case (fictional, not real company data)";

export const CASES: Record<string, CaseInfo> = {
  chennai_port_pumps: {
    example: "chennai_port_pumps",
    company_name: "Example case: Coromandel Pumps, Chennai (fictional)",
    title: "DMSC case: a Chennai pump maker and the north-east monsoon",
    label: CASE_LABEL,
    brief:
      "Coromandel Pumps (invented for this case) assembles farm pumps and export pumps at Sriperumbudur. " +
      "Farm pumps go to Tamil Nadu dealers by truck; export pumps leave through the Chennai port yard for " +
      "Jebel Ali and Singapore, and the mechanical seals in every pump arrive from overseas through the " +
      "same port. In the north-east monsoon (October to December) heavy rain and swell slow the port: " +
      "here, six more days through the port yard and ten more on imported seals.",
    questions: [
      "How many points of on-time service does the monsoon cost, and which customers lose them?",
      "Does a third shift on the assembly line buy that service back? Why, or why not?",
      "What would you change before October: more seals in stock, an earlier export cut-off, a second seal supplier? Try it in the data and compare again.",
    ],
    scenarios: [
      { label: "Baseline", chips: [], dataset: null, version: null },
      {
        label: "Monsoon at the port",
        chips: [
          { kind: "lane_delay", days: 6, location: "PORT-MAA" },
          { kind: "lead_time", days: 10, supplier: "SUP-SEAL-IMPORT" },
        ],
        dataset: null,
        version: null,
      },
      {
        label: "Monsoon + third shift",
        chips: [
          { kind: "lane_delay", days: 6, location: "PORT-MAA" },
          { kind: "lead_time", days: 10, supplier: "SUP-SEAL-IMPORT" },
          { kind: "add_shift", resource: "ASM-LINE" },
        ],
        dataset: null,
        version: null,
      },
    ],
  },
};

const FILE_INDUSTRY: Record<string, { industry: string; tagline: string; highlights: string[] }> = {
  kitchenware_network: {
    industry: "Kitchenware",
    tagline: "One plant, regional warehouses and distributors, with a year of weekly sales.",
    highlights: [],
  },
  chennai_port_pumps: {
    industry: "Pumps",
    tagline: "Farm and export pumps. Imported seals and exports share one port, which the monsoon slows.",
    highlights: [],
  },
  single_product_plant: {
    industry: "Drinks",
    tagline: "The smallest example: one drink, one plant. Good for following every number by hand.",
    highlights: [],
  },
};

export function listExamples(): (ExampleInfo & { industry?: string; tagline?: string; highlights?: string[] })[] {
  const fromFiles = fs.existsSync(EXAMPLES_DIR)
    ? fs
        .readdirSync(EXAMPLES_DIR)
        .filter((f) => f.endsWith(".json"))
        .sort()
        .map((file) => {
          const name = file.replace(/\.json$/, "");
          const raw = JSON.parse(fs.readFileSync(path.join(EXAMPLES_DIR, file), "utf-8")) as Dataset;
          const c = CASES[name];
          const meta = FILE_INDUSTRY[name];
          return {
            name,
            title: raw.settings?.company_name || name,
            locations: raw.locations?.length ?? 0,
            products: raw.products?.length ?? 0,
            case: Boolean(c),
            label: c?.label ?? "",
            brief: c?.brief ?? meta?.tagline ?? "",
            industry: meta?.industry ?? "Manufacturing",
            tagline: meta?.tagline ?? "",
            highlights: meta?.highlights ?? [],
          };
        })
    : [];

  const fromPacks = INDUSTRY_PACKS.map((p) => {
    const ds = p.build();
    return {
      name: p.name,
      title: ds.settings?.company_name || p.name,
      locations: ds.locations?.length ?? 0,
      products: ds.products?.length ?? 0,
      case: false,
      label: p.industry,
      brief: p.tagline,
      industry: p.industry,
      tagline: p.tagline,
      highlights: p.highlights,
    };
  });

  return [...fromFiles, ...fromPacks];
}

export function getExample(name: string): Dataset | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) return null;
  const pack = INDUSTRY_PACK_MAP.get(name);
  if (pack) return normalizeDataset(pack.build());
  const filePath = path.join(EXAMPLES_DIR, `${name}.json`);
  if (!fs.existsSync(filePath)) return null;
  const raw = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Dataset;
  return normalizeDataset(raw);
}

/** An example as if it were kept today: every date moves by the same whole number of weeks, so the plan starts this week
 *  and the weekdays, gaps and lead times stay as they were made. */
export function datedNow(ds: Dataset, today = new Date().toISOString().slice(0, 10)): Dataset {
  const DAY = 86_400_000, at = (iso: string) => Date.parse(iso.slice(0, 10) + "T00:00:00Z");
  const weeks = Math.floor((at(today) - at(ds.settings.planning_start)) / (7 * DAY));
  if (!Number.isFinite(weeks) || weeks === 0) return ds;
  const months = Math.round((weeks * 7) / 30.4375) || 0;
  const shiftMonth = (v: string): string => {
    const m = /^(\d{4})-(\d{2})(-\d{2})?($|T)/.exec(v);
    if (!m) return v;
    const total = Number(m[1]) * 12 + (Number(m[2]) - 1) + months;
    const y = Math.floor(total / 12), mo = total - y * 12 + 1;
    const prefix = m[1].length + 1 + m[2].length + (m[3]?.length ?? 0);
    return `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}${m[3] ? "-01" : ""}${v.slice(prefix)}`;
  };
  const move = (v: unknown, key = "", parent = ""): unknown => {
    if (typeof v === "string") {
      if (parent === "budgets" && key === "month") return shiftMonth(v);
      return /^\d{4}-\d{2}-\d{2}($|T)/.test(v) && !Number.isNaN(at(v)) ? new Date(at(v) + weeks * 7 * DAY).toISOString().slice(0, 10) + v.slice(10) : v;
    }
    if (Array.isArray(v)) return v.map((x) => move(x, key, parent));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, move(x, k, key)]));
    return v;
  };
  return move(ds) as Dataset;
}

/** Ensure optional collections exist as arrays so UI components never trip over undefined collections. */
export function normalizeDataset(raw: Partial<Dataset>): Dataset {
  const s = (raw.settings ?? {}) as Partial<Dataset["settings"]>;
  return {
    schema_version: raw.schema_version ?? "1",
    settings: {
      company_name: s.company_name ?? "My company",
      company_address: s.company_address ?? "",
      company_tax_id: s.company_tax_id ?? "",
      company_region: s.company_region ?? "",
      currency: s.currency ?? "INR",
      planning_start: s.planning_start ?? new Date().toISOString().slice(0, 10),
      horizon_days: s.horizon_days ?? 182,
      bucket: s.bucket ?? "week",
      week_start: s.week_start ?? 0,
      fx_rates: s.fx_rates ?? {},
      wacc: s.wacc ?? 0.12,
      holding_spread: s.holding_spread ?? 0.08,
      default_service_level: s.default_service_level ?? 0.95,
      default_calendar: s.default_calendar ?? "CAL-5D",
      capacity_constrained: s.capacity_constrained ?? false,
      default_lot_policy: s.default_lot_policy ?? "POQ",
      default_lot_periods: s.default_lot_periods ?? 1,
      capacity_overtime: s.capacity_overtime ?? false,
      run_reserve_days: s.run_reserve_days ?? 1,
      working_day_fences: s.working_day_fences ?? false,
      rescheduling_horizon_days: s.rescheduling_horizon_days ?? 10,
      reschedule_out_tolerance_days: s.reschedule_out_tolerance_days ?? 3,
      ...s,
    } as Dataset["settings"],
    calendars: raw.calendars ?? [],
    locations: raw.locations ?? [],
    products: raw.products ?? [],
    resources: raw.resources ?? [],
    production_sources: raw.production_sources ?? [],
    purchasing_sources: raw.purchasing_sources ?? [],
    lanes: raw.lanes ?? [],
    demand: raw.demand ?? [],
    receipts: raw.receipts ?? [],
    history: raw.history ?? [],
    events: raw.events ?? [],
    npi: raw.npi ?? [],
    overrides: raw.overrides ?? [],
    allocations: raw.allocations ?? [],
    confirmations: raw.confirmations ?? [],
    movements: raw.movements ?? [],
    closed_orders: raw.closed_orders ?? [],
    accuracy: raw.accuracy ?? [],
    purchase_orders: raw.purchase_orders ?? [],
    sales_orders: raw.sales_orders ?? [],
    quotations: raw.quotations ?? [],
    deliveries: raw.deliveries ?? [],
    invoices: raw.invoices ?? [],
    returns: raw.returns ?? [],
    supplier_invoices: raw.supplier_invoices ?? [],
    contracts: raw.contracts ?? [],
    supplier_returns: raw.supplier_returns ?? [],
    customer_prices: raw.customer_prices ?? [],
    batches: raw.batches ?? [],
    inventory_docs: raw.inventory_docs ?? [],
    changeovers: raw.changeovers ?? [],
    mrp_groups: raw.mrp_groups ?? [],
    bins: raw.bins ?? [],
    storage_types: raw.storage_types ?? [],
    putaway_rules: raw.putaway_rules ?? [],
    warehouse_tasks: raw.warehouse_tasks ?? [],
    waves: raw.waves ?? [],
    carriers: raw.carriers ?? [],
    freight_orders: raw.freight_orders ?? [],
    third_party_orders: raw.third_party_orders ?? [],
    challans: raw.challans ?? [],
    intercompany_invoices: raw.intercompany_invoices ?? [],
    transfer_prices: raw.transfer_prices ?? [],
    ...raw,
    location_products: (() => {
      const fgIds = new Set((raw.products ?? []).filter((p) => p.type === "FG").map((p) => p.id));
      const madeAt = new Set((raw.production_sources ?? []).map((ps) => `${ps.location}|${ps.product}`));
      return (raw.location_products ?? []).map((lp) => {
        if (lp.advanced_planning !== undefined) return lp;
        const isMadeFg = fgIds.has(lp.product) && madeAt.has(`${lp.location}|${lp.product}`);
        return isMadeFg ? { ...lp, advanced_planning: true } : lp;
      });
    })(),
  } as Dataset;
}

export const FORECAST_MODELS: ForecastModels = {
  models: [
    { id: "naive", label: "Naive (last period)", family: "baseline", description: "Repeats the last observed period." },
    { id: "seasonal_naive", label: "Seasonal naive", family: "baseline", description: "Repeats the same period from the previous seasonal cycle." },
    { id: "moving_average", label: "Moving average (4-period)", family: "smoothing", description: "Average of the most recent four periods." },
    { id: "ses", label: "Simple exponential smoothing", family: "smoothing", description: "Exponentially weighted moving average with optimal alpha." },
    { id: "holt_damped", label: "Holt damped trend", family: "trend", description: "Level and damped trend smoothing for sustained growth/decay." },
    { id: "theta", label: "Theta method (M3/M4)", family: "statistical", description: "Decomposes series into linear drift plus high-curvature SES (M3/M4 benchmark winner)." },
    { id: "sarima", label: "Seasonal AR / SARIMA", family: "statistical", description: "First-differenced autoregressive seasonal model over lags 1, 2, 3 and seasonal cycle." },
    { id: "holt_winters", label: "Holt-Winters additive", family: "seasonal", description: "Additive level, trend, and seasonal exponential smoothing." },
    { id: "hw_mult", label: "Holt-Winters multiplicative", family: "seasonal", description: "Proportional amplitude seasonality where peaks scale with demand level." },
    { id: "stl_ets", label: "STL decomposition + ETS", family: "seasonal", description: "Robust Loess-style seasonal-trend decomposition paired with damped ETS." },
    { id: "regression", label: "Causal harmonic regression", family: "causal", description: "Ridge-regularized OLS combining trend, Fourier harmonics, and promo indicators." },
    { id: "croston", label: "Croston (intermittent)", family: "intermittent", description: "Separates inter-demand arrival interval from non-zero order size." },
    { id: "sba", label: "Croston-SBA (unbiased)", family: "intermittent", description: "Syntetos-Boylan bias-corrected intermittent demand estimator." },
    { id: "tsb", label: "TSB (obsolescence)", family: "intermittent", description: "Teunter-Syntetos-Babai model tracking demand occurrence probability directly." },
    { id: "gbdt_ml", label: "Gradient Boosted Trees (GBDT ML)", family: "ml", description: "XGBoost/LightGBM-style stagewise regularized CART ensemble on 11 lag, rolling, calendar, and promo features with split-gain explainability." },
    { id: "rf_ml", label: "Random Forest Regressor (ML)", family: "ml", description: "24 bagged feature-subsampled CART trees capturing nonlinear interactions resistant to outliers." },
    { id: "ridge_lag_ml", label: "Ridge Lag Autoregressive (ML)", family: "ml", description: "Standardized L2-regularized ML regression across multi-horizon lags, rolling volatility, momentum, and seasonality." },
    { id: "combination", label: "Average of the smoothing models", family: "ensemble", description: "Plain average of simple smoothing, damped trend and Holt-Winters." },
    { id: "stack_meta", label: "CV-Stacked Meta-Ensemble (ML + Stat)", family: "ensemble", description: "Simplex-projected out-of-sample Ridge meta-learner combining top ML and statistical models." },
  ],
  foundation: {
    enabled: false,
    available: false,
    model: "TimesFM",
    license: "Apache-2.0",
    detail: "19-model Statistical + Machine Learning (GBDT, Random Forest, Ridge Lag, SARIMA, Theta, STL-ETS, CV-Stacked Meta) active in Node.js runtime",
  },
};

export const SCHEDULE_CATALOGUE: ScheduleCatalogue = {
  heuristics: [
    { id: "plan", name: "As planned", what: "What is wanted first goes first, never before its parts are there.", good_for: "The dates the plan, Home and Promise dates show.", sap: "" },
    { id: "edd", name: "Earliest due date", what: "Run jobs in order of their plan due date.", good_for: "Protects delivery dates first.", sap: "EDD" },
    { id: "spt", name: "Shortest job first", what: "Run shorter jobs before longer ones.", good_for: "Reduces average wait and work in progress.", sap: "SPT" },
    { id: "slack", name: "Least slack", what: "Prioritise jobs with the least buffer before due date.", good_for: "Balances urgency and run duration.", sap: "SLACK" },
    { id: "cr", name: "Critical ratio", what: "The one with least time left for the work left goes first.", good_for: "Catching up when several jobs are behind.", sap: "CR" },
    { id: "campaign", name: "Campaign by setup group", what: "Group similar products to reduce changeovers.", good_for: "Minimises changeover hours on bottleneck lines.", sap: "SETUP" },
    { id: "backward", name: "Backward (just in time)", what: "Start each job as late as it can and still be on time.", good_for: "Keeps stock low when there are hours to spare.", sap: "BACKWARD" },
  ],
  profiles: [
    {
      id: "balanced",
      name: "Balanced",
      what: "Weighs late delivery four times as heavily as changeover time.",
      settings: { tardiness_weight: 4, setup_weight: 1, earliness_weight: 0.1, makespan_weight: 0.2 },
    },
    {
      id: "due_dates",
      name: "Protect due dates",
      what: "Minimises late orders even if extra changeovers are needed.",
      settings: { tardiness_weight: 10, setup_weight: 0.5, earliness_weight: 0, makespan_weight: 0.1 },
    },
    {
      id: "fewest_changeovers",
      name: "Fewest changeovers",
      what: "Campaigns products together to keep lines running.",
      settings: { tardiness_weight: 1, setup_weight: 5, earliness_weight: 0, makespan_weight: 0.2 },
    },
  ],
};

export const SCENARIO_EXAMPLES: Record<string, string> = {
  "s1-coffee": "single_product_plant",
  "s2-network": "kitchenware_network",
  "s3-monsoon": "chennai_port_pumps",
};

export const SCENARIOS: ScenarioInfo[] = [
  {
    id: "s1-coffee",
    title: "S1 · Single-plant MRP & BOM explosion",
    company: "Single-product bottler (fictional)",
    story: "Checks stock netting, fixed lot sizing, safety stock, scheduling, and finance reconciliation.",
    proves: ["Netting against on-hand stock", "BOM explosion to raw materials", "MEIO buffer & finance reconciliation"],
    stages: ["network", "readiness", "inventory", "plan", "schedule", "promise", "finance"],
    found: [],
    generated: false,
  },
  {
    id: "s2-network",
    title: "S2 · Multi-echelon kitchenware network",
    company: "Kaveri Kitchenware Pvt Ltd (fictional)",
    story: "Checks demand forecasting, DRP transfers across plants, DCs, stores, S&OP, purchasing, and finance reconciliation.",
    proves: ["Multi-echelon DRP transfers", "Forecast & S&OP capacity plan", "Finance reconciliation & control tower"],
    stages: ["network", "readiness", "demand", "inventory", "sop", "plan", "promise", "finance", "tower"],
    found: [],
    generated: false,
  },
  {
    id: "s3-monsoon",
    title: "S3 · Chennai pump maker (disruption & what-if)",
    company: "Coromandel Pumps, Chennai (fictional)",
    story: "Checks port delay sensitivity, seal lead times, assembly shift capacity, and execution readiness.",
    proves: ["Port delay sensitivity", "Seal lead time impact", "Assembly capacity & execution check"],
    stages: ["network", "readiness", "demand", "inventory", "sop", "plan", "schedule", "promise", "execution", "finance", "tower"],
    found: [],
    generated: false,
  },
];

export function getJsonSchema(): Record<string, unknown> {
  return {
    title: "Dataset",
    type: "object",
    properties: {
      settings: { $ref: "#/$defs/Settings" },
      locations: { type: "array", items: { $ref: "#/$defs/Location" } },
      products: { type: "array", items: { $ref: "#/$defs/Product" } },
      location_products: { type: "array", items: { $ref: "#/$defs/LocationProduct" } },
      mrp_groups: { type: "array", items: { $ref: "#/$defs/MrpGroup" } },
      resources: { type: "array", items: { $ref: "#/$defs/Resource" } },
      production_sources: { type: "array", items: { $ref: "#/$defs/ProductionSource" } },
      purchasing_sources: { type: "array", items: { $ref: "#/$defs/PurchasingSource" } },
      lanes: { type: "array", items: { $ref: "#/$defs/TransportLane" } },
      demand: { type: "array", items: { $ref: "#/$defs/DemandRecord" } },
      receipts: { type: "array", items: { $ref: "#/$defs/ScheduledReceipt" } },
      purchase_orders: { type: "array", items: { $ref: "#/$defs/PurchaseOrder" } },
      sales_orders: { type: "array", items: { $ref: "#/$defs/SalesOrder" } },
      quotations: { type: "array", items: { $ref: "#/$defs/Quotation" } },
      deliveries: { type: "array", items: { $ref: "#/$defs/Delivery" } },
      invoices: { type: "array", items: { $ref: "#/$defs/Invoice" } },
      returns: { type: "array", items: { $ref: "#/$defs/ReturnOrder" } },
      contracts: { type: "array", items: { $ref: "#/$defs/PurchaseContract" } },
      supplier_invoices: { type: "array", items: { $ref: "#/$defs/SupplierInvoice" } },
      supplier_returns: { type: "array", items: { $ref: "#/$defs/SupplierReturn" } },
      payment_terms: { type: "array", items: { $ref: "#/$defs/PaymentTerms" } },
      customer_prices: { type: "array", items: { $ref: "#/$defs/CustomerPrice" } },
      variant_options: { type: "array", items: { $ref: "#/$defs/VariantOption" } },
      allocations: { type: "array", items: { $ref: "#/$defs/Allocation" } },
      substitutions: { type: "array", items: { $ref: "#/$defs/Substitution" } },
      confirmations: { type: "array", items: { $ref: "#/$defs/Confirmation" } },
      batches: { type: "array", items: { $ref: "#/$defs/Batch" } },
      storage_types: { type: "array", items: { $ref: "#/$defs/StorageType" } },
      bins: { type: "array", items: { $ref: "#/$defs/Bin" } },
      putaway_rules: { type: "array", items: { $ref: "#/$defs/PutawayRule" } },
      carriers: { type: "array", items: { $ref: "#/$defs/Carrier" } },
      entities: { type: "array", items: { $ref: "#/$defs/LegalEntity" } },
      transfer_prices: { type: "array", items: { $ref: "#/$defs/TransferPrice" } },
      closed_orders: { type: "array", items: { $ref: "#/$defs/ClosedOrder" } },
      history: { type: "array", items: { $ref: "#/$defs/SalesHistory" } },
      events: { type: "array", items: { $ref: "#/$defs/DemandEvent" } },
      npi: { type: "array", items: { $ref: "#/$defs/NpiRule" } },
      overrides: { type: "array", items: { $ref: "#/$defs/ForecastOverride" } },
      family_overrides: { type: "array", items: { $ref: "#/$defs/FamilyOverride" } },
      budgets: { type: "array", items: { $ref: "#/$defs/Budget" } },
      changeovers: { type: "array", items: { $ref: "#/$defs/Changeover" } },
      calendars: { type: "array", items: { $ref: "#/$defs/Calendar" } },
      vendors: { type: "array", items: { $ref: "#/$defs/Vendor" } },
      customers: { type: "array", items: { $ref: "#/$defs/Customer" } },
      accuracy: { type: "array", items: { $ref: "#/$defs/AccuracyRecord" } },
      forecast_snapshots: { type: "array", items: { $ref: "#/$defs/ForecastSnapshot" } },
      rolled_weeks: { type: "array", items: { $ref: "#/$defs/RolledWeek" } },
      movements: { type: "array", items: { $ref: "#/$defs/GoodsMovement" } },
    },
    $defs: DATASET_SCHEMA_DEFS,
  };
}
