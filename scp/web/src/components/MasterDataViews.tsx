/**
 * Modular SAP S/4HANA & IBP Master Data Workbench Views:
 *  - MasterDataCompletenessStrip: real coverage metrics across MM01, BP, ME11/ME01, OX09/SCAL
 *  - HierarchyExplorerView: Product Hierarchy (Division → Family → SKU) & Location/Org Hierarchy
 *  - BusinessPartnerDirectoryView: Unified Supplier (FLVN01) & Customer (FLCU01) Business Partner hub
 *  - SourceListMatrixView: Material-by-Site Source List (ME01), Info Records (ME11), and Quota (MEQ1) audit
 */
import { useMemo, useState } from "react";
import type { Dataset, PurchasingSource } from "../api/types";
import { Badge, Edits, Empty, Panel, StageHeader } from "./ui";
import { day, plural, qty } from "../lib/format";
import { Loc } from "../lib/names";
import {
  buildBusinessPartnerDirectory,
  buildLocationHierarchy,
  buildMasterDataCompleteness,
  buildProductHierarchy,
  buildSourceListAudit,
} from "../lib/masterDataAudit";
import { go, href } from "../lib/router";
import { store } from "../state/store";

export function MasterDataCompletenessStrip({
  ds,
  activeView,
}: {
  ds: Dataset;
  activeView: string;
}) {
  const items = useMemo(() => buildMasterDataCompleteness(ds), [ds]);
  return (
    <div className="md-completeness-strip" data-testid="md-completeness-strip" role="region" aria-label="Master data coverage">
      {items.map((it) => {
        const target =
          it.id === "bp-vendor" || it.id === "bp-customer"
            ? "partners"
            : it.id === "me01"
              ? "sourcelist"
              : it.targetCollection;
        return (
          <button
            key={it.id}
            type="button"
            className={`md-comp-cell ${it.severity} ${activeView === target ? "active" : ""}`}
            onClick={() => go("data", target)}
          >
            <div className="md-comp-top">
              <span className="md-comp-lbl">{it.label}</span>
              
            </div>
            <div className="md-comp-val num">
              <b>{it.count}</b>
              <span className="faint">/{it.total}</span>
            </div>
            <div className="md-comp-sub">{it.detail}</div>
          </button>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
export function HierarchyExplorerView({
  ds,
  navCollapsed,
  onToggleNav,
}: {
  ds: Dataset;
  navCollapsed: boolean;
  onToggleNav: () => void;
}) {
  const [treeKind, setTreeKind] = useState<"product" | "location">("product");
  const [q, setQ] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const prodTree = useMemo(() => buildProductHierarchy(ds), [ds]);
  const locTree = useMemo(() => buildLocationHierarchy(ds), [ds]);
  const needle = q.trim().toLowerCase();
  const cur = ds.settings?.currency ?? "INR";

  const toggle = (key: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const firstSiteFor = (prodId: string) =>
    (ds.location_products ?? []).find((lp) => lp.product === prodId)?.location ??
    (ds.locations ?? []).find((l) => l.type === "plant" || l.type === "dc" || l.type === "warehouse")?.id ??
    "";

  return (
    <div className="md-studio-body" data-testid="md-hierarchy-view">
      <StageHeader
        n="MD"
        title="Master Data Hierarchies (Product & Org)"
        kicker="Products by division and family, and places by region and type. Open one to edit it or see its plan."
        right={
          <div className="row" style={{ gap: 6 }}>
            {navCollapsed && <button type="button" className="btn sm ghost nowrap" onClick={onToggleNav}>
              Show tables
            </button>}
            <button
              type="button"
              className={`btn sm ${treeKind === "product" ? "primary" : ""}`}
              onClick={() => setTreeKind("product")}
              data-testid="hierarchy-tab-product"
            >
              Products ({ds.products?.length ?? 0})
            </button>
            <button
              type="button"
              className={`btn sm ${treeKind === "location" ? "primary" : ""}`}
              onClick={() => setTreeKind("location")}
              data-testid="hierarchy-tab-location"
            >
              Places ({ds.locations?.length ?? 0})
            </button>
          </div>
        }
      />

      <div className="content md-content">
        <MasterDataCompletenessStrip ds={ds} activeView="hierarchies" />

        <div className="md-toolbar">
          <input
            className="input md-search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={treeKind === "product" ? "Search division, family or product…" : "Search company, region or place…"}
            aria-label="Filter hierarchy"
          />
          <span className="spacer" />
          <a className="btn sm" href={href("data", treeKind === "product" ? "products" : "locations")}>
            Open the {treeKind === "product" ? "products" : "places"} table →
          </a>
        </div>

        {treeKind === "product" ? (
          <div className="stack" data-testid="product-hierarchy-tree">
            {prodTree.map((div) => {
              const filteredFams = div.families
                .map((fam) => ({
                  ...fam,
                  skus: !needle
                    ? fam.skus
                    : fam.skus.filter(
                        (s) =>
                          div.name.toLowerCase().includes(needle) ||
                          fam.name.toLowerCase().includes(needle) ||
                          s.id.toLowerCase().includes(needle) ||
                          s.name.toLowerCase().includes(needle) ||
                          s.setupGroup.toLowerCase().includes(needle),
                      ),
                }))
                .filter((f) => f.skus.length > 0);
              if (filteredFams.length === 0) return null;
              const divKey = `div:${div.name}`;
              const isClosed = collapsed.has(divKey);
              return (
                <Panel
                  key={div.name}
                  flush
                  title={
                    <button
                      type="button"
                      className="md-tree-toggle"
                      onClick={() => toggle(divKey)}
                      aria-expanded={!isClosed}
                    >
                      <span className="mono faint">{isClosed ? "▸" : "▾"}</span>{" "}
                      <b>{div.name}</b>{" "}
                      <span className="faint small">
                        · {filteredFams.length} famil{filteredFams.length === 1 ? "y" : "ies"} ·{" "}
                        {plural(filteredFams.reduce((sum, f) => sum + f.skus.length, 0), "product")}
                      </span>
                    </button>
                  }
                >
                  {!isClosed && (
                    <div className="md-tree-body">
                      {filteredFams.map((fam) => (
                        <div key={fam.name} className="md-tree-branch">
                          <div className="md-tree-branch-head">
                            <b>{fam.name}</b>
                            <span className="faint small">
                              {plural(fam.skus.length, "product")}
                              {fam.fgCount ? ` · ${fam.fgCount} sold` : ""}
                              {fam.sfgCount ? ` · ${fam.sfgCount} made in between` : ""}
                              {fam.rmPkgCount ? ` · ${fam.rmPkgCount} bought` : ""}
                            </span>
                          </div>
                          <div className="table-wrap">
                            <table className="t">
                              <thead>
                                <tr>
                                  <th>Product</th>
                                  <th>Type</th>
                                  <th>Unit · changeover group</th>
                                  <th>Stock account</th>
                                  <th className="num">Cost</th>
                                  <th className="num">Price</th>
                                  <th>Set up for</th>
                                  <th />
                                </tr>
                              </thead>
                              <tbody>
                                {fam.skus.map((s) => {
                                  const site = firstSiteFor(s.id);
                                  return (
                                    <tr key={s.id}>
                                      <td>
                                        <a href={href("data", "products", s.id)}><b>{s.name}</b></a>
                                        <div className="faint small mono">{s.id}</div>
                                      </td>
                                      <td className="mono small">{s.type}</td>
                                      <td className="small">
                                        {s.baseUom} · <span className="mono">{s.setupGroup}</span>
                                      </td>
                                      <td className="small muted">{s.valuationClass}</td>
                                      <td className="num mono">{qty(s.standardCost)} {cur}</td>
                                      <td className="num mono">{s.sellingPrice != null ? `${qty(s.sellingPrice)} ${cur}` : "—"}</td>
                                      <td className="small muted">
                                        {plural(s.siteCount, "place")}
                                        {s.bomCount > 0 ? ` · ${plural(s.bomCount, "recipe")}` : ""}
                                        {s.pirCount > 0 ? ` · ${plural(s.pirCount, "supplier")}` : ""}
                                        {s.ppdsCount > 0 ? " · scheduled" : ""}
                                      </td>
                                      <td className="nowrap">
                                        {site && (
                                          <a className="btn sm ghost" href={href("material", s.id, site, "basic")}>
                                            Open →
                                          </a>
                                        )}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </Panel>
              );
            })}
          </div>
        ) : (
          <div className="stack" data-testid="location-hierarchy-tree">
            {locTree.map((ent) => {
              const filteredRegions = ent.regions
                .map((r) => ({
                  ...r,
                  sites: !needle
                    ? r.sites
                    : r.sites.filter(
                        (s) =>
                          ent.entityName.toLowerCase().includes(needle) ||
                          r.region.toLowerCase().includes(needle) ||
                          s.id.toLowerCase().includes(needle) ||
                          s.name.toLowerCase().includes(needle) ||
                          s.type.toLowerCase().includes(needle),
                      ),
                }))
                .filter((r) => r.sites.length > 0);
              if (filteredRegions.length === 0) return null;
              return (
                <Panel
                  key={ent.entityId}
                  flush
                  title={
                    <span>
                      <b>{ent.entityName}</b>
                      <span className="faint small">
                        {" "}· <span className="mono">{ent.entityId}</span>
                        {ent.taxId ? ` · GSTIN ${ent.taxId}` : ""} · {plural(ent.siteCount, "place")}
                      </span>
                    </span>
                  }
                >
                  <div className="md-tree-body">
                    {filteredRegions.map((reg) => (
                      <div key={reg.region} className="md-tree-branch">
                        <div className="md-tree-branch-head">
                          <b>{reg.region}</b>
                          <span className="faint small">{plural(reg.sites.length, "place")}</span>
                        </div>
                        <div className="table-wrap">
                          <table className="t">
                            <thead>
                              <tr>
                                <th>Place</th>
                                <th>Role</th>
                                <th>Level</th>
                                <th>Buying / selling team</th>
                                <th>Calendar</th>
                                <th className="num">Products</th>
                                <th className="num">Machines</th>
                                <th className="num">Lanes in / out</th>
                              </tr>
                            </thead>
                            <tbody>
                              {reg.sites.map((s) => (
                                <tr key={s.id}>
                                  <td>
                                    <a href={href("data", "locations", s.id)}><b>{s.name}</b></a>
                                    <div className="faint small mono">{s.id}</div>
                                  </td>
                                  <td className="small">{s.type}</td>
                                  <td className="small muted">{s.tierLabel}</td>
                                  <td className="small mono">{s.purchasingOrg} / {s.salesOrg}</td>
                                  <td className="small mono">{s.calendar}</td>
                                  <td className="num mono">{s.skuCount}</td>
                                  <td className="num mono">{s.resourceCount}</td>
                                  <td className="num mono">{s.inboundLanes} / {s.outboundLanes}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    ))}
                  </div>
                </Panel>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
export function BusinessPartnerDirectoryView({
  ds,
  navCollapsed,
  onToggleNav,
}: {
  ds: Dataset;
  navCollapsed: boolean;
  onToggleNav: () => void;
}) {
  const [roleFilter, setRoleFilter] = useState<"all" | "supplier" | "customer" | "missing" | "blocked">("all");
  const [q, setQ] = useState("");
  const partners = useMemo(() => buildBusinessPartnerDirectory(ds), [ds]);
  const needle = q.trim().toLowerCase();

  const visible = partners.filter((p) => {
    if (roleFilter === "supplier" && p.role !== "supplier") return false;
    if (roleFilter === "customer" && p.role !== "customer") return false;
    if (roleFilter === "missing" && p.hasCommercialRecord) return false;
    if (roleFilter === "blocked" && !p.blocked) return false;
    if (!needle) return true;
    return (
      p.name.toLowerCase().includes(needle) ||
      p.locationId.toLowerCase().includes(needle) ||
      p.bpNumber.toLowerCase().includes(needle) ||
      p.taxId.toLowerCase().includes(needle) ||
      p.region.toLowerCase().includes(needle)
    );
  });

  const suppliersCount = partners.filter((p) => p.role === "supplier").length;
  const customersCount = partners.filter((p) => p.role === "customer").length;
  const missingCount = partners.filter((p) => !p.hasCommercialRecord).length;
  const blockedCount = partners.filter((p) => p.blocked).length;

  const ensureCommercialRecord = (row: (typeof partners)[number]) => {
    if (row.hasCommercialRecord) {
      go("data", row.commercialCollection, row.locationId);
      return;
    }
    store.update((d) => {
      if (row.role === "supplier") {
        const list = (d.vendors ??= []);
        if (!list.some((v) => v.supplier === row.locationId)) {
          list.push({
            supplier: row.locationId,
            currency: row.currency,
            confirmation_required: false,
            blocked: false,
            block_reason: "",
          } as unknown as NonNullable<Dataset["vendors"]>[number]);
        }
      } else {
        const list = (d.customers ??= []);
        if (!list.some((c) => c.customer === row.locationId)) {
          list.push({
            customer: row.locationId,
            payment_terms: null,
            credit_limit: null,
            discount: 0,
            blocked: false,
            block_reason: "",
          } as unknown as NonNullable<Dataset["customers"]>[number]);
        }
      }
    });
    go("data", row.commercialCollection, row.locationId);
  };

  return (
    <div className="md-studio-body" data-testid="md-bp-view">
      <StageHeader
        n="BP"
        title="Suppliers and customers"
        kicker="Suppliers and customers in one place: tax numbers, delivery and payment terms, credit limits and blocks."
        right={
          <div className="row" style={{ gap: 6 }}>
            {navCollapsed && <button type="button" className="btn sm ghost nowrap" onClick={onToggleNav}>
              Show tables
            </button>}
            <a className="btn sm" href={href("data", "vendors")}>Supplier terms</a>
            <a className="btn sm" href={href("data", "customers")}>Customer terms</a>
          </div>
        }
      />

      <div className="content md-content">
        <MasterDataCompletenessStrip ds={ds} activeView="partners" />

        <div className="md-toolbar">
          <input
            className="input md-search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search number, name, GSTIN or region…"
            aria-label="Search suppliers and customers"
          />
          <div className="row wrap" style={{ gap: 4 }} role="group" aria-label="Filter suppliers and customers">
            {(
              [
                ["all", `All (${partners.length})`],
                ["supplier", `Suppliers (${suppliersCount})`],
                ["customer", `Customers (${customersCount})`],
                ["missing", `No terms yet (${missingCount})`],
                ["blocked", `Blocked (${blockedCount})`],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`btn sm ${roleFilter === k ? "primary" : "ghost"}`}
                onClick={() => setRoleFilter(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        <Panel flush title={`${visible.length} of ${partners.length}`}>
          {visible.length === 0 ? (
            <Empty title="Nobody matches this filter">
              <p>Suppliers and customers are added under Locations.</p>
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="t">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Role</th>
                    <th>Region</th>
                    <th>GSTIN · delivery terms</th>
                    <th>Payment · credit</th>
                    <th>Prices and orders</th>
                    <th>Status</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {visible.map((p) => (
                    <tr key={`${p.role}-${p.locationId}`}>
                      <td>
                        <b>{p.name}</b>
                        <div className="faint small mono">{[p.bpNumber, p.locationId].filter(Boolean).join(" · ")}</div>
                      </td>
                      <td className="small">
                        {p.role === "supplier" ? "Supplier" : "Customer"}
                        <div className="faint small mono">{p.accountGroup}</div>
                      </td>
                      <td className="small">
                        {p.region} {p.country ? `(${p.country})` : ""}
                        <div className="faint small mono">{p.orgCode}</div>
                      </td>
                      <td className="small mono">
                        {p.taxId || <span className="faint">not entered</span>}
                        <div className="faint small">{p.incoterms}</div>
                      </td>
                      <td className="small">
                        {p.paymentTerms || <span className="faint">not entered</span>}
                        {p.creditLimit != null && (
                          <div className="faint small mono">Limit {qty(p.creditLimit)} {p.currency}</div>
                        )}
                      </td>
                      <td className="small muted">
                        {p.role === "supplier"
                          ? `${plural(p.infoRecordOrPriceCount, "price")} · ${plural(p.contractCount, "contract")} · ${plural(p.openOrderCount, "order")}`
                          : `${plural(p.infoRecordOrPriceCount, "price")} · ${plural(p.openOrderCount, "order")}`}
                      </td>
                      <td className="small">
                        {p.blocked ? (
                          <Badge sev="error">Blocked{p.blockReason ? `: ${p.blockReason}` : ""}</Badge>
                        ) : p.hasCommercialRecord ? (
                          <Badge sev="ok">Terms entered</Badge>
                        ) : (
                          <Badge sev="warning">No terms yet</Badge>
                        )}
                      </td>
                      <td className="nowrap">
                        <Edits>
                          <button
                            type="button"
                            className={`btn sm ${p.hasCommercialRecord ? "ghost" : "primary"}`}
                            onClick={() => ensureCommercialRecord(p)}
                          >
                            {p.hasCommercialRecord ? "Edit →" : "+ Add details"}
                          </button>
                        </Edits>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
export function SourceListMatrixView({
  ds,
  navCollapsed,
  onToggleNav,
}: {
  ds: Dataset;
  navCollapsed: boolean;
  onToggleNav: () => void;
}) {
  const [q, setQ] = useState("");
  const [onlyWarn, setOnlyWarn] = useState(false);
  const audit = useMemo(() => buildSourceListAudit(ds), [ds]);
  const needle = q.trim().toLowerCase();
  const defaultCur = ds.settings?.currency ?? "INR";

  const visibleGroups = audit.groups.filter((g) => {
    if (onlyWarn && g.warnings.length === 0) return false;
    if (!needle) return true;
    return (
      g.product.toLowerCase().includes(needle) ||
      g.productName.toLowerCase().includes(needle) ||
      g.location.toLowerCase().includes(needle) ||
      g.locationName.toLowerCase().includes(needle) ||
      g.entries.some((e) => e.supplier.toLowerCase().includes(needle) || e.id.toLowerCase().includes(needle))
    );
  });

  const createPirForSku = (product: string, location: string) => {
    // the supplier, the price and the lead time are the planner's to enter: only a choice that isn't one is made here
    const suppliers = (ds.locations ?? []).filter((l) => l.type === "supplier");
    const existing = ds.purchasing_sources ?? [];
    let n = existing.length + 1;
    while (existing.some((x) => x.id === `PIR-${n}`)) n++;
    const newId = `PIR-${n}`;
    store.update((d) => {
      const list = (d.purchasing_sources ??= []);
      list.push({
        id: newId,
        supplier: suppliers.length === 1 ? suppliers[0].id : "",
        location,
        product,
        currency: defaultCur,
        min_order_qty: 0,
        order_multiple: 1,
        priority: 1,
        share: 1,
      } as unknown as PurchasingSource);
    });
    go("data", "purchasing_sources", newId);
  };

  return (
    <div className="md-studio-body" data-testid="md-sourcelist-view">
      <StageHeader
        
        title="Who supplies what"
        kicker="Which suppliers may supply each product to each place, for how long, and in what share."
        right={
          <div className="row" style={{ gap: 6 }}>
            {navCollapsed && <button type="button" className="btn sm ghost nowrap" onClick={onToggleNav}>
              Show tables
            </button>}
            <a className="btn sm primary" href={href("data", "purchasing_sources")}>
              Open all purchase prices →
            </a>
          </div>
        }
      />

      <div className="content md-content">
        <MasterDataCompletenessStrip ds={ds} activeView="sourcelist" />

        {audit.unassignedExternalSkus.length > 0 && (
          <Panel
            flush
            title={`Bought products nobody supplies yet (${audit.unassignedExternalSkus.length})`}
          >
            <div className="table-wrap">
              <table className="t">
                <thead><tr><th>Product</th><th>Place</th><th>Problem</th><th /></tr></thead>
                <tbody>
                  {audit.unassignedExternalSkus.map((u) => (
                    <tr key={`${u.product}-${u.location}`}>
                      <td><b>{u.productName}</b> <span className="faint small mono">{u.product}</span></td>
                      <td>{u.locationName} <span className="faint small mono">{u.location}</span></td>
                      <td className="small"><Badge sev="error">No supplier and no lane into this place</Badge></td>
                      <td className="nowrap">
                        <Edits>
                          <button
                            type="button"
                            className="btn sm primary"
                            onClick={() => createPirForSku(u.product, u.location)}
                          >
                            + Add a supplier
                          </button>
                        </Edits>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        )}

        <div className="md-toolbar">
          <input
            className="input md-search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Filter by product, place or supplier…"
            aria-label="Filter"
          />
          <button
            type="button"
            className={`btn sm ${onlyWarn ? "primary" : "ghost"}`}
            onClick={() => setOnlyWarn((v) => !v)}
          >
            To check only ({audit.groups.filter((g) => g.warnings.length > 0).length})
          </button>
        </div>

        {visibleGroups.length === 0 ? (
          <Panel>
            <Empty title="Nothing matches this filter">
              <p>Suppliers are added under Purchase prices.</p>
            </Empty>
          </Panel>
        ) : (
          <div className="stack">
            {visibleGroups.map((g) => (
              <Panel
                key={g.key}
                flush
                title={
                  <span>
                    <b>{g.productName}</b> <span className="faint small mono">{g.product}</span>{" "}
                    <span className="faint small">at</span> <b>{g.locationName}</b>{" "}
                    <span className="faint small">
                      · {plural(g.entries.length, "supplier")}
                      {g.totalQuotaPct != null ? ` · shares ${g.totalQuotaPct} %` : ""}
                      {g.hasFixedVendor ? " · one supplier fixed" : ""}
                    </span>
                  </span>
                }
                actions={
                  <div className="row" style={{ gap: 6 }}>
                    <a className="btn sm ghost" href={href("material", g.product, g.location, "purchasing")}>
                      Open the product →
                    </a>
                    <Edits>
                      <button type="button" className="btn sm" onClick={() => createPirForSku(g.product, g.location)}>
                        + Add a supplier
                      </button>
                    </Edits>
                  </div>
                }
              >
                {g.warnings.length > 0 && (
                  <div className="banner warning small" style={{ margin: "10px 14px" }}>
                    {g.warnings.join(" · ")}
                  </div>
                )}
                <div className="table-wrap">
                  <table className="t">
                    <thead>
                      <tr>
                        <th>Price record</th>
                        <th>Supplier</th>
                        <th>Kind</th>
                        <th className="num">Price</th>
                        <th className="num">Lead time</th>
                        <th className="num">Smallest order / pack</th>
                        <th>Order of choice · share</th>
                        <th>Rules</th>
                        <th>Valid</th>
                      </tr>
                    </thead>
                    <tbody>
                      {g.entries.map((e) => (
                        <tr key={e.id}>
                          <td className="mono small"><a href={href("data", "purchasing_sources", e.id)}><b>{e.id}</b></a></td>
                          <td className="small"><b><Loc id={e.supplier} /></b>{e.incoterms ? <span className="faint"> · {e.incoterms}</span> : ""}</td>
                          <td className="small">{e.infoCategory}</td>
                          <td className="num mono">{qty(e.price)} {e.currency}</td>
                          <td className="num mono">{qty(e.leadTimeDays)} d</td>
                          <td className="num mono small">{qty(e.moq)} / {qty(e.orderMultiple)}</td>
                          <td className="small mono">{e.priority}{e.quotaPct != null ? ` · ${e.quotaPct}%` : ""}</td>
                          <td className="small">
                            {e.fixedVendor && <Badge sev="ok">Always this one</Badge>}{" "}
                            {e.blocked && <Badge sev="error">Blocked</Badge>}{" "}
                            {e.expired && <Badge sev="warning">Expired</Badge>}{" "}
                            {e.mrpRelevant.startsWith("0") && <span className="muted">not used by the plan</span>}
                          </td>
                          <td className="small muted">
                            {!e.validFrom && !e.validTo
                              ? "Always"
                              : `${e.validFrom ? day(e.validFrom) : "…"} → ${e.validTo ? day(e.validTo) : "…"}`}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Panel>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
