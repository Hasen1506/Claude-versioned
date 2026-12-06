/**
 * Pure, unit-tested SAP S/4HANA & IBP Master Data analytics and hierarchy builders:
 *  - Product Hierarchy (Division → Family / Material Group → Setup Group → SKU)
 *  - Location & Org Hierarchy (Legal Entity → Region → Network Echelon Tier → Site)
 *  - Unified Business Partner (BP) Directory (Suppliers FLVN01 & Customers FLCU01)
 *  - Source List & Quota Arrangement Audit (ME01 / MEQ1 / ME11)
 *  - Master Data Completeness & Hygiene Metrics (strictly real counts — no arbitrary scores)
 */
import type { Dataset, Location, LocationProduct, Product, PurchasingSource } from "../api/types";

type ExtProduct = Product & {
  division?: string | null;
  material_group?: string | null;
  valuation_class?: string | null;
  hsn_code?: string | null;
  purchasing_group?: string | null;
  volume_m3?: number | null;
  storage_condition?: string | null;
};

type ExtLocation = Location & {
  parent_location?: string | null;
  entity?: string | null;
  purchasing_org?: string | null;
  sales_org?: string | null;
  tax_id?: string | null;
  address?: string | null;
};

type ExtPurchasingSource = PurchasingSource & {
  share?: number | null;
  quota?: number | null;
  priority?: number | null;
  valid_from?: string | null;
  valid_to?: string | null;
  fixed_vendor?: boolean | null;
  mrp_relevant?: string | null;
  blocked?: boolean | null;
  incoterms?: string | null;
  purchasing_group?: string | null;
  info_record_category?: string | null;
  min_order_qty?: number | null;
  moq?: number | null;
  order_multiple?: number | null;
  rounding_qty?: number | null;
};

type ExtVendor = Record<string, unknown> & {
  supplier: string;
  bp_number?: string;
  account_group?: string;
  tax_id?: string;
  incoterms?: string;
  purchasing_org?: string;
  contact?: string;
  payment_terms_days?: number;
  currency?: string;
  confirmation_required?: boolean;
  blocked?: boolean;
  block_reason?: string;
};

type ExtCustomer = Record<string, unknown> & {
  customer: string;
  bp_number?: string;
  account_group?: string;
  tax_id?: string;
  incoterms?: string;
  sales_org?: string;
  distribution_channel?: string;
  customer_group?: string;
  contact?: string;
  payment_terms?: string | null;
  credit_limit?: number | null;
  discount?: number;
  blocked?: boolean;
  block_reason?: string;
};

export interface ProductHierarchySku {
  id: string;
  name: string;
  type: string;
  baseUom: string;
  family: string;
  division: string;
  materialGroup: string;
  setupGroup: string;
  valuationClass: string;
  standardCost: number;
  sellingPrice: number | null;
  siteCount: number;
  bomCount: number;
  pirCount: number;
  ppdsCount: number;
}

export interface ProductHierarchyFamily {
  name: string;
  skuCount: number;
  fgCount: number;
  sfgCount: number;
  rmPkgCount: number;
  skus: ProductHierarchySku[];
}

export interface ProductHierarchyDivision {
  name: string;
  skuCount: number;
  families: ProductHierarchyFamily[];
}

