/**
 * SAP S/4HANA Industry Solutions Adaptive Blueprint Engine.
 *
 * Just like SAP Industry Solutions (IS-Mill/Discrete, IS-Pharma/Process, IS-Retail,
 * IS-Wholesale, IS-HighTech/A&D, IS-CPG), choosing an Industry Type adapts:
 *   1. The end-to-end Planning Spine (FlowRibbon stage labels, targets & relevance)
 *   2. Navigation Rail & Section Tabs (authentic industry terminology + hiding irrelevant shop-floor steps for pure retail/wholesale)
 *   3. Verticals Hub default lens & Home page Industry Focus strip
 *   4. Onboarding & Setup defaults (plants vs DCs/dark stores, BOM vs trade goods)
 *   5. Ask-the-Plan dynamic prompts grounded in the active dataset (zero hardcoded twin leaks)
 */
import type { Dataset } from "../api/types";
import type { NavGroup, NavItem, NavPage } from "./nav";
import type { ProcessStage } from "./processBlueprint";

export type IndustryType =
  | "discrete_mfg"
  | "process_pharma"
  | "hightech_aero"
  | "retail_omnichannel"
  | "wholesale_distribution"
  | "cpg_beverage";

export type VerticalLensId =
  | "omnichannel"
  | "working_capital"
  | "expiry_rma"
  | "spares_mro"
  | "batch_carbon"
  | "supplier_scorecard";

export interface IndustryStageOverride {
  shortLabel?: string;
  title?: string;
  sapEquivalent?: string;
  target?: string;
  emphasis?: "core" | "standard" | "optional";
}

export interface IndustryProfile {
  id: IndustryType;
  label: string;
  shortLabel: string;
  sapSolution: string;
  summary: string;
  /** Whether the industry runs in-house BOM / shop-floor manufacturing by default. */
  hasManufacturing: boolean;
  /** Default Verticals Hub lens surfaced first for this industry. */
  primaryVertical: VerticalLensId;
  /** Friendly name shown in the rail for the Verticals Hub entry. */
  verticalNavLabel: string;
  /** Pages hidden from streamlined nav & section tabs (still accessible via Search or "Show all modules"). */
  hiddenPages: ReadonlySet<string>;
  /** Pages highlighted as core differentiators for this industry. */
  corePages: ReadonlySet<string>;
  /** Industry-specific overrides for rail / tab labels. */
  labelOverrides: Readonly<Record<string, string>>;
  /** Industry-specific overrides for the 7 FlowRibbon stages. */
  stageOverrides: Readonly<Record<string, IndustryStageOverride>>;
  /** Authentic terminology for setup & home summaries. */
  terms: {
    sitePlaceholder: string;
    orderNoun: [string, string];
    supplyNoun: string;
    onboardingPlantLabel: string;
    onboardingCatalogHint: string;
  };
  /** 3 concrete workflow entry points highlighted on Home for this industry. */
  quickFlows: { label: string; detail: string; route: string }[];
}

