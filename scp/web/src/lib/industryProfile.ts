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

export interface IndustryProfile {
  id: IndustryType;
  label: string;
  shortLabel: string;
  summary: string;
  /** Whether the industry runs in-house BOM / shop-floor manufacturing by default. */
  hasManufacturing: boolean;
  /** Pages hidden from streamlined nav & section tabs (still accessible via Search or "Show all modules"). */
  hiddenPages: ReadonlySet<string>;
  /** Authentic terminology for setup & home summaries. */
  terms: {
    sitePlaceholder: string;
    orderNoun: [string, string];
    supplyNoun: string;
    onboardingPlantLabel: string;
    onboardingCatalogHint: string;
  };
}

export const INDUSTRY_PROFILES: Record<IndustryType, IndustryProfile> = {
  discrete_mfg: {
    id: "discrete_mfg",
    label: "Discrete Manufacturing",
    shortLabel: "Discrete Mfg",
    summary: "Assemblies from parts on several levels, finite machine scheduling, variants, job work and supplier delivery.",
    hasManufacturing: true,
    hiddenPages: new Set<string>(),
    terms: {
      sitePlaceholder: "e.g. Primary Assembly Plant",
      orderNoun: ["production order", "production orders"],
      supplyNoun: "Supply & MRP",
      onboardingPlantLabel: "Main factory / assembly plant",
      onboardingCatalogHint: "Finished assemblies and bought-out components / raw materials.",
    },
  },

  process_pharma: {
    id: "process_pharma",
    label: "Process, Pharma & Life Sciences",
    shortLabel: "Process & Pharma",
    summary: "Batches with a shelf life, quality inspection and release, and cleaning between campaigns on shared lines.",
    hasManufacturing: true,
    hiddenPages: new Set(["variants"]),
    terms: {
      sitePlaceholder: "e.g. Sterile Fill-Finish Facility",
      orderNoun: ["process batch", "process batches"],
      supplyNoun: "Batch MRP & Campaigns",
      onboardingPlantLabel: "Main formulation / processing plant",
      onboardingCatalogHint: "Finished batches (with shelf-life days) and active ingredients / packaging.",
    },
  },

  hightech_aero: {
    id: "hightech_aero",
    label: "High-Tech, Semicon & Aerospace MRO",
    shortLabel: "High-Tech & Aero",
    summary: "Parts with long lead times, spares that are asked for now and then, and sharing scarce supply by priority.",
    hasManufacturing: true,
    hiddenPages: new Set(["outside"]),
    terms: {
      sitePlaceholder: "e.g. MRO Hub or Fab Assembly Site",
      orderNoun: ["work order", "work orders"],
      supplyNoun: "Supply & Allocation",
      onboardingPlantLabel: "Primary MRO depot / assembly facility",
      onboardingCatalogHint: "Critical spares or high-tech modules and long-lead forgings/wafers.",
    },
  },

  retail_omnichannel: {
    id: "retail_omnichannel",
    label: "Retail, Apparel & Quick-Commerce D2C",
    shortLabel: "Retail & D2C",
    summary: "Seasonal and promotion demand, and refilling stores and depots from the centre.",
    hasManufacturing: false,
    hiddenPages: new Set(["schedule", "machines", "variants", "outside", "capacity"]),
    terms: {
      sitePlaceholder: "e.g. Regional Fulfillment DC / Dark Store",
      orderNoun: ["replenishment order", "replenishment orders"],
      supplyNoun: "DRP & Replenishment",
      onboardingPlantLabel: "Main fulfillment center / central warehouse",
      onboardingCatalogHint: "Merchandise SKUs you stock and sell across D2C, marketplaces, and retail stores.",
    },
  },

  wholesale_distribution: {
    id: "wholesale_distribution",
    label: "Wholesale, Trading & 3PL Distribution",
    shortLabel: "Wholesale & 3PL",
    summary: "Stock spread over depots, what dealers owe, and full trucks between places.",
    hasManufacturing: false,
    hiddenPages: new Set(["schedule", "machines", "variants", "outside", "capacity"]),
    terms: {
      sitePlaceholder: "e.g. Regional C&F Depot",
      orderNoun: ["stock transfer", "stock transfers"],
      supplyNoun: "DRP & Stock Transfer",
      onboardingPlantLabel: "Main central depot / distribution hub",
      onboardingCatalogHint: "Traded SKUs bought from principals/vendors and distributed to dealers.",
    },
  },

  cpg_beverage: {
    id: "cpg_beverage",
    label: "CPG, Food & High-Speed Bottling",
    shortLabel: "CPG & Bottling",
    summary: "Fast packing lines, seasonal and promotion demand, shelf life and full truckloads.",
    hasManufacturing: true,
    hiddenPages: new Set(["variants"]),
    terms: {
      sitePlaceholder: "e.g. Bottling & Packaging Plant",
      orderNoun: ["bottling run", "bottling runs"],
      supplyNoun: "MRP & DRP",
      onboardingPlantLabel: "Main bottling / packaging plant",
      onboardingCatalogHint: "Finished consumer packs and raw ingredients / packaging materials.",
    },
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