export function buildProductHierarchy(ds: Dataset): ProductHierarchyDivision[] {
  const lps = (ds.location_products ?? []) as LocationProduct[];
  const prods = (ds.products ?? []) as ExtProduct[];
  const boms = ds.production_sources ?? [];
  const pirs = ds.purchasing_sources ?? [];

  const divMap = new Map<string, Map<string, ProductHierarchySku[]>>();

  for (const p of prods) {
    const division = (p.division && p.division.trim()) || defaultDivisionForType(p.type);
    const family = (p.family && p.family.trim()) || (p.material_group && p.material_group.trim()) || "Unassigned family";
    const skuLps = lps.filter((lp) => lp.product === p.id);
    const siteCost = skuLps
      .map((lp) => Number(lp.unit_value ?? lp.unit_cost ?? 0))
      .find((c) => c > 0);
    const effectiveCost = Number(p.standard_cost ?? 0) > 0 ? Number(p.standard_cost) : (siteCost ?? 0);
    const item: ProductHierarchySku = {
      id: p.id,
      name: p.name || p.id,
      type: p.type || "FG",
      baseUom: p.base_uom || "EA",
      family,
      division,
      materialGroup: (p.material_group && p.material_group.trim()) || family,
      setupGroup: (p.setup_group && p.setup_group.trim()) || "—",
      valuationClass: (p.valuation_class && p.valuation_class.trim()) || defaultValuationClass(p.type),
      standardCost: effectiveCost,
      sellingPrice: p.price != null ? Number(p.price) : null,
      siteCount: skuLps.length,
      bomCount: boms.filter((b) => b.product === p.id).length,
      pirCount: pirs.filter((r) => r.product === p.id).length,
      ppdsCount: skuLps.filter((lp) => Boolean((lp as Record<string, unknown>).advanced_planning)).length,
    };

    if (!divMap.has(division)) divMap.set(division, new Map());
    const famMap = divMap.get(division)!;
    if (!famMap.has(family)) famMap.set(family, []);
    famMap.get(family)!.push(item);
  }

  return [...divMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([divName, famMap]) => {
      const families: ProductHierarchyFamily[] = [...famMap.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([famName, skus]) => {
          skus.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
          return {
            name: famName,
            skuCount: skus.length,
            fgCount: skus.filter((s) => s.type === "FG").length,
            sfgCount: skus.filter((s) => s.type === "SFG").length,
            rmPkgCount: skus.filter((s) => s.type === "RM" || s.type === "PKG").length,
            skus,
          };
        });
      return {
        name: divName,
        skuCount: families.reduce((sum, f) => sum + f.skuCount, 0),
        families,
      };
    });
}

function defaultDivisionForType(type?: string): string {
  if (type === "FG") return "01 · Finished Goods";
  if (type === "SFG") return "02 · Semi-Finished / Assemblies";
  if (type === "RM") return "03 · Raw Materials";
  if (type === "PKG") return "04 · Packaging";
  return "00 · General";
}

function defaultValuationClass(type?: string): string {
  if (type === "FG") return "7920 · Finished Products";
  if (type === "SFG") return "7900 · Semifinished Products";
  if (type === "RM") return "3000 · Raw Materials";
  if (type === "PKG") return "3050 · Packaging Materials";
  return "3100 · Trading Goods";
}

export interface LocationHierarchySite {
  id: string;
  name: string;
  type: string;
  tier: number;
  tierLabel: string;
  region: string;
  country: string;
  entity: string;
  calendar: string;
  purchasingOrg: string;
  salesOrg: string;
  skuCount: number;
  resourceCount: number;
  inboundLanes: number;
  outboundLanes: number;
}

export interface LocationHierarchyRegion {
  region: string;
  sites: LocationHierarchySite[];
}

export interface LocationHierarchyEntity {
  entityId: string;
  entityName: string;
  taxId: string;
  siteCount: number;
  regions: LocationHierarchyRegion[];
}

const TIER_LABEL: Record<number, string> = {
  0: "Tier 0 · Customer / Store",
  1: "Tier 1 · DC / Warehouse",
  2: "Tier 2 · Factory / Plant",
  3: "Tier 3 · Tier-1 Supplier",
  4: "Tier 4 · Raw Tier-2",
};