export const INDUSTRY_PROFILES: Record<IndustryType, IndustryProfile> = {
  discrete_mfg: {
    id: "discrete_mfg",
    label: "Discrete Manufacturing",
    shortLabel: "Discrete Mfg",
    sapSolution: "SAP S/4HANA Manufacturing (Discrete · PP/DS)",
    summary: "Multi-level BOM explosion, finite shop-floor PP/DS Gantt scheduling, ATO/CTO variants, subcontracting, and supplier OTIF.",
    hasManufacturing: true,
    primaryVertical: "supplier_scorecard",
    verticalNavLabel: "Supplier ESG & Verticals",
    hiddenPages: new Set<string>(),
    corePages: new Set(["plan", "schedule", "variants", "outside", "machines", "sop", "buying"]),
    labelOverrides: {},
    stageOverrides: {
      master: { shortLabel: "BOM, Routing & MRP 1–4", emphasis: "core" },
      mrp: { shortLabel: "MRP Live (MD01N)", emphasis: "core" },
      ppds: { shortLabel: "PP/DS Shop Floor", emphasis: "core" },
    },
    terms: {
      sitePlaceholder: "e.g. Primary Assembly Plant",
      orderNoun: ["production order", "production orders"],
      supplyNoun: "Supply & MRP",
      onboardingPlantLabel: "Main factory / assembly plant",
      onboardingCatalogHint: "Finished assemblies and bought-out components / raw materials.",
    },
    quickFlows: [
      { label: "Multi-Level MRP & MD04", detail: "Explode BOMs and clear part shortages", route: "plan" },
      { label: "PP/DS Shop-Floor Gantt", detail: "Sequence changeovers & finite line loads", route: "schedule" },
      { label: "ATO/CTO Variants", detail: "Configure Super-BOM builds & component ATP", route: "variants" },
    ],
  },

  process_pharma: {
    id: "process_pharma",
    label: "Process, Pharma & Life Sciences",
    shortLabel: "Process & Pharma",
    sapSolution: "SAP S/4HANA Process Industries & Cold-Chain",
    summary: "Batch-managed FEFO shelf-life control, QM inspection lots, forward/backward lot recall genealogy, and reactor/campaign washdowns.",
    hasManufacturing: true,
    primaryVertical: "expiry_rma",
    verticalNavLabel: "FEFO, Recall & Verticals",
    hiddenPages: new Set(["variants"]),
    corePages: new Set(["quality", "verticals", "schedule", "policy", "plan", "execution"]),
    labelOverrides: {
      plan: "Batch MRP Live",
      schedule: "Campaign Scheduling",
      machines: "Reactors & Lines",
      quality: "Quality & Release (QM)",
    },
    stageOverrides: {
      master: { shortLabel: "Recipes & Lots", sapEquivalent: "MM01 · C201 (Master Recipe) · MSC1N", emphasis: "core" },
      inventory: { shortLabel: "FEFO & Cold Buffers", emphasis: "core" },
      pmrp: { shortLabel: "Campaign S&OP", emphasis: "standard" },
      atp: { shortLabel: "FEFO & aATP", emphasis: "core" },
      mrp: { shortLabel: "Batch MRP Live", emphasis: "core" },
      ppds: { shortLabel: "Campaign & QM", sapEquivalent: "PP-PI · ePP/DS Campaigns · QA32 (QM)", target: "quality", emphasis: "core" },
    },
    terms: {
      sitePlaceholder: "e.g. Sterile Fill-Finish Facility",
      orderNoun: ["process batch", "process batches"],
      supplyNoun: "Batch MRP & Campaigns",
      onboardingPlantLabel: "Main formulation / processing plant",
      onboardingCatalogHint: "Finished batches (with shelf-life days) and active ingredients / packaging.",
    },
    quickFlows: [
      { label: "FEFO Expiry & Cold-Chain", detail: "Prioritize expiring lots ≤45 days & RMA recovery", route: "verticals" },
      { label: "QM Inspection & Release", detail: "Pass, rework, or quarantine incoming & process lots", route: "quality" },
      { label: "Campaign Changeovers", detail: "Sequence allergen/cleanroom washdowns on lines", route: "schedule" },
    ],
  },

  hightech_aero: {
    id: "hightech_aero",
    label: "High-Tech, Semicon & Aerospace MRO",
    shortLabel: "High-Tech & Aero",
    sapSolution: "SAP S/4HANA High-Tech & Aerospace MRO",
    summary: "Long-lead fab/forge planning, Syntetos-Boylan intermittent spares (ADI/CV²), priority BOP allocation, and air-vs-sea Scope-3 carbon.",
    hasManufacturing: true,
    primaryVertical: "spares_mro",
    verticalNavLabel: "MRO Spares, CO₂ & ESG",
    hiddenPages: new Set(["outside"]),
    corePages: new Set(["verticals", "promise", "inventory", "sop", "buying", "whatif"]),
    labelOverrides: {
      promise: "Allocation & BOP (aATP)",
      inventory: "Multi-Echelon Buffers",
      sop: "Capacity & Allocation Opt.",
    },
    stageOverrides: {
      master: { shortLabel: "Long-Lead BOM & Vendors", emphasis: "core" },
      demand: { shortLabel: "Intermittent & Fab Demand", emphasis: "core" },
      inventory: { shortLabel: "AOG & MEIO Buffers", emphasis: "core" },
      pmrp: { shortLabel: "Allocation & Carbon S&OP", emphasis: "core" },
      atp: { shortLabel: "Priority aATP & BOP", emphasis: "core" },
      ppds: { shortLabel: "Allocation & Carbon Exec", target: "verticals", emphasis: "standard" },
    },
    terms: {
      sitePlaceholder: "e.g. MRO Hub or Fab Assembly Site",
      orderNoun: ["work order", "work orders"],
      supplyNoun: "Supply & Allocation",
      onboardingPlantLabel: "Primary MRO depot / assembly facility",
      onboardingCatalogHint: "Critical spares or high-tech modules and long-lead forgings/wafers.",
    },
    quickFlows: [
      { label: "Syntetos-Boylan Spares", detail: "Lumpy AOG buffers & downtime risk exposure", route: "verticals" },
      { label: "Priority BOP Allocation", detail: "Protect Tier-1 contracts during supply shortages", route: "promise" },
      { label: "Monte Carlo Risk Twin", detail: "Stress-test 50+ day fab & forge lead-time shocks", route: "whatif" },
    ],
  },

  retail_omnichannel: {
    id: "retail_omnichannel",
    label: "Retail, Apparel & Quick-Commerce D2C",
    shortLabel: "Retail & D2C",
    sapSolution: "SAP S/4HANA Retail & Omnichannel Replenishment",
    summary: "Promo lift & demand sensing, dark-store & regional DC DRP replenishment, channel contribution margin, and RTO return monitoring.",
    hasManufacturing: false,
    primaryVertical: "omnichannel",
    verticalNavLabel: "Omnichannel & D2C Hub",
    hiddenPages: new Set(["schedule", "machines", "variants", "outside", "capacity"]),
    corePages: new Set(["demand", "verticals", "plan", "buying", "warehouse", "selling"]),
    labelOverrides: {
      demand: "Demand & Promos",
      plan: "DRP Replenishment",
      "Supply & MRP": "DRP & Replenishment",
      buying: "Vendor Buying & POs",
      execution: "Store & DC Stock",
      sop: "Open-to-Buy S&OP",
    },
    stageOverrides: {
      master: { shortLabel: "Assortment & Sites", sapEquivalent: "Article Master · Site Master · Lanes", target: "setup", emphasis: "core" },
      demand: { shortLabel: "Promo Sensing", sapEquivalent: "SAP CAR / UDF · Promo Lift & Elasticity", emphasis: "core" },
      inventory: { shortLabel: "Store & DC Buffers", sapEquivalent: "IBP Inventory · Multi-Echelon DRP", emphasis: "core" },
      pmrp: { shortLabel: "Open-to-Buy S&OP", sapEquivalent: "Merchandise & Open-to-Buy Plan", emphasis: "standard" },
      atp: { shortLabel: "Omnichannel aATP", sapEquivalent: "aATP · Channel Allocation", emphasis: "core" },
      mrp: { shortLabel: "DRP Replenishment", sapEquivalent: "WRP1 / DRP Netting · Store Orders", emphasis: "core" },
      ppds: { shortLabel: "Fulfillment & RTO", sapEquivalent: "EWM Picking · Last-Mile & Returns", target: "verticals", emphasis: "core" },
    },
    terms: {
      sitePlaceholder: "e.g. Regional Fulfillment DC / Dark Store",
      orderNoun: ["replenishment order", "replenishment orders"],
      supplyNoun: "DRP & Replenishment",
      onboardingPlantLabel: "Main fulfillment center / central warehouse",
      onboardingCatalogHint: "Merchandise SKUs you stock and sell across D2C, marketplaces, and retail stores.",
    },
    quickFlows: [
      { label: "Omnichannel & RTO Mix", detail: "Track 14-day stockout risk, channel GM & RTO%", route: "verticals" },
      { label: "Promo Demand Sensing", detail: "Model flash-sale lift & seasonal spikes", route: "demand" },
      { label: "Store & DC DRP", detail: "Replenish dark stores & regional hubs automatically", route: "plan" },
    ],
  },

  wholesale_distribution: {
    id: "wholesale_distribution",
    label: "Wholesale, Trading & 3PL Distribution",
    shortLabel: "Wholesale & 3PL",
    sapSolution: "SAP S/4HANA Wholesale Distribution & Cash Cycle",
    summary: "Hub-and-spoke C&F depot DRP, Cash-to-Cash cycle (DIO + DSO − DPO), dealer receivables aging, credit collections, and multi-mode freight TMS.",
    hasManufacturing: false,
    primaryVertical: "working_capital",
    verticalNavLabel: "Working Capital & CCC",
    hiddenPages: new Set(["schedule", "machines", "variants", "outside", "capacity"]),
    corePages: new Set(["verticals", "finance", "plan", "buying", "selling", "transport"]),
    labelOverrides: {
      plan: "Hub-Spoke DRP",
      "Supply & MRP": "DRP & Stock Transfer",
      demand: "Dealer Demand Forecast",
      selling: "Dealer Orders & Billing",
      transport: "Freight & Fleet (TMS)",
    },
    stageOverrides: {
      master: { shortLabel: "Depots, Lanes & Dealers", sapEquivalent: "BP Master · Depot Network · Price Lists", target: "setup", emphasis: "core" },
      demand: { shortLabel: "Dealer Demand Forecast", sapEquivalent: "IBP Demand · Territory Forecast", emphasis: "core" },
      inventory: { shortLabel: "Depot Stock Policy", sapEquivalent: "Safety Stock & Excess Stock Caps", emphasis: "core" },
      pmrp: { shortLabel: "Network & Cash S&OP", sapEquivalent: "S&OP · Working Capital Balance", emphasis: "standard" },
      atp: { shortLabel: "Dealer Orders & ATP", sapEquivalent: "VA01 · Credit Check & Order Promise", emphasis: "core" },
      mrp: { shortLabel: "Hub-Spoke DRP", sapEquivalent: "DRP Netting · Inter-Depot STO & POs", emphasis: "core" },
      ppds: { shortLabel: "Dispatch, TMS & CCC", sapEquivalent: "TM Freight · AR Aging & Cash Cycle", target: "verticals", emphasis: "core" },
    },
    terms: {
      sitePlaceholder: "e.g. Regional C&F Depot",
      orderNoun: ["stock transfer", "stock transfers"],
      supplyNoun: "DRP & Stock Transfer",
      onboardingPlantLabel: "Main central depot / distribution hub",
      onboardingCatalogHint: "Traded SKUs bought from principals/vendors and distributed to dealers.",
    },
    quickFlows: [
      { label: "Cash-to-Cash (CCC)", detail: "Monitor DIO + DSO − DPO & free trapped slow stock", route: "verticals" },
      { label: "Hub-and-Spoke DRP", detail: "Balance stock transfers & vendor POs across depots", route: "plan" },
      { label: "Freight & Fleet (TMS)", detail: "Consolidate truck loads & control transport cost", route: "transport" },
    ],
  },

  cpg_beverage: {
    id: "cpg_beverage",
    label: "CPG, Food & High-Speed Bottling",
    shortLabel: "CPG & Bottling",
    sapSolution: "SAP S/4HANA Consumer Products (CPG)",
    summary: "High-velocity bottling & packaging lot sizing, promo demand sensing, FEFO shelf-life, full-truckload freight, and seasonal S&OP.",
    hasManufacturing: true,
    primaryVertical: "omnichannel",
    verticalNavLabel: "Promo, FEFO & Verticals",
    hiddenPages: new Set(["variants"]),
    corePages: new Set(["demand", "plan", "schedule", "policy", "transport", "verticals"]),
    labelOverrides: {
      machines: "Bottling & Pack Lines",
      schedule: "Line Sequencing (PP/DS)",
    },
    stageOverrides: {
      master: { shortLabel: "Pack BOM & Lines", emphasis: "core" },
      demand: { shortLabel: "Promo & Seasonal Forecast", emphasis: "core" },
      inventory: { shortLabel: "DC Safety Buffers", emphasis: "core" },
      pmrp: { shortLabel: "Line Capacity S&OP", emphasis: "core" },
      mrp: { shortLabel: "MRP & DRP Live", emphasis: "core" },
      ppds: { shortLabel: "Line Sequencing & TMS", emphasis: "core" },
    },
    terms: {
      sitePlaceholder: "e.g. Bottling & Packaging Plant",
      orderNoun: ["bottling run", "bottling runs"],
      supplyNoun: "MRP & DRP",
      onboardingPlantLabel: "Main bottling / packaging plant",
      onboardingCatalogHint: "Finished consumer packs and raw ingredients / packaging materials.",
    },
    quickFlows: [
      { label: "Promo & Seasonal Forecast", detail: "Capture seasonal & trade-promo demand waves", route: "demand" },
      { label: "Line Sequencing & Lot Size", detail: "Minimize flavor/format changeovers on high-speed lines", route: "schedule" },
      { label: "Channel Margin & FEFO", detail: "Monitor shelf-life exposure and trade channel fill", route: "verticals" },
    ],
  },
};

