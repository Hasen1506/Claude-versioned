import type { ExampleInfo } from "../api/types";

export type TwinCategory =
  | "All 12"
  | "Discrete Mfg"
  | "High-Tech & Aero"
  | "Process & Life Sciences"
  | "Retail & 3PL";

export const TWIN_CATEGORIES: TwinCategory[] = [
  "All 12",
  "Discrete Mfg",
  "High-Tech & Aero",
  "Process & Life Sciences",
  "Retail & 3PL",
];

export interface TwinCatalogEntry {
  id: string;
  shortName: string;
  industry: string;
  category: Exclude<TwinCategory, "All 12">;
  tagline: string;
  badge: string;
}

export const TWIN_CATALOG: TwinCatalogEntry[] = [
  {
    id: "chennai_port_pumps",
    shortName: "Coromandel Pumps",
    industry: "Industrial & Maritime",
    category: "Discrete Mfg",
    tagline: "Monsoon port delays, imported seal lead times, domestic & export pump assembly.",
    badge: "Flagship Case",
  },
  {
    id: "kitchenware_network",
    shortName: "Kaveri Kitchenware",
    industry: "Consumer Manufacturing",
    category: "Discrete Mfg",
    tagline: "Multi-echelon Pune plant, regional DCs, distributors & 2-year sales history.",
    badge: "Multi-Echelon",
  },
  {
    id: "auto_tier1_ev",
    shortName: "VoltaDrive Mobility",
    industry: "Automotive EV Tier-1",
    category: "Discrete Mfg",
    tagline: "3-level EV inverter BOM, SiC wafer supply, sequence changeovers & OEM JIT.",
    badge: "3-Level BOM",
  },
  {
    id: "semicon_electronics",
    shortName: "Apex Silicon Systems",
    industry: "Semiconductors & AI",
    category: "High-Tech & Aero",
    tagline: "63-day 4nm wafer fab lead times, CoWoS packaging bottlenecks & air vs sea CO₂.",
    badge: "Long Lead Time",
  },
  {
    id: "aerospace_mro_spares",
    shortName: "Stratos Aero MRO",
    industry: "Aerospace & MRO Spares",
    category: "High-Tech & Aero",
    tagline: "Lumpy AOG spares demand (Syntetos-Boylan), 56-day forge LT & outage buffers.",
    badge: "AOG Spares",
  },
  {
    id: "pharma_cold_chain",
    shortName: "Helios Biologics",
    industry: "Pharma & Life Sciences",
    category: "Process & Life Sciences",
    tagline: "2–8°C sterile fill-finish, FEFO expiry, cold-chain reefer lanes & hospital networks.",
    badge: "Cold-Chain FEFO",
  },
  {
    id: "specialty_chemicals",
    shortName: "NordChem Specialty",
    industry: "Chemicals & Batch Process",
    category: "Process & Life Sciences",
    tagline: "Reactor campaigns, forward/backward lot recall traceability & Scope-3 abatement.",
    badge: "Lot Trace",
  },
  {
    id: "cpg_fresh_dairy",
    shortName: "GreenPasture Dairy",
    industry: "Fresh CPG & Food",
    category: "Process & Life Sciences",
    tagline: "18-day ultra-short shelf life, allergen washdowns & weekly grocery promos.",
    badge: "18d Shelf Life",
  },
  {
    id: "single_product_plant",
    shortName: "Deccan Bottling Co.",
    industry: "Beverage & Bottling",
    category: "Process & Life Sciences",
    tagline: "Focused single-plant bottling twin ideal for fast MRP & lot-sizing onboarding.",
    badge: "Starter Twin",
  },
  {
    id: "apparel_omnichannel",
    shortName: "Verve Omnichannel",
    industry: "Apparel & Retail",
    category: "Retail & 3PL",
    tagline: "52-week holiday seasonality, promo lift events & e-commerce + store fulfillment.",
    badge: "Omnichannel",
  },
  {
    id: "d2c_quick_commerce",
    shortName: "SwiftCart Consumer",
    industry: "D2C & Quick-Commerce",
    category: "Retail & 3PL",
    tagline: "10-minute dark-store replenishment, flash-sale spikes & marketplace margin.",
    badge: "Quick-Comm",
  },
  {
    id: "wholesale_distributor",
    shortName: "Bharat Trade C&F",
    industry: "Wholesale & Distribution",
    category: "Retail & 3PL",
    tagline: "Hub-and-spoke C&F depots, Cash-to-Cash CCC (DIO/DSO/DPO) & credit aging.",
    badge: "Cash-to-Cash",
  },
];

export const TWIN_BY_ID = new Map(TWIN_CATALOG.map((t) => [t.id, t]));

export function categoryForExample(x: Pick<ExampleInfo, "name" | "industry">): Exclude<TwinCategory, "All 12"> {
  const known = TWIN_BY_ID.get(x.name);
  if (known) return known.category;
  const ind = (x.industry ?? "").toLowerCase();
  if (ind.includes("aero") || ind.includes("semi")) return "High-Tech & Aero";
  if (ind.includes("pharma") || ind.includes("chem") || ind.includes("dairy") || ind.includes("food") || ind.includes("bev")) {
    return "Process & Life Sciences";
  }
  if (ind.includes("retail") || ind.includes("d2c") || ind.includes("wholesale") || ind.includes("apparel")) {
    return "Retail & 3PL";
  }
  return "Discrete Mfg";
}

export function shortTitleForExample(x: Pick<ExampleInfo, "name" | "title">): string {
  const known = TWIN_BY_ID.get(x.name);
  if (known) return known.shortName;
  return x.title.replace(/^Example case:\s*/i, "").replace(/\s*\(fictional\)\s*/gi, "").trim();
}