export function buildLocationHierarchy(ds: Dataset): LocationHierarchyEntity[] {
  const entitiesById = new Map((ds.entities ?? []).map((e) => [e.id, e]));
  const locs = (ds.locations ?? []) as ExtLocation[];
  const lps = ds.location_products ?? [];
  const resources = ds.resources ?? [];
  const lanes = ds.lanes ?? [];

  const entMap = new Map<string, Map<string, LocationHierarchySite[]>>();

  for (const loc of locs) {
    const entId = (loc.entity && loc.entity.trim()) || "PRIMARY";
    const region = (loc.region && loc.region.trim()) || "Unassigned region";
    const tier = typeof loc.tier === "number" ? loc.tier : defaultTierForType(loc.type);
    const site: LocationHierarchySite = {
      id: loc.id,
      name: loc.name || loc.id,
      type: loc.type || "warehouse",
      tier,
      tierLabel: TIER_LABEL[tier] ?? `Tier ${tier}`,
      region,
      country: loc.country || "",
      entity: entId,
      calendar: loc.calendar || ds.settings?.default_calendar || "—",
      purchasingOrg: loc.purchasing_org || "—",
      salesOrg: loc.sales_org || "—",
      skuCount: lps.filter((lp) => lp.location === loc.id).length,
      resourceCount: resources.filter((r) => r.location === loc.id).length,
      inboundLanes: lanes.filter((l) => l.destination === loc.id).length,
      outboundLanes: lanes.filter((l) => l.origin === loc.id).length,
    };

    if (!entMap.has(entId)) entMap.set(entId, new Map());
    const regMap = entMap.get(entId)!;
    if (!regMap.has(region)) regMap.set(region, []);
    regMap.get(region)!.push(site);
  }

  return [...entMap.entries()]
    .sort(([a], [b]) => (a === "PRIMARY" ? -1 : b === "PRIMARY" ? 1 : a.localeCompare(b)))
    .map(([entId, regMap]) => {
      const ent = entitiesById.get(entId);
      const regions: LocationHierarchyRegion[] = [...regMap.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([region, sites]) => {
          sites.sort((a, b) => b.tier - a.tier || a.id.localeCompare(b.id));
          return { region, sites };
        });
      return {
        entityId: entId,
        entityName: ent?.name || (entId === "PRIMARY" ? "Primary Company Code (0001)" : entId),
        taxId: ent?.tax_id || "",
        siteCount: regions.reduce((sum, r) => sum + r.sites.length, 0),
        regions,
      };
    });
}

function defaultTierForType(type?: string): number {
  if (type === "customer" || type === "store") return 0;
  if (type === "dc" || type === "warehouse") return 1;
  if (type === "plant") return 2;
  if (type === "supplier" || type === "subcontractor") return 3;
  return 1;
}

export interface BusinessPartnerRow {
  locationId: string;
  bpNumber: string;
  name: string;
  role: "supplier" | "customer";
  sapRoleCode: "FLVN01" | "FLCU01";
  accountGroup: string;
  region: string;
  country: string;
  taxId: string;
  incoterms: string;
  orgCode: string;
  contact: string;
  paymentTerms: string;
  creditLimit: number | null;
  currency: string;
  blocked: boolean;
  blockReason: string;
  hasCommercialRecord: boolean;
  commercialCollection: "vendors" | "customers";
  infoRecordOrPriceCount: number;
  contractCount: number;
  openOrderCount: number;
}