export const INDUSTRY_LIST: IndustryProfile[] = [
  INDUSTRY_PROFILES.discrete_mfg,
  INDUSTRY_PROFILES.process_pharma,
  INDUSTRY_PROFILES.hightech_aero,
  INDUSTRY_PROFILES.retail_omnichannel,
  INDUSTRY_PROFILES.wholesale_distribution,
  INDUSTRY_PROFILES.cpg_beverage,
];

export function isIndustryType(val: unknown): val is IndustryType {
  return typeof val === "string" && val in INDUSTRY_PROFILES;
}

/**
 * Resolve the active IndustryType for any dataset:
 *  1. Explicit `ds.settings.industry` chosen by the user always wins.
 *  2. Otherwise, deterministically inferred from dataset topology + company metadata.
 */
export function detectIndustryType(ds: Dataset | null | undefined): IndustryType {
  if (!ds) return "discrete_mfg";
  const explicit = (ds.settings as unknown as { industry?: unknown })?.industry;
  if (isIndustryType(explicit)) return explicit;

  const name = (ds.settings?.company_name ?? "").toLowerCase();
  const prods = ds.products ?? [];
  const locs = ds.locations ?? [];
  const hasProdSources = (ds.production_sources ?? []).length > 0;
  const hasPlants = locs.some((l) => l.type === "plant");
  const hasStores = locs.some((l) => l.type === "store");
  const hasBatches = (ds.batches ?? []).length > 0;
  const hasShelfLife = prods.some((p) => (p.shelf_life_days ?? 0) > 0);
  const maxLeadTime = Math.max(
    0,
    ...(ds.purchasing_sources ?? []).map((p) => Number(p.lead_time_days ?? 0)),
  );

  // Explicit industry signals by domain keywords
  if (/pharma|biologic|cold|dairy|fresh|chem|polymer|resin|life\s*science/.test(name)) {
    return "process_pharma";
  }
  if (/aero|mro|spare|turbine|semicon|silicon|wafer|chip|electronics/.test(name)) {
    return "hightech_aero";
  }
  if (/quick|swiftcart|d2c|apparel|verve|retail|omnichannel|ecom|fashion/.test(name)) {
    return "retail_omnichannel";
  }
  if (/wholesale|bharat trade|c&f|distrib|tradelink|trading|3pl/.test(name)) {
    return "wholesale_distribution";
  }
  if (/bottl|beverag|deccan|cpg|fmcg|snack/.test(name)) {
    return "cpg_beverage";
  }

  // Structural topology inference for custom / user-created datasets
  if (!hasProdSources && !hasPlants && locs.length > 0) {
    if (hasStores || (ds.events ?? []).length > 0) return "retail_omnichannel";
    return "wholesale_distribution";
  }
  if (hasBatches || hasShelfLife) {
    return "process_pharma";
  }
  if (maxLeadTime >= 45) {
    return "hightech_aero";
  }
  return "discrete_mfg";
}

