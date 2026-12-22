/**
 * Pure 10-Minute MSME Onboarding Transformer (Section 3).
 * Turns a plain-English company profile + product rows + stock/sales into a complete,
 * schema-valid Dataset with zero blocking errors so MSMEs get a live plan immediately.
 */
import type { Dataset } from "../api/types";
import type { IndustryType } from "./industryProfile";

export interface MsmeProductRow {
  sku: string;
  name: string;
  kind: "finished" | "raw";
  uom: string;
  sellingPrice: number;
  unitCost: number;
  onHand: number;
  weeklySales: number;
  leadTimeDays: number;
  supplierName: string;
  rawMaterialSku?: string;
  qtyPerUnit?: number;
}

export interface MsmeOnboardingInput {
  companyName: string;
  industry?: IndustryType;
  currency: string;
  region: string;
  taxId: string;
  gstRatePct: number;
  plantName: string;
  customerName: string;
  customerRegion: string;
  customerTaxId: string;
  planningStart: string;
  products: MsmeProductRow[];
}

export const STARTER_FACTORY_PRODUCTS: MsmeProductRow[] = [
  {
    sku: "FG-MIXER-500",
    name: "500W Kitchen Mixer",
    kind: "finished",
    uom: "EA",
    sellingPrice: 2450,
    unitCost: 1480,
    onHand: 180,
    weeklySales: 140,
    leadTimeDays: 2,
    supplierName: "In-house Plant",
    rawMaterialSku: "RM-MOTOR-500",
    qtyPerUnit: 1,
  },
  {
    sku: "FG-KETTLE-15",
    name: "1.5L Steel Electric Kettle",
    kind: "finished",
    uom: "EA",
    sellingPrice: 1290,
    unitCost: 760,
    onHand: 220,
    weeklySales: 190,
    leadTimeDays: 2,
    supplierName: "In-house Plant",
    rawMaterialSku: "RM-ELEMENT-15",
    qtyPerUnit: 1,
  },
  {
    sku: "FG-IRON-DRY",
    name: "1000W Dry Iron",
    kind: "finished",
    uom: "EA",
    sellingPrice: 890,
    unitCost: 510,
    onHand: 460,
    weeklySales: 75,
    leadTimeDays: 1,
    supplierName: "In-house Plant",
    rawMaterialSku: "RM-ELEMENT-15",
    qtyPerUnit: 1,
  },
  {
    sku: "RM-MOTOR-500",
    name: "500W Copper Motor Core",
    kind: "raw",
    uom: "EA",
    sellingPrice: 0,
    unitCost: 680,
    onHand: 120,
    weeklySales: 0,
    leadTimeDays: 10,
    supplierName: "Shree Winding Works",
  },
  {
    sku: "RM-ELEMENT-15",
    name: "Heating Element Assembly",
    kind: "raw",
    uom: "EA",
    sellingPrice: 0,
    unitCost: 210,
    onHand: 260,
    weeklySales: 0,
    leadTimeDays: 7,
    supplierName: "Bharat Thermal Components",
  },
];

function slugId(prefix: string, raw: string, fallbackIdx: number): string {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 18);
  return cleaned || `${prefix}-${fallbackIdx + 1}`;
}

function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Parse tab-separated Excel/Sheets paste or comma-separated CSV rows into MSME product rows. */
export function parsePastedProducts(text: string): MsmeProductRow[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return [];
  const sep = lines[0].includes("\t") ? "\t" : ",";
  const firstCols = lines[0].split(sep).map((c) => c.trim().toLowerCase());
  const hasHeader = firstCols.some((c) => /sku|name|product|item|stock|price|cost|sales/.test(c));
  const dataLines = hasHeader ? lines.slice(1) : lines;
  const rows: MsmeProductRow[] = [];

  for (let i = 0; i < dataLines.length; i++) {
    const cols = dataLines[i].split(sep).map((c) => c.trim().replace(/^"|"$/g, ""));
    if (cols.length < 2) continue;
    const sku = cols[0] || `SKU-${i + 1}`;
    const name = cols[1] || sku;
    const kindRaw = (cols[2] || "").toLowerCase();
    const kind: "finished" | "raw" = /raw|rm|mat|comp|part/.test(kindRaw) ? "raw" : "finished";
    const sellingPrice = Math.max(0, Number(cols[3]) || 0);
    const unitCost = Math.max(0, Number(cols[4]) || Math.round(sellingPrice * 0.6));
    const onHand = Math.max(0, Number(cols[5]) || 0);
    const weeklySales = Math.max(0, Number(cols[6]) || 0);
    const leadTimeDays = Math.max(1, Number(cols[7]) || (kind === "raw" ? 7 : 2));
    const supplierName = cols[8] || (kind === "raw" ? "Primary Supplier" : "In-house Plant");
    rows.push({
      sku,
      name,
      kind,
      uom: "EA",
      sellingPrice,
      unitCost,
      onHand,
      weeklySales,
      leadTimeDays,
      supplierName,
    });
  }
  return rows;
}