export function buildBusinessPartnerDirectory(ds: Dataset): BusinessPartnerRow[] {
  const locs = (ds.locations ?? []) as ExtLocation[];
  const vendors = new Map(((ds.vendors ?? []) as unknown as ExtVendor[]).map((v) => [v.supplier, v]));
  const customers = new Map(((ds.customers ?? []) as unknown as ExtCustomer[]).map((c) => [c.customer, c]));
  const pirs = ds.purchasing_sources ?? [];
  const contracts = ds.contracts ?? [];
  const pos = ds.purchase_orders ?? [];
  const sos = ds.sales_orders ?? [];
  const custPrices = ds.customer_prices ?? [];
  const defaultCur = ds.settings?.currency ?? "INR";

  const out: BusinessPartnerRow[] = [];

  for (const loc of locs) {
    const locType = String(loc.type);
    if (locType === "supplier" || locType === "subcontractor") {
      const v = vendors.get(loc.id);
      out.push({
        locationId: loc.id,
        bpNumber: v?.bp_number || `BP-V-${loc.id}`,
        name: loc.name || loc.id,
        role: "supplier",
        sapRoleCode: "FLVN01",
        accountGroup: v?.account_group || (locType === "subcontractor" ? "LIEF-SUB" : "LIEF-DOM"),
        region: loc.region || "",
        country: loc.country || "",
        taxId: v?.tax_id || loc.tax_id || "",
        incoterms: v?.incoterms || "DAP",
        orgCode: v?.purchasing_org || loc.purchasing_org || "PORG-01",
        contact: v?.contact || "",
        paymentTerms: v?.payment_terms_days != null ? `Net ${v.payment_terms_days}d` : "Default (30d)",
        creditLimit: null,
        currency: v?.currency || loc.currency || defaultCur,
        blocked: Boolean(v?.blocked),
        blockReason: v?.block_reason || "",
        hasCommercialRecord: Boolean(v),
        commercialCollection: "vendors",
        infoRecordOrPriceCount: pirs.filter((r) => r.supplier === loc.id).length,
        contractCount: contracts.filter((k) => k.supplier === loc.id).length,
        openOrderCount: pos.filter((o) => o.supplier === loc.id).length,
      });
    } else if (loc.type === "customer") {
      const c = customers.get(loc.id);
      out.push({
        locationId: loc.id,
        bpNumber: c?.bp_number || `BP-C-${loc.id}`,
        name: loc.name || loc.id,
        role: "customer",
        sapRoleCode: "FLCU01",
        accountGroup: c?.account_group || c?.customer_group || "DEBI-DOM",
        region: loc.region || "",
        country: loc.country || "",
        taxId: c?.tax_id || loc.tax_id || "",
        incoterms: c?.incoterms || "EXW",
        orgCode: c?.sales_org || loc.sales_org || "SORG-01",
        contact: c?.contact || "",
        paymentTerms: c?.payment_terms || "Standard",
        creditLimit: c?.credit_limit != null ? Number(c.credit_limit) : null,
        currency: loc.currency || defaultCur,
        blocked: Boolean(c?.blocked),
        blockReason: c?.block_reason || "",
        hasCommercialRecord: Boolean(c),
        commercialCollection: "customers",
        infoRecordOrPriceCount: custPrices.filter((cp) => cp.customer === loc.id).length,
        contractCount: 0,
        openOrderCount: sos.filter((o) => o.customer === loc.id).length,
      });
    }
  }

  return out.sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));
}

export interface SourceListEntry {
  id: string;
  product: string;
  location: string;
  supplier: string;
  infoCategory: string;
  price: number;
  currency: string;
  leadTimeDays: number;
  moq: number;
  orderMultiple: number;
  priority: number;
  quotaPct: number | null;
  fixedVendor: boolean;
  mrpRelevant: string;
  blocked: boolean;
  validFrom: string | null;
  validTo: string | null;
  expired: boolean;
  incoterms: string;
  purchasingGroup: string;
}

export interface SourceListGroup {
  key: string;
  product: string;
  productName: string;
  productType: string;
  location: string;
  locationName: string;
  entries: SourceListEntry[];
  totalQuotaPct: number | null;
  hasFixedVendor: boolean;
  warnings: string[];
}