export function resolveIndustryProfile(ds: Dataset | null | undefined): IndustryProfile {
  return INDUSTRY_PROFILES[detectIndustryType(ds)];
}

/**
 * Adapt the navigation rail & section tabs to the chosen Industry Type.
 * When `showAllModules` is false, non-applicable factory modules are cleanly hidden for
 * Retail & Wholesale (while still accessible via Search or toggling "Show all modules").
 */
export function adaptNavForIndustry(
  groups: NavGroup[],
  profile: IndustryProfile,
  showAllModules = false,
): { groups: NavGroup[]; hiddenCount: number } {
  let hiddenCount = 0;

  const renamePage = (p: NavPage): NavPage => {
    if (p.id === "verticals") {
      return { ...p, label: profile.verticalNavLabel };
    }
    const override = profile.labelOverrides[p.label] ?? profile.labelOverrides[p.id];
    return override ? { ...p, label: override } : { ...p };
  };

  const out: NavGroup[] = [];
  for (const g of groups) {
    const items: NavItem[] = [];
    for (const it of g.items) {
      if (!showAllModules && profile.hiddenPages.has(it.id)) {
        hiddenCount += 1;
        continue;
      }
      const renamedItem: NavItem = { ...(renamePage(it) as NavItem) };
      if (it.tabs) {
        const filteredTabs: NavPage[] = [];
        for (const t of it.tabs) {
          if (!showAllModules && profile.hiddenPages.has(t.id)) {
            hiddenCount += 1;
            continue;
          }
          filteredTabs.push(renamePage(t));
        }
        const cleanTabs = filteredTabs.map((t) => ({
          ...t,
          label: t.label.replace(/^\d+\.\s*/, ""),
        }));
        renamedItem.tabs = cleanTabs.length > 1 ? cleanTabs : undefined;
        // If the parent item's route was hidden, point to the first remaining tab
        if (cleanTabs.length > 0 && !showAllModules && profile.hiddenPages.has(renamedItem.id)) {
          renamedItem.id = cleanTabs[0].id;
        }
      }
      items.push(renamedItem);
    }
    if (items.length > 0) {
      out.push({ ...g, items });
    }
  }
  return { groups: out, hiddenCount };
}

