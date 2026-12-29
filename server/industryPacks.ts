/**
 * Phase 7.1 — 5 Production-Ready Cross-Industry Supply Chain Vertical Packs
 * Each vertical pack is a complete, schema-valid, multi-echelon digital twin with:
 *  - Multi-echelon locations (suppliers, plants, DCs, customers) with geo coordinates
 *  - Multi-level BOMs, finite-capacity resources, changeovers, and transport lanes
 *  - 52 weeks of realistic weekly sales history (enabling all 19 ML + statistical models)
 *  - Carriers, freight rates, storage types, and warehouse bins (WMS/TMS ready out-of-the-box)
 *  - Realistic demand events, shelf life / FEFO, and firm customer orders
 */
import type { Dataset } from "./types.ts";

export interface IndustryPackMeta {
  name: string;
  industry: string;
  tagline: string;
  highlights: string[];
  build: () => Dataset;
}

function addDaysIso(startIso: string, delta: number): string {
  const d = new Date(`${startIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** Deterministic weekly sales history generator with trend, seasonality, promo spikes, and slight jitter. */
function generateWeeklyHistory(
  startIso: string,
  weeks: number,
  seriesSpecs: {
    location: string;
    product: string;
    base: number;
    trendPerWeek: number;
    seasonAmp: number;
    seasonPhase: number;
    promoWeeks?: number[];
    promoLift?: number;
    seed: number;
  }[],
) {
  const rows: NonNullable<Dataset["history"]> = [];
  for (const sp of seriesSpecs) {
    let s = sp.seed >>> 0;
    const rand = () => {
      s = (Math.imul(1664525, s) + 1013904223) >>> 0;
      return s / 4294967296;
    };
    const promoSet = new Set(sp.promoWeeks ?? []);
    for (let w = 0; w < weeks; w++) {
      const date = addDaysIso(startIso, -(weeks - w) * 7);
      const seasonal = sp.seasonAmp * Math.sin((2 * Math.PI * (w + sp.seasonPhase)) / 52);
      const secondary = (sp.seasonAmp * 0.35) * Math.cos((2 * Math.PI * w) / 13);
      const isPromo = promoSet.has(w);
      const noise = (rand() - 0.5) * 0.12;
      const raw = (sp.base + sp.trendPerWeek * w) * (1 + seasonal + secondary + noise) * (isPromo ? 1 + (sp.promoLift ?? 0.3) : 1);
      rows.push({
        location: sp.location,
        product: sp.product,
        date,
        qty: Math.max(5, Math.round(raw)),
        promo: isPromo,
        stockout: false,
        lost_qty: 0,
        from_journal: false,
      });
    }
  }
  return rows;
}

function generateWeeklyDemand(
  startIso: string,
  weeks: number,
  specs: { location: string; product: string; base: number; seasonAmp: number; customer: string; priority?: number }[],
) {
  const demand: NonNullable<Dataset["demand"]> = [];
  let seq = 1;
  for (const sp of specs) {
    let carry = 0;
    for (let w = 0; w < weeks; w++) {
      const date = addDaysIso(startIso, w * 7);
      const raw = sp.base * (1 + sp.seasonAmp * Math.sin((2 * Math.PI * w) / 12));
      // Accumulate fractional demand (< 1/week) so whole-unit rows track sparse weekly rates without inflating them.
      const qty = sp.base < 1 ? Math.floor(raw + carry + 1e-9) : Math.max(0, Math.round(raw));
      if (sp.base < 1) carry = raw + carry - qty;
      if (qty <= 0) continue;
      demand.push({
        id: `FC-${String(seq++).padStart(4, "0")}`,
        kind: "forecast",
        location: sp.location,
        product: sp.product,
        date,
        qty,
        priority: 5,
        period_days: 7,
        complete_delivery: false,
        customer_ref: sp.customer,
        discount: 0,
        released: true,
      });
      const soQty = Math.round(qty * 0.42);
      if (w < 4 && soQty > 0) {
        demand.push({
          id: `SO-${String(seq++).padStart(4, "0")}`,
          kind: "sales_order",
          location: sp.location,
          product: sp.product,
          date: addDaysIso(date, 2),
          qty: soQty,
          priority: sp.priority ?? 1,
          complete_delivery: false,
          customer_ref: `PO-${sp.customer}-${w + 1}`,
          discount: 0,
          released: true,
        });
      }
    }
  }
  return demand;
}

// -----------------------------------------------------------------------------
// 1. Pharma Cold-Chain (Helios Biologics)
// -----------------------------------------------------------------------------
function buildPharmaColdChain(): Dataset {
  const start = "2026-10-05";
  return {
    schema_version: "1",
    settings: {
      company_name: "Helios Biologics (Pharma Cold-Chain)",
      industry: "process_pharma",
      currency: "USD",
      planning_start: start,
      horizon_days: 84,
      bucket: "week",
      wacc: 0.1,
      holding_spread: 0.08,
      default_service_level: 0.98,
      default_calendar: "CAL-6D",
      capacity_constrained: true,
      default_lot_policy: "POQ",
      default_lot_periods: 1,
    },
    calendars: [{ id: "CAL-6D", name: "Mon-Sat Sterile Ops", workdays: [0, 1, 2, 3, 4, 5], holidays: [] }],
    locations: [
      { id: "SUP-API-CH", name: "Basel Biopharma API", type: "supplier", region: "Europe", lat: 47.55, lon: 7.58 },
      { id: "SUP-VIAL-US", name: "Corning Sterile Glass", type: "supplier", region: "US-East", lat: 42.14, lon: -77.05 },
      { id: "PLT-BOS", name: "Boston Fill-Finish Plant", type: "plant", region: "US-East", lat: 42.36, lon: -71.05, storage_capacity_m3: 850 },
      { id: "DC-NJ-COLD", name: "Newark 2-8°C Cold Hub", type: "dc", region: "US-East", lat: 40.73, lon: -74.17, storage_capacity_m3: 1200 },
      { id: "DC-CHI-COLD", name: "Chicago Midwest Cold Hub", type: "dc", region: "US-Midwest", lat: 41.88, lon: -87.63, storage_capacity_m3: 900 },
      { id: "CUST-NE-HOSP", name: "Northeast Hospital Network", type: "customer", region: "US-East", lat: 40.71, lon: -74.0 },
      { id: "CUST-MW-HOSP", name: "Midwest Clinical Systems", type: "customer", region: "US-Midwest", lat: 41.9, lon: -87.65 },
    ],
    products: [
      { id: "VAX-MRNA-10", name: "RespiraVax mRNA (10-dose pack)", type: "FG", family: "Vaccines", weight_kg: 0.45, volume_m3: 0.002, price: 320, shelf_life_days: 120 },
      { id: "MAB-ONCO-50", name: "OncoShield mAb 50mg", type: "FG", family: "Biologics", weight_kg: 0.35, volume_m3: 0.0018, price: 890, shelf_life_days: 180 },
      { id: "API-LIPID", name: "mRNA Lipid Concentrate (L)", type: "RM", family: "Active Ingredients", weight_kg: 1.1, volume_m3: 0.0015, price: 95, shelf_life_days: 90 },
      { id: "VIAL-STERILE", name: "Type-I Borosilicate Vial Kit", type: "RM", family: "Packaging", weight_kg: 0.12, volume_m3: 0.0005, price: 8.5, shelf_life_days: 365 },
    ],
    location_products: [
      { location: "DC-NJ-COLD", product: "VAX-MRNA-10", on_hand: 2800, safety_stock: { method: "service_level", service_level: 0.99, demand_cv: 0.22 }, lot_sizing: { policy: "POQ", periods: 1 }, unit_value: 145, selling_price: 320 },
      { location: "DC-NJ-COLD", product: "MAB-ONCO-50", on_hand: 1100, safety_stock: { method: "service_level", service_level: 0.99, demand_cv: 0.16 }, lot_sizing: { policy: "POQ", periods: 1 }, unit_value: 410, selling_price: 890 },
      { location: "DC-CHI-COLD", product: "VAX-MRNA-10", on_hand: 1900, safety_stock: { method: "service_level", service_level: 0.98, demand_cv: 0.25 }, lot_sizing: { policy: "POQ", periods: 1 }, unit_value: 148, selling_price: 320 },
      { location: "DC-CHI-COLD", product: "MAB-ONCO-50", on_hand: 760, safety_stock: { method: "service_level", service_level: 0.98, demand_cv: 0.18 }, lot_sizing: { policy: "POQ", periods: 1 }, unit_value: 415, selling_price: 890 },
      { location: "PLT-BOS", product: "VAX-MRNA-10", on_hand: 1600, safety_stock: { method: "days_of_supply", days: 7 }, lot_sizing: { policy: "FIXED", fixed_qty: 1200 }, unit_value: 138 },
      { location: "PLT-BOS", product: "MAB-ONCO-50", on_hand: 650, safety_stock: { method: "days_of_supply", days: 10 }, lot_sizing: { policy: "FIXED", fixed_qty: 500 }, unit_value: 395 },
      { location: "PLT-BOS", product: "API-LIPID", on_hand: 4200, safety_stock: { method: "days_of_supply", days: 14 }, lot_sizing: { policy: "POQ", periods: 2 }, unit_value: 95 },
      { location: "PLT-BOS", product: "VIAL-STERILE", on_hand: 18000, safety_stock: { method: "days_of_supply", days: 10 }, lot_sizing: { policy: "EOQ" }, unit_value: 8.5 },
    ],
    resources: [
      { id: "RES-ASEPTIC-1", name: "Aseptic Fill Line A (ISO-5)", location: "PLT-BOS", kind: "line", shifts_per_day: 2, hours_per_shift: 8, efficiency: 0.86, cost_per_hour: 650, overtime_hours_per_day: 4, overtime_cost_per_hour: 980 },
      { id: "RES-QC-REL", name: "Sterility QC Release Lab", location: "PLT-BOS", kind: "machine", shifts_per_day: 2, hours_per_shift: 8, efficiency: 0.9, cost_per_hour: 420 },
    ],
    production_sources: [
      {
        id: "PS-VAX", location: "PLT-BOS", product: "VAX-MRNA-10",
        components: [{ product: "API-LIPID", qty: 0.6, scrap: 0.02 }, { product: "VIAL-STERILE", qty: 2, scrap: 0.01 }],
        operations: [
          { seq: 10, name: "Aseptic filling & freeze-dry", resource: "RES-ASEPTIC-1", setup_hours: 3.5, run_hours_per_unit: 0.018 },
          { seq: 20, name: "Sterility QC release", resource: "RES-QC-REL", setup_hours: 1.0, run_hours_per_unit: 0.004 },
        ],
        conversion_cost_per_unit: 26,
      },
      {
        id: "PS-MAB", location: "PLT-BOS", product: "MAB-ONCO-50",
        components: [{ product: "API-LIPID", qty: 1.4, scrap: 0.015 }, { product: "VIAL-STERILE", qty: 1, scrap: 0.01 }],
        operations: [
          { seq: 10, name: "Biologic sterile fill", resource: "RES-ASEPTIC-1", setup_hours: 4.0, run_hours_per_unit: 0.032 },
          { seq: 20, name: "Biologic QC release", resource: "RES-QC-REL", setup_hours: 1.5, run_hours_per_unit: 0.006 },
        ],
        conversion_cost_per_unit: 58,
      },
    ],
    purchasing_sources: [
      { id: "PUR-API", supplier: "SUP-API-CH", product: "API-LIPID", location: "PLT-BOS", price: 95, moq: 800, lead_time_days: 14, lead_time_std_days: 3 },
      { id: "PUR-VIAL", supplier: "SUP-VIAL-US", product: "VIAL-STERILE", location: "PLT-BOS", price: 8.5, moq: 5000, lead_time_days: 6, lead_time_std_days: 1 },
    ],
    lanes: [
      { id: "LN-BOS-NJ", origin: "PLT-BOS", destination: "DC-NJ-COLD", modes: [{ mode: "reefer", transit_days: 1, cost_per_unit: 4.2, co2_kg_per_unit: 0.42 }] },
      { id: "LN-BOS-CHI", origin: "PLT-BOS", destination: "DC-CHI-COLD", modes: [{ mode: "reefer", transit_days: 3, cost_per_unit: 7.5, co2_kg_per_unit: 1.15 }] },
      { id: "LN-NJ-HOSP", origin: "DC-NJ-COLD", destination: "CUST-NE-HOSP", modes: [{ mode: "reefer", transit_days: 1, cost_per_unit: 2.8, co2_kg_per_unit: 0.25 }] },
      { id: "LN-CHI-HOSP", origin: "DC-CHI-COLD", destination: "CUST-MW-HOSP", modes: [{ mode: "reefer", transit_days: 1, cost_per_unit: 3.1, co2_kg_per_unit: 0.28 }] },
    ],
    carriers: [
      { id: "CAR-CRYO-EXPRESS", name: "CryoLink Cold-Chain", rates: [{ lane: "LN-BOS-NJ", mode: "reefer", per_shipment: 850, per_kg: 0.6, min_charge: 650, max_weight_kg: 8000, max_volume_m3: 42 }] },
      { id: "CAR-MEDIFREIGHT", name: "MediFreight Dedicated", rates: [{ lane: "LN-BOS-CHI", mode: "reefer", per_shipment: 1450, per_kg: 0.85, min_charge: 1100, max_weight_kg: 10000, max_volume_m3: 52 }] },
    ],
    storage_types: [
      { id: "COLD-2-8", location: "DC-NJ-COLD", name: "2–8°C Refrigerated Vault", putaway: "next_empty", picking: true },
      { id: "QUARANTINE", location: "DC-NJ-COLD", name: "QA Hold Cold Zone", putaway: "next_empty", picking: false },
    ],
    bins: [
      { id: "C1-01-A", location: "DC-NJ-COLD", storage_type: "COLD-2-8", walk: 10, max_qty: 1600, product: "VAX-MRNA-10" },
      { id: "C1-02-A", location: "DC-NJ-COLD", storage_type: "COLD-2-8", walk: 20, max_qty: 1600 },
      { id: "C1-03-B", location: "DC-NJ-COLD", storage_type: "COLD-2-8", walk: 30, max_qty: 1200, product: "MAB-ONCO-50" },
      { id: "C2-01-A", location: "DC-NJ-COLD", storage_type: "COLD-2-8", walk: 40, max_qty: 1200 },
      { id: "C2-02-A", location: "DC-NJ-COLD", storage_type: "COLD-2-8", walk: 50, max_qty: 1200 },
      { id: "Q1-01-A", location: "DC-NJ-COLD", storage_type: "QUARANTINE", walk: 80, max_qty: 800 },
    ],
    batches: [
      { id: "LOT-VAX-26A", product: "VAX-MRNA-10", made_on: "2026-09-15", expires_on: "2027-01-13" },
      { id: "LOT-VAX-26B", product: "VAX-MRNA-10", made_on: "2026-09-25", expires_on: "2027-01-23" },
      { id: "LOT-MAB-26A", product: "MAB-ONCO-50", made_on: "2026-09-10", expires_on: "2027-03-09" },
      { id: "LOT-MAB-QA", product: "MAB-ONCO-50", made_on: "2026-09-28", expires_on: "2027-03-27" },
    ],
    movements: [
      { id: "MOV-PH-1", date: "2026-10-01", type: "receipt", location: "DC-NJ-COLD", product: "VAX-MRNA-10", qty: 1450, to_bin: "C1-01-A", batch: "LOT-VAX-26A" },
      { id: "MOV-PH-2", date: "2026-10-01", type: "receipt", location: "DC-NJ-COLD", product: "VAX-MRNA-10", qty: 1350, to_bin: "C1-02-A", batch: "LOT-VAX-26B" },
      { id: "MOV-PH-3", date: "2026-10-02", type: "receipt", location: "DC-NJ-COLD", product: "MAB-ONCO-50", qty: 880, to_bin: "C1-03-B", batch: "LOT-MAB-26A" },
      { id: "MOV-PH-4", date: "2026-10-03", type: "receipt", location: "DC-NJ-COLD", product: "MAB-ONCO-50", qty: 220, to_bin: "Q1-01-A", batch: "LOT-MAB-QA" },
    ],
    events: [
      { id: "EV-FLU-PEAK", name: "Autumn Immunization Drive", kind: "holiday", start: "2026-10-19", end: "2026-11-16", lift: 0.32, products: ["VAX-MRNA-10"], locations: ["DC-NJ-COLD", "DC-CHI-COLD"] },
    ],
    history: generateWeeklyHistory(start, 52, [
      { location: "DC-NJ-COLD", product: "VAX-MRNA-10", base: 920, trendPerWeek: 3.2, seasonAmp: 0.34, seasonPhase: 10, promoWeeks: [42, 43, 44], promoLift: 0.3, seed: 101 },
      { location: "DC-NJ-COLD", product: "MAB-ONCO-50", base: 360, trendPerWeek: 1.8, seasonAmp: 0.09, seasonPhase: 4, seed: 102 },
      { location: "DC-CHI-COLD", product: "VAX-MRNA-10", base: 640, trendPerWeek: 2.1, seasonAmp: 0.38, seasonPhase: 12, promoWeeks: [42, 43], promoLift: 0.28, seed: 103 },
      { location: "DC-CHI-COLD", product: "MAB-ONCO-50", base: 245, trendPerWeek: 1.1, seasonAmp: 0.08, seasonPhase: 2, seed: 104 },
    ]),
    demand: generateWeeklyDemand(start, 12, [
      { location: "DC-NJ-COLD", product: "VAX-MRNA-10", base: 1080, seasonAmp: 0.22, customer: "CUST-NE-HOSP", priority: 1 },
      { location: "DC-NJ-COLD", product: "MAB-ONCO-50", base: 430, seasonAmp: 0.08, customer: "CUST-NE-HOSP", priority: 1 },
      { location: "DC-CHI-COLD", product: "VAX-MRNA-10", base: 740, seasonAmp: 0.25, customer: "CUST-MW-HOSP", priority: 1 },
      { location: "DC-CHI-COLD", product: "MAB-ONCO-50", base: 295, seasonAmp: 0.07, customer: "CUST-MW-HOSP", priority: 2 },
    ]),
  } as unknown as Dataset;
}

// -----------------------------------------------------------------------------
// 2. Automotive EV Tier-1 (VoltaDrive Mobility — 3-Level BOM + Changeovers)
// -----------------------------------------------------------------------------
function buildAutoTier1Ev(): Dataset {
  const start = "2026-10-05";
  return {
    schema_version: "1",
    settings: {
      company_name: "VoltaDrive Mobility (EV Tier-1 Auto)",
      industry: "discrete_mfg",
      currency: "EUR",
      planning_start: start,
      horizon_days: 84,
      bucket: "week",
      wacc: 0.09,
      holding_spread: 0.06,
      default_service_level: 0.97,
      default_calendar: "CAL-5D",
      capacity_constrained: true,
      default_lot_policy: "POQ",
      default_lot_periods: 1,
    },
    calendars: [{ id: "CAL-5D", name: "Mon-Fri Automotive", workdays: [0, 1, 2, 3, 4], holidays: [] }],
    locations: [
      { id: "SUP-SIC-JP", name: "Kyoto SiC Semiconductor", type: "supplier", region: "APAC", lat: 35.01, lon: 135.76 },
      { id: "SUP-CU-DE", name: "Hamburg Copper Busbars", type: "supplier", region: "EU-North", lat: 53.55, lon: 9.99 },
      { id: "PLT-STUTT", name: "Stuttgart Powertrain Plant", type: "plant", region: "EU-Central", lat: 48.77, lon: 9.18, storage_capacity_m3: 2400 },
      { id: "DC-MUNICH", name: "Munich JIT Sequencing Hub", type: "dc", region: "EU-South", lat: 48.13, lon: 11.58, storage_capacity_m3: 1400 },
      { id: "CUST-OEM-A", name: "Bavaria EV Assembly OEM", type: "customer", region: "EU-South", lat: 48.2, lon: 11.65 },
      { id: "CUST-OEM-B", name: "Nordic E-Mobility Plant", type: "customer", region: "EU-North", lat: 57.7, lon: 11.97 },
    ],
    products: [
      { id: "INV-800V", name: "800V SiC Traction Inverter", type: "FG", family: "Inverters", weight_kg: 11.5, volume_m3: 0.025, price: 1480, setup_group: "HV-800" },
      { id: "INV-400V", name: "400V Compact Inverter", type: "FG", family: "Inverters", weight_kg: 8.2, volume_m3: 0.018, price: 960, setup_group: "HV-400" },
      { id: "MOD-IGBT", name: "Power IGBT Bridge Module", type: "SFG", family: "Sub-assemblies", weight_kg: 2.1, volume_m3: 0.005, price: 420 },
      { id: "RM-SIC-DIE", name: "SiC MOSFET Die Set", type: "RM", family: "Semiconductors", weight_kg: 0.08, volume_m3: 0.0002, price: 145 },
      { id: "RM-BUSBAR", name: "Laminated Copper Busbar", type: "RM", family: "Metals", weight_kg: 1.4, volume_m3: 0.002, price: 48 },
    ],
    location_products: [
      { location: "DC-MUNICH", product: "INV-800V", on_hand: 420, safety_stock: { method: "service_level", service_level: 0.98, demand_cv: 0.19 }, lot_sizing: { policy: "POQ", periods: 1 }, unit_value: 820, selling_price: 1480 },
      { location: "DC-MUNICH", product: "INV-400V", on_hand: 540, safety_stock: { method: "service_level", service_level: 0.96, demand_cv: 0.21 }, lot_sizing: { policy: "POQ", periods: 1 }, unit_value: 540, selling_price: 960 },
      { location: "PLT-STUTT", product: "INV-800V", on_hand: 210, safety_stock: { method: "days_of_supply", days: 5 }, lot_sizing: { policy: "POQ", periods: 1 }, unit_value: 790 },
      { location: "PLT-STUTT", product: "INV-400V", on_hand: 290, safety_stock: { method: "days_of_supply", days: 5 }, lot_sizing: { policy: "POQ", periods: 1 }, unit_value: 520 },
      { location: "PLT-STUTT", product: "MOD-IGBT", on_hand: 850, safety_stock: { method: "days_of_supply", days: 7 }, lot_sizing: { policy: "FIXED", fixed_qty: 400 }, unit_value: 390 },
      { location: "PLT-STUTT", product: "RM-SIC-DIE", on_hand: 3600, safety_stock: { method: "days_of_supply", days: 18 }, lot_sizing: { policy: "FIXED", fixed_qty: 2000 }, unit_value: 145 },
      { location: "PLT-STUTT", product: "RM-BUSBAR", on_hand: 2800, safety_stock: { method: "days_of_supply", days: 10 }, lot_sizing: { policy: "EOQ" }, unit_value: 48 },
    ],
    resources: [
      { id: "LINE-SMT", name: "Power Electronics SMT Line", location: "PLT-STUTT", kind: "line", shifts_per_day: 2, hours_per_shift: 8, efficiency: 0.88, cost_per_hour: 480, overtime_hours_per_day: 4, overtime_cost_per_hour: 720 },
      { id: "LINE-FINAL-EV", name: "Inverter Final Assembly & Hi-Pot", location: "PLT-STUTT", kind: "line", shifts_per_day: 3, hours_per_shift: 8, efficiency: 0.85, cost_per_hour: 520, overtime_hours_per_day: 4, overtime_cost_per_hour: 780 },
    ],
    changeovers: [
      { resource: "LINE-FINAL-EV", from_group: "HV-800", to_group: "HV-400", hours: 2.5, cost: 900 },
      { resource: "LINE-FINAL-EV", from_group: "HV-400", to_group: "HV-800", hours: 3.0, cost: 1100 },
    ],
    production_sources: [
      {
        id: "PS-IGBT", location: "PLT-STUTT", product: "MOD-IGBT",
        components: [{ product: "RM-SIC-DIE", qty: 2, scrap: 0.02 }],
        operations: [{ seq: 10, name: "Die attach & wire bond", resource: "LINE-SMT", setup_hours: 1.5, run_hours_per_unit: 0.07 }],
        conversion_cost_per_unit: 45,
      },
      {
        id: "PS-INV800", location: "PLT-STUTT", product: "INV-800V",
        components: [{ product: "MOD-IGBT", qty: 1, scrap: 0.01 }, { product: "RM-BUSBAR", qty: 2, scrap: 0.005 }],
        operations: [{ seq: 10, name: "800V Housing & Hi-Pot Test", resource: "LINE-FINAL-EV", setup_hours: 2.0, run_hours_per_unit: 0.14 }],
        conversion_cost_per_unit: 110,
      },
      {
        id: "PS-INV400", location: "PLT-STUTT", product: "INV-400V",
        components: [{ product: "MOD-IGBT", qty: 1, scrap: 0.01 }, { product: "RM-BUSBAR", qty: 1, scrap: 0.005 }],
        operations: [{ seq: 10, name: "400V Housing & Test", resource: "LINE-FINAL-EV", setup_hours: 1.5, run_hours_per_unit: 0.11 }],
        conversion_cost_per_unit: 78,
      },
    ],
    purchasing_sources: [
      { id: "PUR-SIC", supplier: "SUP-SIC-JP", product: "RM-SIC-DIE", location: "PLT-STUTT", price: 145, moq: 1000, lead_time_days: 28, lead_time_std_days: 6 },
      { id: "PUR-BUS", supplier: "SUP-CU-DE", product: "RM-BUSBAR", location: "PLT-STUTT", price: 48, moq: 500, lead_time_days: 5, lead_time_std_days: 1 },
    ],
    lanes: [
      { id: "LN-STUTT-MUN", origin: "PLT-STUTT", destination: "DC-MUNICH", modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_unit: 12, co2_kg_per_unit: 1.8 }] },
      { id: "LN-MUN-OEMA", origin: "DC-MUNICH", destination: "CUST-OEM-A", modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_unit: 6, co2_kg_per_unit: 0.6 }] },
      { id: "LN-STUTT-OEMB", origin: "PLT-STUTT", destination: "CUST-OEM-B", modes: [{ mode: "rail", transit_days: 4, cost_per_unit: 19, co2_kg_per_unit: 0.95 }] },
    ],
    carriers: [
      { id: "CAR-DB-CARGO", name: "EuroRail Intermodal", rates: [{ lane: "LN-STUTT-OEMB", mode: "rail", per_shipment: 1900, per_kg: 0.25, min_charge: 1500, max_weight_kg: 22000, max_volume_m3: 85 }] },
      { id: "CAR-AUTO-JIT", name: "Bavaria JIT Express", rates: [{ lane: "LN-STUTT-MUN", mode: "truck_ftl", per_shipment: 620, per_kg: 0.18, min_charge: 480, max_weight_kg: 16000, max_volume_m3: 68 }] },
    ],
    history: generateWeeklyHistory(start, 52, [
      { location: "DC-MUNICH", product: "INV-800V", base: 185, trendPerWeek: 1.9, seasonAmp: 0.14, seasonPhase: 6, seed: 201 },
      { location: "DC-MUNICH", product: "INV-400V", base: 260, trendPerWeek: 0.8, seasonAmp: 0.11, seasonPhase: 2, seed: 202 },
      { location: "PLT-STUTT", product: "INV-800V", base: 110, trendPerWeek: 1.2, seasonAmp: 0.16, seasonPhase: 8, seed: 203 },
    ]),
    demand: generateWeeklyDemand(start, 12, [
      { location: "DC-MUNICH", product: "INV-800V", base: 275, seasonAmp: 0.12, customer: "CUST-OEM-A", priority: 1 },
      { location: "DC-MUNICH", product: "INV-400V", base: 295, seasonAmp: 0.09, customer: "CUST-OEM-A", priority: 2 },
      { location: "PLT-STUTT", product: "INV-800V", base: 165, seasonAmp: 0.14, customer: "CUST-OEM-B", priority: 1 },
    ]),
  } as unknown as Dataset;
}

// -----------------------------------------------------------------------------
// 3. Omnichannel Apparel & Fashion (Meridian Apparel Co.)
// -----------------------------------------------------------------------------
function buildApparelOmnichannel(): Dataset {
  const start = "2026-10-05";
  return {
    schema_version: "1",
    settings: {
      company_name: "Meridian Apparel Co. (Omnichannel Fashion)",
      industry: "retail_omnichannel",
      currency: "USD",
      planning_start: start,
      horizon_days: 84,
      bucket: "week",
      wacc: 0.11,
      holding_spread: 0.09,
      default_service_level: 0.94,
      default_calendar: "CAL-5D",
      capacity_constrained: true,
      default_lot_policy: "POQ",
      default_lot_periods: 2,
    },
    calendars: [{ id: "CAL-5D", name: "Mon-Fri Apparel", workdays: [0, 1, 2, 3, 4], holidays: [] }],
    locations: [
      { id: "SUP-FABRIC-VN", name: "Ho Chi Minh Technical Mills", type: "supplier", region: "APAC", lat: 10.82, lon: 106.63 },
      { id: "PLT-MEX", name: "Monterrey Cut & Sew Hub", type: "plant", region: "LatAm", lat: 25.68, lon: -100.31, storage_capacity_m3: 3200 },
      { id: "DC-DAL", name: "Dallas Omnichannel FC", type: "dc", region: "US-South", lat: 32.77, lon: -96.79, storage_capacity_m3: 4500 },
      { id: "DC-LA", name: "Los Angeles West Coast FC", type: "dc", region: "US-West", lat: 34.05, lon: -118.24, storage_capacity_m3: 3800 },
      { id: "CUST-ECOM", name: "Direct E-Commerce Channel", type: "customer", region: "US-National", lat: 39.8, lon: -98.5 },
      { id: "CUST-STORES", name: "Flagship Retail Stores (42)", type: "customer", region: "US-West", lat: 37.77, lon: -122.42 },
    ],
    products: [
      { id: "JKT-TECH-BLK", name: "All-Weather Tech Parka", type: "FG", family: "Outerwear", weight_kg: 0.85, volume_m3: 0.006, price: 215 },
      { id: "HDY-MERINO", name: "Merino Fleece Hoodie", type: "FG", family: "Knitwear", weight_kg: 0.55, volume_m3: 0.004, price: 128 },
      { id: "RM-GORE-ROLL", name: "Waterproof Shell Fabric (m)", type: "RM", family: "Textiles", weight_kg: 0.28, volume_m3: 0.001, price: 22 },
      { id: "RM-MERINO-YARN", name: "Brushed Merino Fleece (m)", type: "RM", family: "Textiles", weight_kg: 0.24, volume_m3: 0.001, price: 14 },
    ],
    location_products: [
      { location: "DC-DAL", product: "JKT-TECH-BLK", on_hand: 3400, safety_stock: { method: "service_level", service_level: 0.95, demand_cv: 0.32 }, lot_sizing: { policy: "POQ", periods: 2 }, unit_value: 74, selling_price: 215 },
      { location: "DC-DAL", product: "HDY-MERINO", on_hand: 5100, safety_stock: { method: "service_level", service_level: 0.94, demand_cv: 0.28 }, lot_sizing: { policy: "POQ", periods: 2 }, unit_value: 42, selling_price: 128 },
      { location: "DC-LA", product: "JKT-TECH-BLK", on_hand: 2200, safety_stock: { method: "service_level", service_level: 0.95, demand_cv: 0.34 }, lot_sizing: { policy: "POQ", periods: 2 }, unit_value: 76, selling_price: 215 },
      { location: "DC-LA", product: "HDY-MERINO", on_hand: 3600, safety_stock: { method: "service_level", service_level: 0.94, demand_cv: 0.26 }, lot_sizing: { policy: "POQ", periods: 2 }, unit_value: 44, selling_price: 128 },
      { location: "PLT-MEX", product: "JKT-TECH-BLK", on_hand: 1500, safety_stock: { method: "days_of_supply", days: 7 }, lot_sizing: { policy: "FIXED", fixed_qty: 2000 }, unit_value: 68 },
      { location: "PLT-MEX", product: "HDY-MERINO", on_hand: 2400, safety_stock: { method: "days_of_supply", days: 7 }, lot_sizing: { policy: "FIXED", fixed_qty: 2500 }, unit_value: 38 },
      { location: "PLT-MEX", product: "RM-GORE-ROLL", on_hand: 16000, safety_stock: { method: "days_of_supply", days: 18 }, lot_sizing: { policy: "POQ", periods: 3 }, unit_value: 22 },
      { location: "PLT-MEX", product: "RM-MERINO-YARN", on_hand: 22000, safety_stock: { method: "days_of_supply", days: 18 }, lot_sizing: { policy: "POQ", periods: 3 }, unit_value: 14 },
    ],
    resources: [
      { id: "SEW-CELL-1", name: "Automated Cut & Seam-Seal Cell", location: "PLT-MEX", kind: "line", shifts_per_day: 3, hours_per_shift: 8, efficiency: 0.84, cost_per_hour: 185, overtime_hours_per_day: 4, overtime_cost_per_hour: 270 },
    ],
    production_sources: [
      {
        id: "PS-JKT", location: "PLT-MEX", product: "JKT-TECH-BLK",
        components: [{ product: "RM-GORE-ROLL", qty: 2.2, scrap: 0.04 }],
        operations: [{ seq: 10, name: "Cut, stitch & seam seal", resource: "SEW-CELL-1", setup_hours: 1.5, run_hours_per_unit: 0.016 }],
        conversion_cost_per_unit: 18,
      },
      {
        id: "PS-HDY", location: "PLT-MEX", product: "HDY-MERINO",
        components: [{ product: "RM-MERINO-YARN", qty: 1.8, scrap: 0.03 }],
        operations: [{ seq: 10, name: "Cut & flatlock sew", resource: "SEW-CELL-1", setup_hours: 1.0, run_hours_per_unit: 0.011 }],
        conversion_cost_per_unit: 11,
      },
    ],
    purchasing_sources: [
      { id: "PUR-GORE", supplier: "SUP-FABRIC-VN", product: "RM-GORE-ROLL", location: "PLT-MEX", price: 22, moq: 4000, lead_time_days: 24, lead_time_std_days: 5 },
      { id: "PUR-MERINO", supplier: "SUP-FABRIC-VN", product: "RM-MERINO-YARN", location: "PLT-MEX", price: 14, moq: 5000, lead_time_days: 21, lead_time_std_days: 4 },
    ],
    lanes: [
      { id: "LN-MEX-DAL", origin: "PLT-MEX", destination: "DC-DAL", modes: [{ mode: "truck_ftl", transit_days: 3, cost_per_unit: 2.6, co2_kg_per_unit: 0.55 }] },
      { id: "LN-MEX-LA", origin: "PLT-MEX", destination: "DC-LA", modes: [{ mode: "truck_ftl", transit_days: 4, cost_per_unit: 3.4, co2_kg_per_unit: 0.78 }] },
      { id: "LN-DAL-ECOM", origin: "DC-DAL", destination: "CUST-ECOM", modes: [{ mode: "courier", transit_days: 2, cost_per_unit: 5.5, co2_kg_per_unit: 0.48 }] },
      { id: "LN-LA-STORES", origin: "DC-LA", destination: "CUST-STORES", modes: [{ mode: "truck_ltl", transit_days: 2, cost_per_unit: 2.2, co2_kg_per_unit: 0.32 }] },
    ],
    events: [
      { id: "EV-BFCM", name: "Black Friday / Cyber Week", kind: "promo", start: "2026-11-23", end: "2026-12-06", lift: 0.55, products: ["JKT-TECH-BLK", "HDY-MERINO"], locations: ["DC-DAL", "DC-LA"] },
    ],
    history: generateWeeklyHistory(start, 52, [
      { location: "DC-DAL", product: "JKT-TECH-BLK", base: 1150, trendPerWeek: 4.5, seasonAmp: 0.45, seasonPhase: 12, promoWeeks: [7, 8, 46, 47], promoLift: 0.5, seed: 301 },
      { location: "DC-DAL", product: "HDY-MERINO", base: 1650, trendPerWeek: 5.2, seasonAmp: 0.36, seasonPhase: 10, promoWeeks: [7, 8, 46, 47], promoLift: 0.42, seed: 302 },
      { location: "DC-LA", product: "JKT-TECH-BLK", base: 780, trendPerWeek: 2.4, seasonAmp: 0.4, seasonPhase: 12, promoWeeks: [7, 8, 46, 47], promoLift: 0.48, seed: 303 },
      { location: "DC-LA", product: "HDY-MERINO", base: 1240, trendPerWeek: 3.1, seasonAmp: 0.32, seasonPhase: 10, promoWeeks: [7, 8, 46, 47], promoLift: 0.38, seed: 304 },
    ]),
    demand: generateWeeklyDemand(start, 12, [
      { location: "DC-DAL", product: "JKT-TECH-BLK", base: 1450, seasonAmp: 0.32, customer: "CUST-ECOM", priority: 1 },
      { location: "DC-DAL", product: "HDY-MERINO", base: 1950, seasonAmp: 0.26, customer: "CUST-ECOM", priority: 1 },
      { location: "DC-LA", product: "JKT-TECH-BLK", base: 920, seasonAmp: 0.28, customer: "CUST-STORES", priority: 2 },
      { location: "DC-LA", product: "HDY-MERINO", base: 1420, seasonAmp: 0.24, customer: "CUST-STORES", priority: 2 },
    ]),
  } as unknown as Dataset;
}

// -----------------------------------------------------------------------------
// 4. Fresh CPG & Perishable Dairy (Verdant Farms Dairy)
// -----------------------------------------------------------------------------
function buildCpgFreshDairy(): Dataset {
  const start = "2026-10-05";
  return {
    schema_version: "1",
    settings: {
      company_name: "Verdant Farms Dairy (Fresh CPG)",
      industry: "process_pharma",
      currency: "USD",
      planning_start: start,
      horizon_days: 56,
      bucket: "week",
      wacc: 0.1,
      holding_spread: 0.12,
      default_service_level: 0.96,
      default_calendar: "CAL-6D",
      capacity_constrained: true,
      default_lot_policy: "L4L",
    },
    calendars: [{ id: "CAL-6D", name: "6-Day Fresh Dairy", workdays: [0, 1, 2, 3, 4, 5], holidays: [] }],
    locations: [
      { id: "SUP-FARMS-WI", name: "Wisconsin Cooperative Farms", type: "supplier", region: "Midwest", lat: 43.07, lon: -89.4 },
      { id: "SUP-FRUIT-WA", name: "Yakima Berry Puree Co.", type: "supplier", region: "Pacific", lat: 46.6, lon: -120.5 },
      { id: "PLT-MADISON", name: "Madison Creamery Plant", type: "plant", region: "Midwest", lat: 43.1, lon: -89.38, storage_capacity_m3: 1500 },
      { id: "DC-CHILL-MW", name: "Milwaukee Chilled Depot", type: "dc", region: "Midwest", lat: 43.03, lon: -87.9, storage_capacity_m3: 1800 },
      { id: "CUST-GROCER", name: "FreshMart Grocery Chains", type: "customer", region: "Midwest", lat: 41.88, lon: -87.62 },
    ],
    products: [
      { id: "YOG-GREEK-PLN", name: "Organic Greek Yogurt 500g", type: "FG", family: "Cultured Dairy", weight_kg: 0.54, volume_m3: 0.0007, price: 4.8, shelf_life_days: 21, setup_group: "PLAIN" },
      { id: "YOG-BERRY-SWL", name: "Wild Berry Yogurt 500g", type: "FG", family: "Cultured Dairy", weight_kg: 0.55, volume_m3: 0.0007, price: 5.4, shelf_life_days: 18, setup_group: "BERRY" },
      { id: "RM-RAW-MILK", name: "Grade-A Raw Organic Milk (L)", type: "RM", family: "Raw Dairy", weight_kg: 1.03, volume_m3: 0.001, price: 0.85, shelf_life_days: 5 },
      { id: "RM-BERRY-PUR", name: "Organic Berry Puree (kg)", type: "RM", family: "Flavors", weight_kg: 1.0, volume_m3: 0.001, price: 4.2, shelf_life_days: 45 },
    ],
    location_products: [
      { location: "DC-CHILL-MW", product: "YOG-GREEK-PLN", on_hand: 14000, safety_stock: { method: "days_of_supply", days: 4 }, lot_sizing: { policy: "L4L" }, unit_value: 2.1, selling_price: 4.8 },
      { location: "DC-CHILL-MW", product: "YOG-BERRY-SWL", on_hand: 11500, safety_stock: { method: "days_of_supply", days: 4 }, lot_sizing: { policy: "L4L" }, unit_value: 2.45, selling_price: 5.4 },
      { location: "PLT-MADISON", product: "YOG-GREEK-PLN", on_hand: 6000, safety_stock: { method: "days_of_supply", days: 2 }, lot_sizing: { policy: "FIXED", fixed_qty: 8000 }, unit_value: 1.95 },
      { location: "PLT-MADISON", product: "YOG-BERRY-SWL", on_hand: 5000, safety_stock: { method: "days_of_supply", days: 2 }, lot_sizing: { policy: "FIXED", fixed_qty: 6000 }, unit_value: 2.3 },
      { location: "PLT-MADISON", product: "RM-RAW-MILK", on_hand: 28000, safety_stock: { method: "days_of_supply", days: 2 }, lot_sizing: { policy: "L4L" }, unit_value: 0.85 },
      { location: "PLT-MADISON", product: "RM-BERRY-PUR", on_hand: 4800, safety_stock: { method: "days_of_supply", days: 6 }, lot_sizing: { policy: "POQ", periods: 1 }, unit_value: 4.2 },
    ],
    resources: [
      { id: "LINE-CUPFILL", name: "Pasteurizer & Cup-Fill Line 1", location: "PLT-MADISON", kind: "line", shifts_per_day: 2, hours_per_shift: 8, efficiency: 0.85, cost_per_hour: 340, overtime_hours_per_day: 4, overtime_cost_per_hour: 510 },
    ],
    changeovers: [
      { resource: "LINE-CUPFILL", from_group: "BERRY", to_group: "PLAIN", hours: 2.0, cost: 680 },
      { resource: "LINE-CUPFILL", from_group: "PLAIN", to_group: "BERRY", hours: 0.75, cost: 240 },
    ],
    production_sources: [
      {
        id: "PS-YOG-PLN", location: "PLT-MADISON", product: "YOG-GREEK-PLN",
        components: [{ product: "RM-RAW-MILK", qty: 1.2, scrap: 0.02 }],
        operations: [{ seq: 10, name: "Pasteurize, culture & cup-fill", resource: "LINE-CUPFILL", setup_hours: 1.0, run_hours_per_unit: 0.0012 }],
        conversion_cost_per_unit: 0.65,
      },
      {
        id: "PS-YOG-BRY", location: "PLT-MADISON", product: "YOG-BERRY-SWL",
        components: [{ product: "RM-RAW-MILK", qty: 1.1, scrap: 0.02 }, { product: "RM-BERRY-PUR", qty: 0.14, scrap: 0.03 }],
        operations: [{ seq: 10, name: "Fruit swirl & cup-fill", resource: "LINE-CUPFILL", setup_hours: 1.5, run_hours_per_unit: 0.0014 }],
        conversion_cost_per_unit: 0.78,
      },
    ],
    purchasing_sources: [
      { id: "PUR-MILK", supplier: "SUP-FARMS-WI", product: "RM-RAW-MILK", location: "PLT-MADISON", price: 0.85, moq: 5000, lead_time_days: 1, lead_time_std_days: 0.2 },
      { id: "PUR-BERRY", supplier: "SUP-FRUIT-WA", product: "RM-BERRY-PUR", location: "PLT-MADISON", price: 4.2, moq: 1000, lead_time_days: 5, lead_time_std_days: 1 },
    ],
    lanes: [
      { id: "LN-MAD-MIL", origin: "PLT-MADISON", destination: "DC-CHILL-MW", modes: [{ mode: "reefer", transit_days: 1, cost_per_unit: 0.14, co2_kg_per_unit: 0.04 }] },
      { id: "LN-MIL-GROC", origin: "DC-CHILL-MW", destination: "CUST-GROCER", modes: [{ mode: "reefer", transit_days: 1, cost_per_unit: 0.18, co2_kg_per_unit: 0.06 }] },
    ],
    events: [
      { id: "EV-GROC-BOGO", name: "FreshMart Weekly Circular Promo", kind: "promo", start: "2026-10-19", end: "2026-11-01", lift: 0.35, products: ["YOG-BERRY-SWL"], locations: ["DC-CHILL-MW"] },
    ],
    history: generateWeeklyHistory(start, 52, [
      { location: "DC-CHILL-MW", product: "YOG-GREEK-PLN", base: 22500, trendPerWeek: 42, seasonAmp: 0.14, seasonPhase: 18, promoWeeks: [10, 22, 34, 46], promoLift: 0.28, seed: 401 },
      { location: "DC-CHILL-MW", product: "YOG-BERRY-SWL", base: 18200, trendPerWeek: 58, seasonAmp: 0.19, seasonPhase: 20, promoWeeks: [6, 18, 30, 42], promoLift: 0.36, seed: 402 },
    ]),
    demand: generateWeeklyDemand(start, 8, [
      { location: "DC-CHILL-MW", product: "YOG-GREEK-PLN", base: 24500, seasonAmp: 0.11, customer: "CUST-GROCER", priority: 1 },
      { location: "DC-CHILL-MW", product: "YOG-BERRY-SWL", base: 21200, seasonAmp: 0.16, customer: "CUST-GROCER", priority: 1 },
    ]),
  } as unknown as Dataset;
}

// -----------------------------------------------------------------------------
// 5. Semiconductor & High-Tech Electronics (Apex Silicon Systems)
// -----------------------------------------------------------------------------
function buildSemiconElectronics(): Dataset {
  const start = "2026-10-05";
  return {
    schema_version: "1",
    settings: {
      company_name: "Apex Silicon Systems (Semiconductor & AI)",
      industry: "hightech_aero",
      currency: "USD",
      planning_start: start,
      horizon_days: 126,
      bucket: "week",
      wacc: 0.13,
      holding_spread: 0.07,
      default_service_level: 0.96,
      default_calendar: "CAL-7D",
      capacity_constrained: true,
      default_lot_policy: "POQ",
      default_lot_periods: 2,
    },
    calendars: [{ id: "CAL-7D", name: "24/7 Fab & OSAT", workdays: [0, 1, 2, 3, 4, 5, 6], holidays: [] }],
    locations: [
      { id: "SUP-FAB-TW", name: "Hsinchu 4nm Foundry", type: "supplier", region: "APAC", lat: 24.8, lon: 120.96 },
      { id: "SUP-SUB-KR", name: "Suwon ABF Substrates", type: "supplier", region: "APAC", lat: 37.26, lon: 127.02 },
      { id: "PLT-OSAT-MY", name: "Penang OSAT Assembly & Test", type: "plant", region: "APAC", lat: 5.41, lon: 100.33, storage_capacity_m3: 1100 },
      { id: "DC-SJC", name: "San Jose Silicon Hub", type: "dc", region: "US-West", lat: 37.33, lon: -121.88, storage_capacity_m3: 900 },
      { id: "CUST-CLOUD", name: "Hyperscale Cloud Data Centers", type: "customer", region: "US-West", lat: 47.6, lon: -122.33 },
      { id: "CUST-EDGE", name: "Industrial Robotics OEMs", type: "customer", region: "EU-Central", lat: 50.11, lon: 8.68 },
    ],
    products: [
      { id: "AI-ACCEL-X4", name: "TensorCore AI Accelerator Card", type: "FG", family: "AI Compute", weight_kg: 1.4, volume_m3: 0.004, price: 4200 },
      { id: "IOT-GW-PRO", name: "Edge-AI Industrial Gateway", type: "FG", family: "Edge Systems", weight_kg: 0.95, volume_m3: 0.003, price: 1150 },
      { id: "DIE-4NM-WFR", name: "4nm Compute Die (Tested)", type: "RM", family: "Foundry Wafers", weight_kg: 0.04, volume_m3: 0.0001, price: 820 },
      { id: "SUB-ABF-16L", name: "16-Layer ABF Package Substrate", type: "RM", family: "Substrates", weight_kg: 0.06, volume_m3: 0.0002, price: 195 },
    ],
    location_products: [
      { location: "DC-SJC", product: "AI-ACCEL-X4", on_hand: 680, safety_stock: { method: "service_level", service_level: 0.98, demand_cv: 0.35 }, lot_sizing: { policy: "POQ", periods: 2 }, unit_value: 1850, selling_price: 4200 },
      { location: "DC-SJC", product: "IOT-GW-PRO", on_hand: 1150, safety_stock: { method: "service_level", service_level: 0.95, demand_cv: 0.24 }, lot_sizing: { policy: "POQ", periods: 2 }, unit_value: 520, selling_price: 1150 },
      { location: "PLT-OSAT-MY", product: "AI-ACCEL-X4", on_hand: 320, safety_stock: { method: "days_of_supply", days: 10 }, lot_sizing: { policy: "FIXED", fixed_qty: 250 }, unit_value: 1780 },
      { location: "PLT-OSAT-MY", product: "IOT-GW-PRO", on_hand: 500, safety_stock: { method: "days_of_supply", days: 10 }, lot_sizing: { policy: "FIXED", fixed_qty: 400 }, unit_value: 495 },
      { location: "PLT-OSAT-MY", product: "DIE-4NM-WFR", on_hand: 4800, safety_stock: { method: "days_of_supply", days: 35 }, lot_sizing: { policy: "FIXED", fixed_qty: 1500 }, unit_value: 820 },
      { location: "PLT-OSAT-MY", product: "SUB-ABF-16L", on_hand: 6200, safety_stock: { method: "days_of_supply", days: 28 }, lot_sizing: { policy: "FIXED", fixed_qty: 2000 }, unit_value: 195 },
    ],
    resources: [
      { id: "OSAT-COWOS", name: "2.5D CoWoS Packaging Line", location: "PLT-OSAT-MY", kind: "line", shifts_per_day: 3, hours_per_shift: 8, efficiency: 0.9, cost_per_hour: 1150, overtime_hours_per_day: 0 },
      { id: "OSAT-ATE", name: "Automated Burn-In & ATE Testers", location: "PLT-OSAT-MY", kind: "machine", shifts_per_day: 3, hours_per_shift: 8, efficiency: 0.88, cost_per_hour: 720 },
    ],
    production_sources: [
      {
        id: "PS-AIX4", location: "PLT-OSAT-MY", product: "AI-ACCEL-X4",
        components: [{ product: "DIE-4NM-WFR", qty: 1, scrap: 0.05 }, { product: "SUB-ABF-16L", qty: 1, scrap: 0.02 }],
        operations: [
          { seq: 10, name: "2.5D Interposer Packaging", resource: "OSAT-COWOS", setup_hours: 4.0, run_hours_per_unit: 0.14 },
          { seq: 20, name: "Thermal Burn-In & ATE Test", resource: "OSAT-ATE", setup_hours: 1.5, run_hours_per_unit: 0.11 },
        ],
        conversion_cost_per_unit: 440,
      },
      {
        id: "PS-IOTGW", location: "PLT-OSAT-MY", product: "IOT-GW-PRO",
        components: [{ product: "SUB-ABF-16L", qty: 1, scrap: 0.01 }],
        operations: [{ seq: 10, name: "Module Assembly & Test", resource: "OSAT-ATE", setup_hours: 1.5, run_hours_per_unit: 0.06 }],
        conversion_cost_per_unit: 185,
      },
    ],
    purchasing_sources: [
      { id: "PUR-WFR", supplier: "SUP-FAB-TW", product: "DIE-4NM-WFR", location: "PLT-OSAT-MY", price: 820, moq: 1000, lead_time_days: 63, lead_time_std_days: 12 },
      { id: "PUR-ABF", supplier: "SUP-SUB-KR", product: "SUB-ABF-16L", location: "PLT-OSAT-MY", price: 195, moq: 1500, lead_time_days: 42, lead_time_std_days: 7 },
    ],
    lanes: [
      { id: "LN-MY-SJC-AIR", origin: "PLT-OSAT-MY", destination: "DC-SJC", modes: [{ mode: "air", transit_days: 3, cost_per_unit: 38, co2_kg_per_unit: 9.4 }, { mode: "sea", transit_days: 21, cost_per_unit: 8, co2_kg_per_unit: 0.65 }] },
      { id: "LN-SJC-CLOUD", origin: "DC-SJC", destination: "CUST-CLOUD", modes: [{ mode: "truck_ftl", transit_days: 2, cost_per_unit: 14, co2_kg_per_unit: 1.1 }] },
      { id: "LN-MY-EDGE", origin: "PLT-OSAT-MY", destination: "CUST-EDGE", modes: [{ mode: "air", transit_days: 4, cost_per_unit: 42, co2_kg_per_unit: 10.2 }] },
    ],
    history: generateWeeklyHistory(start, 52, [
      { location: "DC-SJC", product: "AI-ACCEL-X4", base: 140, trendPerWeek: 3.4, seasonAmp: 0.16, seasonPhase: 4, seed: 501 },
      { location: "DC-SJC", product: "IOT-GW-PRO", base: 310, trendPerWeek: 2.1, seasonAmp: 0.12, seasonPhase: 8, seed: 502 },
    ]),
    demand: generateWeeklyDemand(start, 18, [
      { location: "DC-SJC", product: "AI-ACCEL-X4", base: 320, seasonAmp: 0.15, customer: "CUST-CLOUD", priority: 1 },
      { location: "DC-SJC", product: "IOT-GW-PRO", base: 420, seasonAmp: 0.1, customer: "CUST-EDGE", priority: 2 },
    ]),
  } as unknown as Dataset;
}

// ---------------------------------------------------------------------------
// 6. D2C & Quick-Commerce — Velora Botanics India
// ---------------------------------------------------------------------------
function buildD2cQuickCommerce(): Dataset {
  const start = "2026-05-04";
  return {
    settings: {
      company_name: "Velora Botanics D2C & Quick-Commerce",
      industry: "retail_omnichannel",
      currency: "INR",
      planning_start: start,
      horizon_days: 112,
      horizon_periods: 16,
      bucket: "week",
      wacc: 0.14,
      holding_spread: 0.08,
      default_service_level: 0.96,
      default_calendar: "CAL-6D",
      capacity_constrained: true,
      default_lot_policy: "POQ",
      default_lot_periods: 2,
    },
    calendars: [{ id: "CAL-6D", name: "6-Day Fulfillment & Dark Stores", workdays: [0, 1, 2, 3, 4, 5], holidays: [] }],
    locations: [
      { id: "SUP-BOTANIC", name: "Coimbatore Botanical Extracts", type: "supplier", region: "South-IN", lat: 11.01, lon: 76.95, payment_terms_days: 30 },
      { id: "SUP-PACK-IN", name: "Baddi Airless Packaging", type: "supplier", region: "North-IN", lat: 30.95, lon: 76.79, payment_terms_days: 45 },
      { id: "PLT-MUM", name: "Navi Mumbai Blending & Fill", type: "plant", region: "West-IN", lat: 19.03, lon: 73.02, storage_capacity_m3: 850 },
      { id: "DC-DARK-BLR", name: "Bengaluru Quick-Commerce Dark Hub", type: "dc", region: "South-IN", lat: 12.97, lon: 77.59, storage_capacity_m3: 420 },
      { id: "DC-DARK-DEL", name: "Gurugram Quick-Commerce Dark Hub", type: "dc", region: "North-IN", lat: 28.45, lon: 77.02, storage_capacity_m3: 450 },
      { id: "CUST-QCOM", name: "Blinkit & Zepto 10-Min Quick-Commerce", type: "customer", region: "Pan-India", lat: 19.07, lon: 72.87, payment_terms_days: 21 },
      { id: "CUST-D2C", name: "Velora D2C Web & App Direct", type: "customer", region: "Pan-India", lat: 12.97, lon: 77.59, payment_terms_days: 7 },
      { id: "CUST-MKTP", name: "Nykaa & Amazon Marketplace", type: "customer", region: "Pan-India", lat: 28.61, lon: 77.2 },
    ],
    products: [
      { id: "SERUM-VITC", name: "Vitamin C Radiance Serum 30ml", type: "FG", family: "Serums", base_uom: "EA", weight_kg: 0.14, volume_m3: 0.0005, price: 899, standard_cost: 295, shelf_life_days: 240 },
      { id: "SUNSCREEN-50", name: "Matte Mineral Sunscreen SPF50", type: "FG", family: "Sun Care", base_uom: "EA", weight_kg: 0.12, volume_m3: 0.0004, price: 649, standard_cost: 210, shelf_life_days: 270 },
      { id: "CLEANSER-OAT", name: "Gentle Oat Barrier Cleanser", type: "FG", family: "Cleansers", base_uom: "EA", weight_kg: 0.22, volume_m3: 0.0008, price: 499, standard_cost: 165, shelf_life_days: 300 },
      { id: "RM-ACTIVES", name: "Stabilized Botanical Actives Blend", type: "RM", family: "Ingredients", base_uom: "EA", weight_kg: 0.1, volume_m3: 0.0002, price: 110, standard_cost: 110 },
      { id: "PKG-PUMP", name: "UV-Shield Airless Pump Bottle", type: "PKG", family: "Packaging", base_uom: "EA", weight_kg: 0.06, volume_m3: 0.0003, price: 42, standard_cost: 42 },
    ],
    location_products: [
      { location: "DC-DARK-BLR", product: "SERUM-VITC", on_hand: 620, safety_stock: { method: "service_level", service_level: 0.97, demand_cv: 0.34 }, lot_sizing: { policy: "POQ", periods: 1 }, unit_value: 295, selling_price: 899 },
      { location: "DC-DARK-BLR", product: "SUNSCREEN-50", on_hand: 480, safety_stock: { method: "service_level", service_level: 0.96, demand_cv: 0.32 }, lot_sizing: { policy: "POQ", periods: 1 }, unit_value: 210, selling_price: 649 },
      { location: "DC-DARK-DEL", product: "SERUM-VITC", on_hand: 390, safety_stock: { method: "service_level", service_level: 0.96, demand_cv: 0.35 }, lot_sizing: { policy: "POQ", periods: 1 }, unit_value: 295, selling_price: 899 },
      { location: "DC-DARK-DEL", product: "CLEANSER-OAT", on_hand: 2150, safety_stock: { method: "service_level", service_level: 0.95, demand_cv: 0.24 }, lot_sizing: { policy: "POQ", periods: 2 }, unit_value: 165, selling_price: 499 },
      { location: "PLT-MUM", product: "SERUM-VITC", on_hand: 450, safety_stock: { method: "days_of_supply", days: 7 }, lot_sizing: { policy: "FIXED", fixed_qty: 800 }, unit_value: 280 },
      { location: "PLT-MUM", product: "SUNSCREEN-50", on_hand: 520, safety_stock: { method: "days_of_supply", days: 7 }, lot_sizing: { policy: "FIXED", fixed_qty: 900 }, unit_value: 198 },
      { location: "PLT-MUM", product: "CLEANSER-OAT", on_hand: 480, safety_stock: { method: "days_of_supply", days: 7 }, lot_sizing: { policy: "FIXED", fixed_qty: 1000 }, unit_value: 155 },
      { location: "PLT-MUM", product: "RM-ACTIVES", on_hand: 4200, safety_stock: { method: "days_of_supply", days: 18 }, lot_sizing: { policy: "FIXED", fixed_qty: 2500 }, unit_value: 110 },
      { location: "PLT-MUM", product: "PKG-PUMP", on_hand: 6500, safety_stock: { method: "days_of_supply", days: 15 }, lot_sizing: { policy: "FIXED", fixed_qty: 4000 }, unit_value: 42 },
    ],
    resources: [
      { id: "FILL-HIGHSPD", name: "High-Speed Serum Fill Line", location: "PLT-MUM", kind: "line", shifts_per_day: 2, hours_per_shift: 8, efficiency: 0.9, cost_per_hour: 4500, overtime_hours_per_day: 4 },
    ],
    production_sources: [
      {
        id: "PS-SERUM", location: "PLT-MUM", product: "SERUM-VITC",
        components: [{ product: "RM-ACTIVES", qty: 1, scrap: 0.02 }, { product: "PKG-PUMP", qty: 1, scrap: 0.01 }],
        operations: [{ seq: 10, name: "Fill, Cap & Box", resource: "FILL-HIGHSPD", setup_hours: 1.5, run_hours_per_unit: 0.014 }],
        conversion_cost_per_unit: 65,
      },
      {
        id: "PS-SUN", location: "PLT-MUM", product: "SUNSCREEN-50",
        components: [{ product: "RM-ACTIVES", qty: 0.8, scrap: 0.02 }, { product: "PKG-PUMP", qty: 1, scrap: 0.01 }],
        operations: [{ seq: 10, name: "Emulsify & Fill", resource: "FILL-HIGHSPD", setup_hours: 1.5, run_hours_per_unit: 0.012 }],
        conversion_cost_per_unit: 52,
      },
      {
        id: "PS-CLN", location: "PLT-MUM", product: "CLEANSER-OAT",
        components: [{ product: "RM-ACTIVES", qty: 0.6, scrap: 0.01 }, { product: "PKG-PUMP", qty: 1, scrap: 0.01 }],
        operations: [{ seq: 10, name: "Blend & Pack", resource: "FILL-HIGHSPD", setup_hours: 1.0, run_hours_per_unit: 0.01 }],
        conversion_cost_per_unit: 44,
      },
    ],
    purchasing_sources: [
      { id: "PUR-ACTIVES", supplier: "SUP-BOTANIC", product: "RM-ACTIVES", location: "PLT-MUM", price: 110, moq: 1500, lead_time_days: 10, lead_time_std_days: 2 },
      { id: "PUR-PUMP", supplier: "SUP-PACK-IN", product: "PKG-PUMP", location: "PLT-MUM", price: 42, moq: 3000, lead_time_days: 14, lead_time_std_days: 3 },
    ],
    lanes: [
      { id: "LN-MUM-BLR", origin: "PLT-MUM", destination: "DC-DARK-BLR", modes: [{ mode: "truck_ftl", transit_days: 2, cost_per_unit: 12, co2_kg_per_unit: 0.65 }, { mode: "air", transit_days: 1, cost_per_unit: 34, co2_kg_per_unit: 3.1 }] },
      { id: "LN-MUM-DEL", origin: "PLT-MUM", destination: "DC-DARK-DEL", modes: [{ mode: "truck_ftl", transit_days: 3, cost_per_unit: 16, co2_kg_per_unit: 0.92 }, { mode: "rail", transit_days: 4, cost_per_unit: 10, co2_kg_per_unit: 0.28 }] },
      { id: "LN-BLR-QCOM", origin: "DC-DARK-BLR", destination: "CUST-QCOM", modes: [{ mode: "courier", transit_days: 1, cost_per_unit: 18, co2_kg_per_unit: 0.32 }] },
      { id: "LN-BLR-D2C", origin: "DC-DARK-BLR", destination: "CUST-D2C", modes: [{ mode: "courier", transit_days: 2, cost_per_unit: 42, co2_kg_per_unit: 0.48 }] },
      { id: "LN-DEL-MKTP", origin: "DC-DARK-DEL", destination: "CUST-MKTP", modes: [{ mode: "truck_ltl", transit_days: 2, cost_per_unit: 22, co2_kg_per_unit: 0.55 }] },
    ],
    history: generateWeeklyHistory(start, 52, [
      { location: "DC-DARK-BLR", product: "SERUM-VITC", base: 340, trendPerWeek: 3.2, seasonAmp: 0.22, seasonPhase: 4, promoWeeks: [12, 24, 38, 44, 48], promoLift: 0.65, seed: 601 },
      { location: "DC-DARK-BLR", product: "SUNSCREEN-50", base: 290, trendPerWeek: 2.5, seasonAmp: 0.35, seasonPhase: 10, promoWeeks: [16, 20, 44], promoLift: 0.5, seed: 602 },
      { location: "DC-DARK-DEL", product: "SERUM-VITC", base: 310, trendPerWeek: 2.8, seasonAmp: 0.2, seasonPhase: 6, promoWeeks: [12, 38, 44], promoLift: 0.6, seed: 603 },
      { location: "DC-DARK-DEL", product: "CLEANSER-OAT", base: 180, trendPerWeek: 1.0, seasonAmp: 0.14, seasonPhase: 2, promoWeeks: [24, 44], promoLift: 0.35, seed: 604 },
    ]),
    demand: generateWeeklyDemand(start, 16, [
      { location: "DC-DARK-BLR", product: "SERUM-VITC", base: 490, seasonAmp: 0.2, customer: "CUST-QCOM", priority: 1 },
      { location: "DC-DARK-BLR", product: "SUNSCREEN-50", base: 420, seasonAmp: 0.28, customer: "CUST-D2C", priority: 1 },
      { location: "DC-DARK-DEL", product: "SERUM-VITC", base: 440, seasonAmp: 0.18, customer: "CUST-MKTP", priority: 2 },
      { location: "DC-DARK-DEL", product: "CLEANSER-OAT", base: 170, seasonAmp: 0.12, customer: "CUST-MKTP", priority: 3 },
    ]),
  } as unknown as Dataset;
}

// ---------------------------------------------------------------------------
// 7. Wholesale Distribution & Working Capital — Bharat TradeLink
// ---------------------------------------------------------------------------
function buildWholesaleDistributor(): Dataset {
  const start = "2026-05-04";
  return {
    settings: {
      company_name: "Bharat TradeLink Wholesale Distribution",
      industry: "wholesale_distribution",
      currency: "INR",
      planning_start: start,
      horizon_days: 112,
      horizon_periods: 16,
      bucket: "week",
      wacc: 0.13,
      holding_spread: 0.06,
      default_service_level: 0.94,
      default_calendar: "CAL-6D",
      capacity_constrained: false,
      default_lot_policy: "EOQ",
    },
    calendars: [{ id: "CAL-6D", name: "6-Day Wholesale Trade", workdays: [0, 1, 2, 3, 4, 5], holidays: [] }],
    locations: [
      { id: "SUP-ELEC-OEM", name: "Havells & Crompton OEM Mills", type: "supplier", region: "North-IN", lat: 28.53, lon: 77.39, payment_terms_days: 30 },
      { id: "SUP-WIRE-OEM", name: "Polycab Halol Cable Plant", type: "supplier", region: "West-IN", lat: 22.5, lon: 73.47, payment_terms_days: 35 },
      { id: "DC-AHD", name: "Ahmedabad Central C&F Depot", type: "dc", region: "West-IN", lat: 23.02, lon: 72.57, storage_capacity_m3: 2400 },
      { id: "DC-PUN", name: "Pune Regional Distribution Hub", type: "dc", region: "West-IN", lat: 18.52, lon: 73.85, storage_capacity_m3: 1600 },
      { id: "CUST-DEALER-W", name: "Gujarat Electrical Dealers Assn.", type: "customer", region: "West-IN", lat: 21.17, lon: 72.83, payment_terms_days: 45 },
      { id: "CUST-INFRA", name: "Deccan EPC & Infra Contractors", type: "customer", region: "South-IN", lat: 17.38, lon: 78.48, payment_terms_days: 60 },
    ],
    products: [
      { id: "MCB-32A-DP", name: "32A Double-Pole Industrial MCB", type: "FG", family: "Switchgear", base_uom: "EA", weight_kg: 0.35, volume_m3: 0.001, price: 620, standard_cost: 410 },
      { id: "CABLE-4C-16", name: "4-Core 16sqmm Armoured Cable (100m)", type: "FG", family: "Cables", base_uom: "RL", weight_kg: 28.0, volume_m3: 0.06, price: 14800, standard_cost: 11200 },
      { id: "LED-BAY-150W", name: "150W Industrial High-Bay LED", type: "FG", family: "Lighting", base_uom: "EA", weight_kg: 3.2, volume_m3: 0.015, price: 4950, standard_cost: 3250 },
    ],
    location_products: [
      { location: "DC-AHD", product: "MCB-32A-DP", on_hand: 3400, safety_stock: { method: "service_level", service_level: 0.95, demand_cv: 0.22 }, lot_sizing: { policy: "POQ", periods: 3 }, unit_value: 410, selling_price: 620 },
      { location: "DC-AHD", product: "CABLE-4C-16", on_hand: 480, safety_stock: { method: "service_level", service_level: 0.94, demand_cv: 0.25 }, lot_sizing: { policy: "POQ", periods: 2 }, unit_value: 11200, selling_price: 14800 },
      { location: "DC-AHD", product: "LED-BAY-150W", on_hand: 1950, safety_stock: { method: "service_level", service_level: 0.92, demand_cv: 0.28 }, lot_sizing: { policy: "POQ", periods: 3 }, unit_value: 3250, selling_price: 4950 },
      { location: "DC-PUN", product: "MCB-32A-DP", on_hand: 1200, safety_stock: { method: "service_level", service_level: 0.95, demand_cv: 0.24 }, lot_sizing: { policy: "POQ", periods: 2 }, unit_value: 410, selling_price: 620 },
      { location: "DC-PUN", product: "CABLE-4C-16", on_hand: 145, safety_stock: { method: "service_level", service_level: 0.94, demand_cv: 0.26 }, lot_sizing: { policy: "POQ", periods: 2 }, unit_value: 11200, selling_price: 14800 },
    ],
    purchasing_sources: [
      { id: "PUR-MCB", supplier: "SUP-ELEC-OEM", product: "MCB-32A-DP", location: "DC-AHD", price: 410, moq: 500, lead_time_days: 12, lead_time_std_days: 3 },
      { id: "PUR-LED", supplier: "SUP-ELEC-OEM", product: "LED-BAY-150W", location: "DC-AHD", price: 3250, moq: 150, lead_time_days: 18, lead_time_std_days: 4 },
      { id: "PUR-CABLE", supplier: "SUP-WIRE-OEM", product: "CABLE-4C-16", location: "DC-AHD", price: 11200, moq: 40, lead_time_days: 10, lead_time_std_days: 2 },
    ],
    lanes: [
      { id: "LN-AHD-PUN", origin: "DC-AHD", destination: "DC-PUN", modes: [{ mode: "truck_ftl", transit_days: 2, cost_per_unit: 45, co2_kg_per_unit: 0.85 }, { mode: "rail", transit_days: 3, cost_per_unit: 28, co2_kg_per_unit: 0.25 }] },
      { id: "LN-AHD-DEAL", origin: "DC-AHD", destination: "CUST-DEALER-W", modes: [{ mode: "truck_ltl", transit_days: 1, cost_per_unit: 32, co2_kg_per_unit: 0.45 }] },
      { id: "LN-PUN-INFRA", origin: "DC-PUN", destination: "CUST-INFRA", modes: [{ mode: "truck_ftl", transit_days: 2, cost_per_unit: 65, co2_kg_per_unit: 1.1 }] },
    ],
    history: generateWeeklyHistory(start, 52, [
      { location: "DC-AHD", product: "MCB-32A-DP", base: 420, trendPerWeek: 1.4, seasonAmp: 0.16, seasonPhase: 3, seed: 701 },
      { location: "DC-AHD", product: "CABLE-4C-16", base: 52, trendPerWeek: 0.25, seasonAmp: 0.18, seasonPhase: 7, seed: 702 },
      { location: "DC-AHD", product: "LED-BAY-150W", base: 65, trendPerWeek: 0.2, seasonAmp: 0.12, seasonPhase: 12, seed: 703 },
      { location: "DC-PUN", product: "MCB-32A-DP", base: 260, trendPerWeek: 1.1, seasonAmp: 0.15, seasonPhase: 5, seed: 704 },
    ]),
    demand: generateWeeklyDemand(start, 16, [
      { location: "DC-AHD", product: "MCB-32A-DP", base: 460, seasonAmp: 0.14, customer: "CUST-DEALER-W", priority: 1 },
      { location: "DC-AHD", product: "CABLE-4C-16", base: 58, seasonAmp: 0.15, customer: "CUST-DEALER-W", priority: 1 },
      { location: "DC-AHD", product: "LED-BAY-150W", base: 55, seasonAmp: 0.1, customer: "CUST-DEALER-W", priority: 2 },
      { location: "DC-PUN", product: "MCB-32A-DP", base: 290, seasonAmp: 0.12, customer: "CUST-INFRA", priority: 1 },
      { location: "DC-PUN", product: "CABLE-4C-16", base: 34, seasonAmp: 0.14, customer: "CUST-INFRA", priority: 1 },
    ]),
  } as unknown as Dataset;
}

// ---------------------------------------------------------------------------
// 8. Aerospace & MRO Critical Spares — AeroTurbine MRO
// ---------------------------------------------------------------------------
function buildAerospaceMroSpares(): Dataset {
  const start = "2026-05-04";
  // Build authentic lumpy/intermittent weekly demand history (many zero weeks + sudden AOG spikes)
  const sparesHistory: NonNullable<Dataset["history"]> = [];
  const specs = [
    { loc: "DC-DFW", prod: "BLADE-HPT-S2", activeWeeks: [3, 11, 19, 27, 34, 41, 47, 50], qty: [4, 2, 6, 3, 2, 8, 2, 4] },
    { loc: "DC-DFW", prod: "ACT-HYD-900", activeWeeks: [6, 15, 22, 31, 40, 48], qty: [2, 1, 3, 2, 4, 2] },
    { loc: "DC-FRA", prod: "SENS-EGT-PRO", activeWeeks: [2, 8, 14, 20, 26, 32, 38, 44, 49], qty: [6, 4, 8, 5, 6, 10, 4, 6, 5] },
    { loc: "DC-FRA", prod: "SEAL-BRG-KIT", activeWeeks: [1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 31, 34, 37, 40, 43, 46, 49, 51], qty: [12, 14, 10, 15, 11, 13, 12, 16, 10, 14, 13, 12, 15, 11, 14, 13, 12, 16] },
  ];
  for (const sp of specs) {
    const map = new Map(sp.activeWeeks.map((w, i) => [w, sp.qty[i]]));
    for (let w = 0; w < 52; w++) {
      sparesHistory.push({
        location: sp.loc,
        product: sp.prod,
        date: addDaysIso(start, -(52 - w) * 7),
        qty: map.get(w) ?? 0,
        promo: false,
        stockout: false,
        lost_qty: 0,
        from_journal: false,
      });
    }
  }

  return {
    settings: {
      company_name: "AeroTurbine MRO & Critical Spares",
      industry: "hightech_aero",
      currency: "USD",
      planning_start: start,
      horizon_days: 112,
      horizon_periods: 16,
      bucket: "week",
      wacc: 0.11,
      holding_spread: 0.06,
      default_service_level: 0.99,
      default_calendar: "CAL-7D",
      capacity_constrained: false,
      default_lot_policy: "L4L",
    },
    calendars: [{ id: "CAL-7D", name: "24/7 AOG Spares Desk", workdays: [0, 1, 2, 3, 4, 5, 6], holidays: [] }],
    locations: [
      { id: "SUP-SUPERALLOY", name: "Sheffield Nickel Superalloy Forge", type: "supplier", region: "EU-UK", lat: 53.38, lon: -1.47, payment_terms_days: 45 },
      { id: "SUP-AVIONICS", name: "Toulouse Precision Avionics", type: "supplier", region: "EU-West", lat: 43.6, lon: 1.44, payment_terms_days: 30 },
      { id: "DC-DFW", name: "Dallas-Fort Worth AOG Hub", type: "dc", region: "US-South", lat: 32.89, lon: -97.04, storage_capacity_m3: 900 },
      { id: "DC-FRA", name: "Frankfurt Lufthansa MRO Vault", type: "dc", region: "EU-Central", lat: 50.03, lon: 8.57, storage_capacity_m3: 850 },
      { id: "CUST-AIR-US", name: "North American Fleet Hangars", type: "customer", region: "US-South", lat: 33.64, lon: -84.42, payment_terms_days: 30 },
      { id: "CUST-AIR-EU", name: "European Line Maintenance Bases", type: "customer", region: "EU-Central", lat: 48.35, lon: 11.78, payment_terms_days: 30 },
    ],
    products: [
      { id: "BLADE-HPT-S2", name: "Stage-2 Single-Crystal HPT Blade", type: "FG", family: "Hot Section", base_uom: "EA", weight_kg: 1.8, volume_m3: 0.004, price: 14500, standard_cost: 9200 },
      { id: "ACT-HYD-900", name: "Thrust-Reverser Hydraulic Actuator", type: "FG", family: "Hydraulics", base_uom: "EA", weight_kg: 11.5, volume_m3: 0.025, price: 22400, standard_cost: 15100 },
      { id: "SENS-EGT-PRO", name: "Exhaust Gas Temp Thermocouple Probe", type: "FG", family: "Avionics", base_uom: "EA", weight_kg: 0.65, volume_m3: 0.002, price: 3800, standard_cost: 2150 },
      { id: "SEAL-BRG-KIT", name: "Main Shaft Carbon Bearing Seal Kit", type: "FG", family: "Consumables", base_uom: "KIT", weight_kg: 0.9, volume_m3: 0.003, price: 1450, standard_cost: 760 },
    ],
    location_products: [
      { location: "DC-DFW", product: "BLADE-HPT-S2", on_hand: 6, safety_stock: { method: "fixed", qty: 12 }, lot_sizing: { policy: "L4L" }, unit_value: 9200, selling_price: 14500 },
      { location: "DC-DFW", product: "ACT-HYD-900", on_hand: 3, safety_stock: { method: "fixed", qty: 6 }, lot_sizing: { policy: "L4L" }, unit_value: 15100, selling_price: 22400 },
      { location: "DC-FRA", product: "SENS-EGT-PRO", on_hand: 14, safety_stock: { method: "fixed", qty: 16 }, lot_sizing: { policy: "POQ", periods: 2 }, unit_value: 2150, selling_price: 3800 },
      { location: "DC-FRA", product: "SEAL-BRG-KIT", on_hand: 48, safety_stock: { method: "fixed", qty: 30 }, lot_sizing: { policy: "POQ", periods: 3 }, unit_value: 760, selling_price: 1450 },
    ],
    purchasing_sources: [
      { id: "PUR-BLADE", supplier: "SUP-SUPERALLOY", product: "BLADE-HPT-S2", location: "DC-DFW", price: 9200, moq: 4, lead_time_days: 56, lead_time_std_days: 10 },
      { id: "PUR-ACT", supplier: "SUP-AVIONICS", product: "ACT-HYD-900", location: "DC-DFW", price: 15100, moq: 2, lead_time_days: 42, lead_time_std_days: 8 },
      { id: "PUR-SENS", supplier: "SUP-AVIONICS", product: "SENS-EGT-PRO", location: "DC-FRA", price: 2150, moq: 10, lead_time_days: 28, lead_time_std_days: 5 },
      { id: "PUR-SEAL", supplier: "SUP-SUPERALLOY", product: "SEAL-BRG-KIT", location: "DC-FRA", price: 760, moq: 20, lead_time_days: 21, lead_time_std_days: 4 },
    ],
    lanes: [
      { id: "LN-DFW-US", origin: "DC-DFW", destination: "CUST-AIR-US", modes: [{ mode: "air", transit_days: 1, cost_per_unit: 180, co2_kg_per_unit: 14.5 }] },
      { id: "LN-FRA-EU", origin: "DC-FRA", destination: "CUST-AIR-EU", modes: [{ mode: "air", transit_days: 1, cost_per_unit: 140, co2_kg_per_unit: 9.8 }, { mode: "truck_ftl", transit_days: 2, cost_per_unit: 45, co2_kg_per_unit: 1.4 }] },
    ],
    history: sparesHistory,
    demand: [
      // Sparse intermittent forecast & firm AOG orders tracking the 52-week history rates
      // (BLADE-HPT-S2: 31/52w = 0.60/wk, ACT-HYD-900: 14/52w = 0.27/wk, SENS-EGT-PRO: 54/52w = 1.04/wk, SEAL-BRG-KIT: 233/52w = 4.48/wk).
      ...([
        { loc: "DC-DFW", prod: "BLADE-HPT-S2", cust: "CUST-AIR-US", pri: 1, fc: [[0, 2, 28], [4, 2, 28], [8, 2, 21], [11, 2, 21], [14, 2, 14]], so: [[0, 2], [2, 1]] },
        { loc: "DC-DFW", prod: "ACT-HYD-900", cust: "CUST-AIR-US", pri: 1, fc: [[0, 2, 56], [8, 2, 56]], so: [[0, 1]] },
        { loc: "DC-FRA", prod: "SENS-EGT-PRO", cust: "CUST-AIR-EU", pri: 1, fc: [[0, 4, 28], [4, 3, 28], [8, 4, 21], [11, 3, 21], [14, 3, 14]], so: [[0, 2], [1, 2]] },
        { loc: "DC-FRA", prod: "SEAL-BRG-KIT", cust: "CUST-AIR-EU", pri: 2, fc: [[0, 9, 14], [2, 9, 14], [4, 9, 14], [6, 9, 14], [8, 9, 14], [10, 9, 14], [12, 9, 14], [14, 9, 14]], so: [[0, 3], [1, 2], [2, 3], [3, 2]] },
      ] as const).flatMap((sp) => {
        const rows: NonNullable<Dataset["demand"]> = [];
        for (const [w, qty, period_days] of sp.fc) {
          rows.push({
            id: `FC-${sp.prod}-${w + 1}`,
            kind: "forecast",
            location: sp.loc,
            product: sp.prod,
            date: addDaysIso(start, w * 7),
            qty,
            priority: 5,
            period_days,
            complete_delivery: false,
            customer_ref: sp.cust,
            discount: 0,
            released: true,
          });
        }
        for (const [w, qty] of sp.so) {
          rows.push({
            id: `SO-${sp.prod}-${w + 1}`,
            kind: "sales_order",
            location: sp.loc,
            product: sp.prod,
            date: addDaysIso(start, w * 7 + 2),
            qty,
            priority: sp.pri,
            complete_delivery: false,
            customer_ref: `PO-${sp.cust}-${w + 1}`,
            discount: 0,
            released: true,
          });
        }
        return rows;
      }),
    ],
  } as unknown as Dataset;
}

// ---------------------------------------------------------------------------
// 9. Specialty Chemicals & Batch Process — NordChem Coatings
// ---------------------------------------------------------------------------
function buildSpecialtyChemicals(): Dataset {
  const start = "2026-05-04";
  return {
    settings: {
      company_name: "NordChem Specialty Coatings & Batch Process",
      industry: "process_pharma",
      currency: "EUR",
      planning_start: start,
      horizon_days: 112,
      horizon_periods: 16,
      bucket: "week",
      wacc: 0.1,
      holding_spread: 0.05,
      default_service_level: 0.96,
      default_calendar: "CAL-7D",
      capacity_constrained: true,
      default_lot_policy: "FIXED",
      default_lot_qty: 200,
    },
    calendars: [{ id: "CAL-7D", name: "24/7 Chemical Reactor Campaign", workdays: [0, 1, 2, 3, 4, 5, 6], holidays: [] }],
    locations: [
      { id: "SUP-BASF-DE", name: "Ludwigshafen Polymer Monomers", type: "supplier", region: "EU-Central", lat: 49.48, lon: 8.44, payment_terms_days: 45 },
      { id: "SUP-TIO2-FI", name: "Pori Titanium Dioxide Refinery", type: "supplier", region: "EU-Nordic", lat: 61.48, lon: 21.79, payment_terms_days: 30 },
      { id: "PLT-RTM", name: "Rotterdam Reactor & Drum Plant", type: "plant", region: "EU-West", lat: 51.92, lon: 4.47, storage_capacity_m3: 3200 },
      { id: "DC-ANT", name: "Antwerp Hazmat Distribution Terminal", type: "dc", region: "EU-West", lat: 51.22, lon: 4.4, storage_capacity_m3: 2200 },
      { id: "CUST-SHIPYD", name: "North Sea Marine Shipyards", type: "customer", region: "EU-Nordic", lat: 53.55, lon: 9.99, payment_terms_days: 45 },
      { id: "CUST-WIND", name: "Offshore Wind Blade OEMs", type: "customer", region: "EU-Nordic", lat: 55.67, lon: 12.56, payment_terms_days: 60 },
    ],
    products: [
      { id: "EPOXY-MAR-200", name: "Marine Anti-Corrosive Epoxy (200L Drum)", type: "FG", family: "Marine Coatings", base_uom: "DRUM", weight_kg: 220, volume_m3: 0.25, price: 1180, standard_cost: 690, shelf_life_days: 180 },
      { id: "RESIN-BLD-200", name: "Wind-Blade Infusion Resin (200L Drum)", type: "FG", family: "Composites", base_uom: "DRUM", weight_kg: 210, volume_m3: 0.25, price: 1540, standard_cost: 920, shelf_life_days: 120 },
      { id: "RM-MONOMER", name: "Bisphenol-A Epoxy Monomer (Bulk)", type: "RM", family: "Feedstock", base_uom: "KG", weight_kg: 1.0, volume_m3: 0.001, price: 2.6, standard_cost: 2.6 },
      { id: "RM-TIO2-PIG", name: "Rutile TiO2 White Pigment", type: "RM", family: "Pigments", base_uom: "KG", weight_kg: 1.0, volume_m3: 0.0008, price: 3.4, standard_cost: 3.4 },
    ],
    location_products: [
      { location: "DC-ANT", product: "EPOXY-MAR-200", on_hand: 310, safety_stock: { method: "service_level", service_level: 0.96, demand_cv: 0.22 }, lot_sizing: { policy: "FIXED", fixed_qty: 120 }, unit_value: 690, selling_price: 1180 },
      { location: "DC-ANT", product: "RESIN-BLD-200", on_hand: 240, safety_stock: { method: "service_level", service_level: 0.97, demand_cv: 0.25 }, lot_sizing: { policy: "FIXED", fixed_qty: 100 }, unit_value: 920, selling_price: 1540 },
      { location: "PLT-RTM", product: "EPOXY-MAR-200", on_hand: 140, safety_stock: { method: "days_of_supply", days: 10 }, lot_sizing: { policy: "FIXED", fixed_qty: 150 }, unit_value: 660 },
      { location: "PLT-RTM", product: "RESIN-BLD-200", on_hand: 110, safety_stock: { method: "days_of_supply", days: 10 }, lot_sizing: { policy: "FIXED", fixed_qty: 120 }, unit_value: 880 },
      { location: "PLT-RTM", product: "RM-MONOMER", on_hand: 48000, safety_stock: { method: "days_of_supply", days: 20 }, lot_sizing: { policy: "FIXED", fixed_qty: 24000 }, unit_value: 2.6 },
      { location: "PLT-RTM", product: "RM-TIO2-PIG", on_hand: 18500, safety_stock: { method: "days_of_supply", days: 20 }, lot_sizing: { policy: "FIXED", fixed_qty: 10000 }, unit_value: 3.4 },
    ],
    batches: [
      { id: "BATCH-RTM-2604A", product: "EPOXY-MAR-200", made_on: "2026-04-12", expires_on: "2026-05-24", supplier_batch: "BASF-M882" },
      { id: "BATCH-RTM-2604B", product: "RESIN-BLD-200", made_on: "2026-04-20", expires_on: "2026-08-18", supplier_batch: "BASF-M914" },
    ],
    resources: [
      { id: "REACTOR-R1", name: "Stainless Batch Reactor R1 (25kL)", location: "PLT-RTM", kind: "line", shifts_per_day: 3, hours_per_shift: 8, efficiency: 0.9, cost_per_hour: 680, overtime_hours_per_day: 0 },
    ],
    production_sources: [
      {
        id: "PS-EPOXY", location: "PLT-RTM", product: "EPOXY-MAR-200",
        components: [{ product: "RM-MONOMER", qty: 140, scrap: 0.02 }, { product: "RM-TIO2-PIG", qty: 45, scrap: 0.01 }],
        operations: [{ seq: 10, name: "Polymerization & Solvent Flush", resource: "REACTOR-R1", setup_hours: 4.5, run_hours_per_unit: 0.16 }],
        conversion_cost_per_unit: 145,
      },
      {
        id: "PS-RESIN", location: "PLT-RTM", product: "RESIN-BLD-200",
        components: [{ product: "RM-MONOMER", qty: 165, scrap: 0.02 }],
        operations: [{ seq: 10, name: "Vacuum Degas & Drum Fill", resource: "REACTOR-R1", setup_hours: 4.0, run_hours_per_unit: 0.19 }],
        conversion_cost_per_unit: 190,
      },
    ],
    purchasing_sources: [
      { id: "PUR-MONO", supplier: "SUP-BASF-DE", product: "RM-MONOMER", location: "PLT-RTM", price: 2.6, moq: 12000, lead_time_days: 10, lead_time_std_days: 2 },
      { id: "PUR-TIO2", supplier: "SUP-TIO2-FI", product: "RM-TIO2-PIG", location: "PLT-RTM", price: 3.4, moq: 6000, lead_time_days: 14, lead_time_std_days: 3 },
    ],
    lanes: [
      { id: "LN-RTM-ANT", origin: "PLT-RTM", destination: "DC-ANT", modes: [{ mode: "truck_ftl", transit_days: 1, cost_per_unit: 24, co2_kg_per_unit: 4.2 }, { mode: "rail", transit_days: 2, cost_per_unit: 15, co2_kg_per_unit: 1.1 }] },
      { id: "LN-ANT-SHIP", origin: "DC-ANT", destination: "CUST-SHIPYD", modes: [{ mode: "truck_ftl", transit_days: 2, cost_per_unit: 46, co2_kg_per_unit: 9.8 }, { mode: "sea", transit_days: 4, cost_per_unit: 21, co2_kg_per_unit: 1.9 }] },
      { id: "LN-ANT-WIND", origin: "DC-ANT", destination: "CUST-WIND", modes: [{ mode: "truck_ftl", transit_days: 3, cost_per_unit: 54, co2_kg_per_unit: 12.4 }, { mode: "sea", transit_days: 5, cost_per_unit: 26, co2_kg_per_unit: 2.3 }] },
    ],
    history: generateWeeklyHistory(start, 52, [
      { location: "DC-ANT", product: "EPOXY-MAR-200", base: 115, trendPerWeek: 0.7, seasonAmp: 0.18, seasonPhase: 6, seed: 801 },
      { location: "DC-ANT", product: "RESIN-BLD-200", base: 88, trendPerWeek: 0.9, seasonAmp: 0.2, seasonPhase: 10, seed: 802 },
    ]),
    demand: generateWeeklyDemand(start, 16, [
      { location: "DC-ANT", product: "EPOXY-MAR-200", base: 135, seasonAmp: 0.16, customer: "CUST-SHIPYD", priority: 1 },
      { location: "DC-ANT", product: "RESIN-BLD-200", base: 112, seasonAmp: 0.18, customer: "CUST-WIND", priority: 1 },
    ]),
  } as unknown as Dataset;
}

export const INDUSTRY_PACKS: IndustryPackMeta[] = [
  {
    name: "pharma_cold_chain",
    industry: "Pharma & Life Sciences",
    tagline: "Refrigerated injectables with short shelf lives, sold in lots by expiry date.",
    highlights: [],
    build: buildPharmaColdChain,
  },
  {
    name: "auto_tier1_ev",
    industry: "Automotive EV",
    tagline: "Inverters in two assembly steps on busy lines, for two car makers.",
    highlights: [],
    build: buildAutoTier1Ev,
  },
  {
    name: "apparel_omnichannel",
    industry: "Apparel & Retail",
    tagline: "Seasonal clothing sold through shops and online, sewn in one cell.",
    highlights: [],
    build: buildApparelOmnichannel,
  },
  {
    name: "cpg_fresh_dairy",
    industry: "Fresh CPG & Food",
    tagline: "Yogurt and milk that keep for days, and grocery promotions.",
    highlights: [],
    build: buildCpgFreshDairy,
  },
  {
    name: "semicon_electronics",
    industry: "Semiconductors & AI",
    tagline: "Wafers ordered 63 days ahead, and a choice of air or sea freight.",
    highlights: [],
    build: buildSemiconElectronics,
  },
  {
    name: "d2c_quick_commerce",
    industry: "D2C & Quick-Commerce",
    tagline: "Cosmetics sold online and through city hubs, with flash sales.",
    highlights: [],
    build: buildD2cQuickCommerce,
  },
  {
    name: "wholesale_distributor",
    industry: "Wholesale & Distribution",
    tagline: "No factory: a wholesaler with depots, stock and customer credit.",
    highlights: [],
    build: buildWholesaleDistributor,
  },
  {
    name: "aerospace_mro_spares",
    industry: "Aerospace & MRO Spares",
    tagline: "Spares that sell rarely and in lumps, on lead times of up to 56 days.",
    highlights: [],
    build: buildAerospaceMroSpares,
  },
  {
    name: "specialty_chemicals",
    industry: "Chemicals & Batch Process",
    tagline: "Coatings made in batches on one reactor, traced by lot.",
    highlights: [],
    build: buildSpecialtyChemicals,
  },
];

export const INDUSTRY_PACK_MAP = new Map(INDUSTRY_PACKS.map((p) => [p.name, p]));