export function buildSourceListAudit(ds: Dataset): {
  groups: SourceListGroup[];
  unassignedExternalSkus: { product: string; productName: string; location: string; locationName: string }[];
  warningCount: number;
} {
  const start = ds.settings?.planning_start ?? "2026-01-01";
  const defaultCur = ds.settings?.currency ?? "INR";
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const locById = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const blockedVendors = new Set(
    ((ds.vendors ?? []) as unknown as ExtVendor[]).filter((v) => v.blocked).map((v) => v.supplier),
  );
  const pirs = (ds.purchasing_sources ?? []) as ExtPurchasingSource[];

  const groupMap = new Map<string, SourceListEntry[]>();
  for (const r of pirs) {
    const key = `${r.product}|${r.location}`;
    const rawQuota = r.quota ?? r.share ?? null;
    const quotaPct = rawQuota != null ? Math.round(Number(rawQuota) * 1000) / 10 : null;
    const expired = Boolean(r.valid_to && r.valid_to < start);
    const blocked = Boolean(r.blocked) || blockedVendors.has(r.supplier);
    const entry: SourceListEntry = {
      id: r.id,
      product: r.product,
      location: r.location,
      supplier: r.supplier,
      infoCategory: r.info_record_category || "standard",
      price: Number(r.price ?? 0),
      currency: r.currency || defaultCur,
      leadTimeDays: Number(r.lead_time_days ?? 0),
      moq: Number(r.min_order_qty ?? r.moq ?? 0),
      orderMultiple: Number(r.order_multiple ?? r.rounding_qty ?? 1),
      priority: Number(r.priority ?? 1),
      quotaPct,
      fixedVendor: Boolean(r.fixed_vendor),
      mrpRelevant: r.mrp_relevant || "1 · MRP active",
      blocked,
      validFrom: r.valid_from ?? null,
      validTo: r.valid_to ?? null,
      expired,
      incoterms: r.incoterms || "",
      purchasingGroup: r.purchasing_group || "",
    };
    if (!groupMap.has(key)) groupMap.set(key, []);
    groupMap.get(key)!.push(entry);
  }

  let warningCount = 0;
  const groups: SourceListGroup[] = [...groupMap.entries()]
    .map(([key, entries]) => {
      entries.sort((a, b) => (a.fixedVendor ? -1 : b.fixedVendor ? 1 : a.priority - b.priority || a.id.localeCompare(b.id)));
      const [product, location] = key.split("|");
      const active = entries.filter((e) => !e.blocked && !e.expired && e.mrpRelevant !== "0 · Not MRP relevant");
      const withQuota = active.filter((e) => e.quotaPct != null);
      const totalQuotaPct =
        withQuota.length > 0 ? Math.round(withQuota.reduce((s, e) => s + (e.quotaPct ?? 0), 0) * 10) / 10 : null;
      const warnings: string[] = [];

      if (active.length === 0) {
        warnings.push("No active unblocked source on planning start");
      }
      if (active.length > 1 && totalQuotaPct != null && Math.abs(totalQuotaPct - 100) > 0.5) {
        warnings.push(`Active quota arrangement sums to ${totalQuotaPct}% (should equal 100%)`);
      }
      const fixedBlocked = entries.filter((e) => e.fixedVendor && (e.blocked || e.expired));
      if (fixedBlocked.length > 0) {
        warnings.push(`Fixed vendor ${fixedBlocked[0].supplier} is blocked or expired`);
      }
      if (entries.some((e) => e.expired)) {
        warnings.push("Contains expired validity record");
      }
      warningCount += warnings.length;

      return {
        key,
        product,
        productName: prodById.get(product)?.name || product,
        productType: prodById.get(product)?.type || "RM",
        location,
        locationName: locById.get(location)?.name || location,
        entries,
        totalQuotaPct,
        hasFixedVendor: entries.some((e) => e.fixedVendor),
        warnings,
      };
    })
    .sort((a, b) => b.warnings.length - a.warnings.length || a.product.localeCompare(b.product));

  // Find external/RM/PKG location_products with no purchasing source, no production source, and no inbound lane
  const madeSet = new Set((ds.production_sources ?? []).map((p) => `${p.product}|${p.location}`));
  const stocking = new Set((ds.locations ?? []).filter((l) => l.type !== "supplier" && l.type !== "customer").map((l) => l.id));
  const lanes = ds.lanes ?? [];
  const unassignedExternalSkus: { product: string; productName: string; location: string; locationName: string }[] = [];

  for (const lp of ds.location_products ?? []) {
    const p = prodById.get(lp.product);
    if (!p || !stocking.has(lp.location)) continue;
    const isExt = lp.procurement === "external" || p.type === "RM" || p.type === "PKG";
    if (!isExt) continue;
    const key = `${lp.product}|${lp.location}`;
    if (groupMap.has(key) || madeSet.has(key)) continue;
    const hasInboundLane = lanes.some(
      (ln) => ln.destination === lp.location && stocking.has(ln.origin) && (!ln.products?.length || ln.products.includes(lp.product)),
    );
    if (!hasInboundLane) {
      unassignedExternalSkus.push({
        product: lp.product,
        productName: p.name || lp.product,
        location: lp.location,
        locationName: locById.get(lp.location)?.name || lp.location,
      });
    }
  }
  warningCount += unassignedExternalSkus.length;

  return { groups, unassignedExternalSkus, warningCount };
}