/** Adapt the 7-stage SAP process flow ribbon to the active industry profile. */
export function adaptStagesForIndustry(
  stages: readonly ProcessStage[],
  profile: IndustryProfile,
): (ProcessStage & { emphasis: "core" | "standard" | "optional" })[] {
  return stages.map((stage) => {
    const ov = profile.stageOverrides[stage.id];
    return {
      ...stage,
      shortLabel: ov?.shortLabel ?? stage.shortLabel,
      title: ov?.title ?? stage.title,
      sapEquivalent: ov?.sapEquivalent ?? stage.sapEquivalent,
      target: ov?.target ?? stage.target,
      emphasis: ov?.emphasis ?? "standard",
    };
  });
}

/**
 * Build dataset-grounded example questions for Ask-the-Plan so no hardcoded twin names
 * (like "kettle", "Hindalco", or "MG-750") ever leak into other industries or user companies.
 */
export function buildAskPlaceholder(ds: Dataset | null | undefined, profile: IndustryProfile): string {
  if (!ds) return "What is at risk? Why is anything late? What if demand rises 20%?";
  const fg = (ds.products ?? []).find((p) => p.type === "FG") ?? (ds.products ?? [])[0];
  const cust = (ds.locations ?? []).find((l) => l.type === "customer" || l.type === "store");
  const sup = (ds.locations ?? []).find((l) => l.type === "supplier");
  const prodLabel = fg ? fg.name || fg.id : "our top SKU";
  const parts: string[] = [];
  if (cust) {
    parts.push(`Why is ${prodLabel} late for ${cust.name || cust.id}?`);
  } else {
    parts.push(`What is at risk for ${prodLabel}?`);
  }
  if (sup) {
    parts.push(`What if ${sup.name || sup.id} is delayed?`);
  } else if (profile.id === "retail_omnichannel") {
    parts.push("What if promo demand surges 25%?");
  } else {
    parts.push("What if demand rises 20%?");
  }
  if (fg?.id) {
    parts.push(`Who owns ${fg.id}?`);
  }
  return parts.join(" ");
}
