/**
 * SAP S/4HANA Industry Solutions Adaptive Blueprint Engine.
 *
 * The industry decides which pages the rail hides and what the setup and Home examples say.
 */
import type { Dataset } from "../api/types";
import type { NavGroup, NavItem, NavPage } from "./nav";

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
  /** Pages hidden from streamlined nav & section tabs (still accessible via Search or "Show all modules"). */
  hiddenPages: ReadonlySet<string>;
  /** Pages highlighted as core differentiators for this industry. */
  corePages: ReadonlySet<string>;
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
    hiddenPages: new Set<string>(),
    corePages: new Set(["plan", "schedule", "variants", "outside", "machines", "sop", "buying"]),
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
    hiddenPages: new Set(["variants"]),
    corePages: new Set(["quality", "verticals", "schedule", "policy", "plan", "execution"]),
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
    hiddenPages: new Set(["outside"]),
    corePages: new Set(["verticals", "promise", "inventory", "sop", "buying", "whatif"]),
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
    hiddenPages: new Set(["schedule", "machines", "variants", "outside", "capacity"]),
    corePages: new Set(["demand", "verticals", "plan", "buying", "warehouse", "selling"]),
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
    hiddenPages: new Set(["schedule", "machines", "variants", "outside", "capacity"]),
    corePages: new Set(["verticals", "finance", "plan", "buying", "selling", "transport"]),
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
    hiddenPages: new Set(["variants"]),
    corePages: new Set(["demand", "plan", "schedule", "policy", "transport", "verticals"]),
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
  // a part that keeps for two years says nothing; a finished good that must be sold within the year does
  const perishable = prods.some((p) => p.type === "FG" && (p.shelf_life_days ?? 0) > 0 && (p.shelf_life_days ?? 0) <= 365);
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
  if (hasBatches || perishable) {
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

  const out: NavGroup[] = [];
  for (const g of groups) {
    const items: NavItem[] = [];
    for (const it of g.items) {
      if (!showAllModules && profile.hiddenPages.has(it.id)) {
        hiddenCount += 1;
        continue;
      }
      const kept: NavItem = { ...it };
      if (it.tabs) {
        const filteredTabs: NavPage[] = [];
        for (const t of it.tabs) {
          if (!showAllModules && profile.hiddenPages.has(t.id)) {
            hiddenCount += 1;
            continue;
          }
          filteredTabs.push(t);
        }
        kept.tabs = filteredTabs.length > 1 ? filteredTabs : undefined;
      }
      items.push(kept);
    }
    if (items.length > 0) {
      out.push({ ...g, items });
    }
  }
  return { groups: out, hiddenCount };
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