export interface MasterDataCompletenessItem {
  id: string;
  label: string;
  sapRef: string;
  count: number;
  total: number;
  missing: number;
  severity: "ok" | "warning" | "error";
  targetCollection: string;
  detail: string;
}

export function buildMasterDataCompleteness(ds: Dataset): MasterDataCompletenessItem[] {
  const prods = ds.products ?? [];
  const locs = ds.locations ?? [];
  const lps = (ds.location_products ?? []) as LocationProduct[];
  const bp = buildBusinessPartnerDirectory(ds);
  const srcAudit = buildSourceListAudit(ds);

  const hasCost = (p: Product) =>
    Number(p.standard_cost ?? 0) > 0 ||
    lps.some((lp) => lp.product === p.id && Number(lp.unit_value ?? lp.unit_cost ?? 0) > 0);
  const missingFamilyOrCost = prods.filter((p) => !p.family || !hasCost(p)).length;
  const suppliers = bp.filter((b) => b.role === "supplier");
  const customers = bp.filter((b) => b.role === "customer");
  const missingVendorRec = suppliers.filter((b) => !b.hasCommercialRecord).length;
  const missingCustRec = customers.filter((b) => !b.hasCommercialRecord).length;
  const internalSites = locs.filter((l) => l.type !== "supplier" && l.type !== "customer");
  const missingCal = internalSites.filter((l) => !l.calendar && !ds.settings?.default_calendar).length;

  return [
    {
      id: "mm01",
      label: "Material Master",
      sapRef: "MM01",
      count: prods.length - missingFamilyOrCost,
      total: prods.length,
      missing: missingFamilyOrCost,
      severity: missingFamilyOrCost > 0 ? "warning" : "ok",
      targetCollection: "products",
      detail: missingFamilyOrCost > 0 ? `${missingFamilyOrCost} SKU missing family or std cost` : "All SKUs have family & std cost",
    },
    {
      id: "bp-vendor",
      label: "Supplier BPs",
      sapRef: "BP · FLVN01",
      count: suppliers.length - missingVendorRec,
      total: suppliers.length,
      missing: missingVendorRec,
      severity: missingVendorRec > 0 ? "warning" : "ok",
      targetCollection: "vendors",
      detail: missingVendorRec > 0 ? `${missingVendorRec} supplier using default terms` : "All suppliers have commercial master",
    },
    {
      id: "bp-customer",
      label: "Customer BPs",
      sapRef: "BP · FLCU01",
      count: customers.length - missingCustRec,
      total: customers.length,
      missing: missingCustRec,
      severity: missingCustRec > 0 ? "warning" : "ok",
      targetCollection: "customers",
      detail: missingCustRec > 0 ? `${missingCustRec} customer using default terms` : "All customers have sales master",
    },
    {
      id: "me01",
      label: "Source List & PIR",
      sapRef: "ME11 · ME01",
      count: srcAudit.groups.length,
      total: srcAudit.groups.length + srcAudit.unassignedExternalSkus.length,
      missing: srcAudit.warningCount,
      severity: srcAudit.unassignedExternalSkus.length > 0 ? "error" : srcAudit.warningCount > 0 ? "warning" : "ok",
      targetCollection: "purchasing_sources",
      detail: srcAudit.warningCount > 0 ? `${srcAudit.warningCount} sourcing/quota warning${srcAudit.warningCount === 1 ? "" : "s"}` : "All source lists & quotas valid",
    },
    {
      id: "scal",
      label: "Sites & Calendars",
      sapRef: "OX09 · SCAL",
      count: internalSites.length - missingCal,
      total: internalSites.length,
      missing: missingCal,
      severity: missingCal > 0 ? "warning" : "ok",
      targetCollection: "locations",
      detail: missingCal > 0 ? `${missingCal} site missing calendar` : "All sites linked to calendars",
    },
  ];
}