/** Build a complete, schema-valid Dataset ready for immediate live MRP, forecasting, and GST billing. */
export function buildMsmeDataset(input: MsmeOnboardingInput): Dataset {
  const start = input.planningStart || new Date().toISOString().slice(0, 10);
  const currency = (input.currency || "INR").trim().toUpperCase();
  const gstRate = Math.max(0, Math.min(0.5, (input.gstRatePct ?? 18) / 100));
  const plantId = "PLT-MAIN";
  const custId = "CUST-MAIN";

  const rows = (input.products ?? []).filter((p) => p.sku.trim() || p.name.trim());
  const effectiveRows = rows.length > 0 ? rows : STARTER_FACTORY_PRODUCTS;

  // Deduplicate suppliers for raw materials
  const supplierMap = new Map<string, string>(); // supplierName -> locationId
  for (const r of effectiveRows) {
    if (r.kind === "raw") {
      const sName = (r.supplierName || "Primary Supplier").trim();
      if (!supplierMap.has(sName)) {
        supplierMap.set(sName, `SUP-${slugId("SUP", sName, supplierMap.size)}`);
      }
    }
  }
  if (supplierMap.size === 0) {
    supplierMap.set("Primary Supplier", "SUP-PRIMARY");
  }

  const locations = [
    {
      id: plantId,
      name: input.plantName.trim() || "Main Factory & Warehouse",
      type: "plant" as const,
      region: input.region.trim() || "Maharashtra",
      address: input.region.trim() || "Industrial Estate",
      tax_id: input.taxId.trim() || "",
      entity: "",
      calendar: "CAL-6D",
      storage_capacity_m3: null,
      handling_cost_per_unit: 0,
      pick_pack_workdays: 0,
      loading_workdays: 0,
    },
    {
      id: custId,
      name: input.customerName.trim() || "Primary Trade Customers",
      type: "customer" as const,
      region: input.customerRegion.trim() || input.region.trim() || "Maharashtra",
      address: input.customerRegion.trim() || "Trade Market",
      tax_id: input.customerTaxId.trim() || "",
      entity: "",
      calendar: "CAL-6D",
      storage_capacity_m3: null,
      handling_cost_per_unit: 0,
      pick_pack_workdays: 0,
      loading_workdays: 0,
    },
    ...[...supplierMap.entries()].map(([sName, sId]) => ({
      id: sId,
      name: sName,
      type: "supplier" as const,
      region: input.region.trim() || "Maharashtra",
      address: sName,
      tax_id: "",
      entity: "",
      calendar: "CAL-6D",
      storage_capacity_m3: null,
      handling_cost_per_unit: 0,
      pick_pack_workdays: 0,
      loading_workdays: 0,
    })),
  ];

  const products = effectiveRows.map((r, i) => ({
    id: slugId("SKU", r.sku || r.name, i),
    name: r.name.trim() || r.sku.trim(),
    type: (r.kind === "raw" ? "RM" : "FG") as "RM" | "FG",
    base_uom: r.uom || "EA",
    family: r.kind === "raw" ? "Raw Materials" : "Finished Goods",
    weight_kg: 1,
    volume_m3: 0.01,
    standard_cost: Math.max(1, Number(r.unitCost) || 100),
    price: r.kind === "finished" ? Math.max(1, Number(r.sellingPrice) || Math.round((r.unitCost || 100) * 1.5)) : null,
    shelf_life_days: input.industry === "process_pharma" && r.kind === "finished" ? 90 : null,
    min_remaining_shelf_life_days: input.industry === "process_pharma" && r.kind === "finished" ? 30 : null,
    setup_group: r.kind === "finished" ? "STD" : "",
    tax_rate: gstRate,
    barcode: "",
    inspect_on_receipt: input.industry === "process_pharma",
    serial_numbers: false,
    cold_chain: input.industry === "process_pharma",
    planning_factor: 1,
    substitutes: [],
    conversions: [],
  }));

  const idByInputSku = new Map<string, string>();
  effectiveRows.forEach((r, i) => {
    const id = products[i].id;
    idByInputSku.set(r.sku.trim().toUpperCase(), id);
    idByInputSku.set(id, id);
  });

  const resources = [
    {
      id: "LINE-MAIN",
      name: "Main Assembly Line",
      location: plantId,
      kind: "line" as const,
      units: 1,
      hours_per_shift: 8,
      shifts_per_day: 2,
      efficiency: 0.88,
      finite: true,
      calendar: "CAL-6D",
      overtime_hours_per_day: 2,
      overtime_cost_per_hour: 450,
      shifts: [],
      changes: [],
      setup_matrix: [],
      down_windows: [],
    },
  ];

  const location_products: Record<string, unknown>[] = [];
  const production_sources: Record<string, unknown>[] = [];
  const purchasing_sources: Record<string, unknown>[] = [];
  const demand: Record<string, unknown>[] = [];
  const history: Record<string, unknown>[] = [];

  const firstRawId = products.find((p) => p.type === "RM")?.id;
  const firstSupplierId = [...supplierMap.values()][0];

  effectiveRows.forEach((r, i) => {
    const pid = products[i].id;
    const wk = Math.max(0, Number(r.weeklySales) || 0);

    location_products.push({
      location: plantId,
      product: pid,
      mrp_controller: "OPS",
      procurement: r.kind === "raw" ? "external" : "make",
      phantom: false,
      float_before_workdays: 0,
      float_after_workdays: 0,
      strategy: r.kind === "raw" ? "MTS" : "MTS_CONSUME",
      mrp_type: "deterministic",
      on_hand: Math.max(0, Number(r.onHand) || 0),
      order_stock: [],
      unit_cost: Math.max(1, Number(r.unitCost) || 100),
      cycle_count: "B",
      lot_sizing: {
        policy: "POQ",
        periods: 1,
        fixed_qty: null,
        min_qty: 0,
        max_qty: null,
        rounding_qty: 1,
        ordering_cost: 250,
      },
      safety_stock: {
        method: "days_of_supply",
        qty: 0,
        days: r.kind === "raw" ? 7 : 5,
        service_level: 0.95,
        review_period_days: 7,
      },
      safety_time_days: 0,
      reorder_point: null,
      max_stock: null,
      planning_time_fence_days: 7,
      firming_type: 1,
      demand_time_fence_days: 0,
      rescheduling_horizon_days: 14,
      reschedule_out_tolerance_days: 5,
      gr_processing_days: 1,
      consumption_backward_days: 7,
      consumption_forward_days: 7,
      stock_types: { unrestricted: Math.max(0, Number(r.onHand) || 0), quality: 0, blocked: 0 },
      batches: [],
      bins: [],
    });

    if (r.kind === "finished") {
      const compId = r.rawMaterialSku ? idByInputSku.get(r.rawMaterialSku.trim().toUpperCase()) : firstRawId;
      production_sources.push({
        id: `MAKE-${pid}`,
        location: plantId,
        product: pid,
        lead_time_days: Math.max(1, Number(r.leadTimeDays) || 2),
        unit_cost: Math.max(1, Math.round((Number(r.unitCost) || 100) * 0.25)),
        fixed_cost: 0,
        yield_rate: 0.98,
        min_lot: 10,
        max_lot: null,
        priority: 1,
        share: 1,
        valid_from: null,
        valid_to: null,
        co2_per_unit: 0.4,
        subcontractor: null,
        components: compId
          ? [{ product: compId, qty: Math.max(0.1, Number(r.qtyPerUnit) || 1), scrap: 0.01, fixed_qty: false, valid_from: null, valid_to: null, change: "" }]
          : [],
        operations: [
          {
            seq: 10,
            name: "Assembly & Packing",
            resource: "LINE-MAIN",
            setup_hours: 0.5,
            run_hours_per_unit: 0.04,
            batch_qty: null,
            batch_hours: 0,
            labor_resource: null,
            modes: [],
          },
        ],
      });

      const baseWk = wk > 0 ? wk : 50;
      for (let w = 16; w >= 1; w--) {
        const dt = addDaysIso(start, -w * 7);
        const seasonal = 1 + 0.12 * Math.sin((w / 16) * Math.PI * 2);
        history.push({
          location: custId,
          product: pid,
          date: dt,
          qty: Math.max(1, Math.round(baseWk * seasonal)),
          price: products[i].price ?? 100,
          promo: w === 4 || w === 12,
          stockout: false,
          lost_qty: 0,
          period_days: 7,
          from_journal: false,
        });
      }
      for (let w = 0; w < 12; w++) {
        const dt = addDaysIso(start, w * 7);
        demand.push({
          id: `FC-${pid}-W${w + 1}`,
          kind: "forecast",
          location: custId,
          product: pid,
          date: dt,
          qty: Math.round(baseWk),
          priority: 5,
          complete_delivery: false,
          customer_ref: "",
          discount: 0,
          released: true,
        });
      }
      demand.push({
        id: `SO-${1001 + i}`,
        kind: "sales_order",
        location: custId,
        product: pid,
        date: addDaysIso(start, 4),
        qty: Math.max(5, Math.round(baseWk * 0.65)),
        priority: 1,
        price: products[i].price ?? 100,
        complete_delivery: false,
        customer_ref: `PO-CUST-${101 + i}`,
        discount: 0,
        released: true,
      });
    } else {
      const sId = supplierMap.get((r.supplierName || "").trim()) || firstSupplierId;
      purchasing_sources.push({
        id: `BUY-${pid}`,
        supplier: sId,
        location: plantId,
        product: pid,
        lead_time_days: Math.max(1, Number(r.leadTimeDays) || 7),
        price: Math.max(1, Number(r.unitCost) || 100),
        currency,
        duty_rate: 0,
        ordering_cost: 250,
        moq: 20,
        rounding_qty: 10,
        share: 1,
        priority: 1,
        valid_from: null,
        valid_to: null,
        price_breaks: [],
        co2_per_unit: 0.2,
        capacity_per_week: null,
        vendor_material: "",
      });
    }
  });

  const lanes = [
    {
      id: "LANE-SHIP-CUST",
      origin: plantId,
      destination: custId,
      distance_km: 120,
      products: [],
      priority: 1,
      share: 1,
      modes: [
        {
          mode: "truck_ftl" as const,
          transit_days: 1,
          transit_std_days: 0,
          cost_per_unit: 12,
          cost_per_kg: 0,
          co2_per_unit: 0.1,
          default: true,
        },
      ],
    },
  ];

  const dataset = {
    settings: {
      company_name: input.companyName.trim() || "My Company",
      ...(input.industry ? { industry: input.industry } : {}),
      company_address: input.region.trim() || "Business Park",
      company_tax_id: input.taxId.trim() || "",
      company_region: input.region.trim() || "Primary Region",
      currency,
      planning_start: start,
      horizon_days: 84,
      bucket: "week",
      default_calendar: "CAL-6D",
      wacc: 0.12,
      holding_spread: 0.08,
      default_service_level: 0.95,
      default_lot_policy: "POQ",
      capacity_constrained: false,
      capacity_overtime: true,
      rescheduling_horizon_days: 14,
      fx_rates: {},
    },
    calendars: [
      { id: "CAL-6D", name: "6-day factory week", workdays: [0, 1, 2, 3, 4, 5], holidays: [] },
    ],
    locations,
    products,
    location_products,
    resources,
    production_sources,
    purchasing_sources,
    lanes,
    demand,
    history,
    receipts: [],
    customers: [
      {
        customer: custId,
        contact: "Accounts & Buying",
        email: "",
        phone: "",
        payment_terms: "Net 30",
        credit_limit: 2500000,
        discount: 0,
        tax_rate: gstRate,
        incoterms: "EXW",
        blocked: false,
        block_reason: "",
      },
    ],
    sales: {
      tax_rate: gstRate,
      tax_split: currency === "INR" ? "gst" : "",
      payment_terms: "Net 30",
    },
    invoices: [],
    purchase_orders: [],
    payment_terms: [{ id: "Net 30", name: "30 days after the invoice", net_days: 30 }],
    vendors: [...supplierMap.entries()].map(([sName, sId]) => ({
      supplier: sId,
      contact: sName,
      email: "",
      phone: "",
      payment_terms: "Net 30",
      currency,
      tax_rate: gstRate,
    })),
    forecast_settings: {
      horizon_periods: 12,
      bucket: "week",
      holdout_periods: 4,
      cleanse_outliers: true,
      cleanse_stockouts: true,
      cleanse_events: true,
      selection_metric: "wape",
    },
  };

  return dataset as unknown as Dataset;
}
