import type { ExampleInfo } from "../api/types";

export type TwinCategory =
  | "Made in pieces"
  | "Electronics and aerospace"
  | "Food, drink, pharma and chemicals"
  | "Shops and wholesale";

export const TWIN_CATEGORIES: TwinCategory[] = [
  "Made in pieces",
  "Electronics and aerospace",
  "Food, drink, pharma and chemicals",
  "Shops and wholesale",
];

export interface TwinCatalogEntry {
  id: string;
  shortName: string;
  industry: string;
  category: TwinCategory;
  tagline: string;
}

export const TWIN_CATALOG: TwinCatalogEntry[] = [
  {
    id: "chennai_port_pumps",
    shortName: "Coromandel Pumps",
    industry: "Pumps",
    category: "Made in pieces",
    tagline: "Farm and export pumps. Imported seals and exports share one port, which the monsoon slows.",
  },
  {
    id: "kitchenware_network",
    shortName: "Kaveri Kitchenware",
    industry: "Kitchenware",
    category: "Made in pieces",
    tagline: "One plant, regional warehouses and distributors, with a year of weekly sales.",
  },
  {
    id: "auto_tier1_ev",
    shortName: "VoltaDrive Mobility",
    industry: "Car parts",
    category: "Made in pieces",
    tagline: "Inverters in two assembly steps on busy lines, for two car makers.",
  },
  {
    id: "semicon_electronics",
    shortName: "Apex Silicon Systems",
    industry: "Chips",
    category: "Electronics and aerospace",
    tagline: "Wafers ordered 63 days ahead, and a choice of air or sea freight.",
  },
  {
    id: "aerospace_mro_spares",
    shortName: "AeroTurbine MRO",
    industry: "Aircraft spares",
    category: "Electronics and aerospace",
    tagline: "Spares that sell rarely and in lumps, on lead times of up to 56 days.",
  },
  {
    id: "pharma_cold_chain",
    shortName: "Helios Biologics",
    industry: "Pharma",
    category: "Food, drink, pharma and chemicals",
    tagline: "Refrigerated injectables with short shelf lives, sold in lots by expiry date.",
  },
  {
    id: "specialty_chemicals",
    shortName: "NordChem Specialty",
    industry: "Chemicals",
    category: "Food, drink, pharma and chemicals",
    tagline: "Coatings made in batches on one reactor, traced by lot.",
  },
  {
    id: "cpg_fresh_dairy",
    shortName: "Verdant Farms Dairy",
    industry: "Dairy",
    category: "Food, drink, pharma and chemicals",
    tagline: "Yogurt and milk that keep for days, and grocery promotions.",
  },
  {
    id: "single_product_plant",
    shortName: "Single-product bottler",
    industry: "Drinks",
    category: "Food, drink, pharma and chemicals",
    tagline: "The smallest example: one drink, one plant. Good for following every number by hand.",
  },
  {
    id: "apparel_omnichannel",
    shortName: "Meridian Apparel",
    industry: "Clothing",
    category: "Shops and wholesale",
    tagline: "Seasonal clothing sold through shops and online, sewn in one cell.",
  },
  {
    id: "d2c_quick_commerce",
    shortName: "Velora Botanics",
    industry: "Online retail",
    category: "Shops and wholesale",
    tagline: "Cosmetics sold online and through city hubs, with flash sales.",
  },
  {
    id: "wholesale_distributor",
    shortName: "Bharat TradeLink",
    industry: "Wholesale",
    category: "Shops and wholesale",
    tagline: "No factory: a wholesaler with depots, stock and customer credit.",
  },
];

export const TWIN_BY_ID = new Map(TWIN_CATALOG.map((t) => [t.id, t]));

export function categoryForExample(x: Pick<ExampleInfo, "name" | "industry">): TwinCategory {
  const known = TWIN_BY_ID.get(x.name);
  if (known) return known.category;
  const ind = (x.industry ?? "").toLowerCase();
  if (ind.includes("aero") || ind.includes("semi")) return "Electronics and aerospace";
  if (ind.includes("pharma") || ind.includes("chem") || ind.includes("dairy") || ind.includes("food") || ind.includes("bev")) {
    return "Food, drink, pharma and chemicals";
  }
  if (ind.includes("retail") || ind.includes("d2c") || ind.includes("wholesale") || ind.includes("apparel")) {
    return "Shops and wholesale";
  }
  return "Made in pieces";
}

export function shortTitleForExample(x: Pick<ExampleInfo, "name" | "title">): string {
  const known = TWIN_BY_ID.get(x.name);
  if (known) return known.shortName;
  return x.title.replace(/^Example case:\s*/i, "").replace(/\s*\(fictional\)\s*/gi, "").trim();
}
