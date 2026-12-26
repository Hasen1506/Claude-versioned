/**
 * Phase 9.3: Multi-Store / Multi-SKU Promo & Demand Event Campaign Builder.
 *
 * Makes defining complex network promotions effortless: target 1 store, N selected
 * stores, an entire region, or all stores × 1 SKU, a product family, or all SKUs,
 * with live projected unit & revenue uplift preview before committing to ds.events.
 */
import { useMemo, useState } from "react";
import type { Dataset, DemandEvent, ForecastResult } from "../api/types";
import { Kept } from "./SaveStatus";
import { Badge, Edits, Panel } from "./ui";
import { money, plural, qty } from "../lib/format";
import { store } from "../state/store";

type ScopeMode = "all" | "group" | "pick";

const EVENT_KINDS: { id: DemandEvent["kind"]; label: string; hint: string }[] = [
  { id: "promo", label: "Promotion", hint: "Discount, BOGO, or end-cap display" },
  { id: "price_change", label: "Price change", hint: "Temporary or permanent price shift" },
  { id: "launch", label: "Product launch", hint: "Introductory marketing push" },
  { id: "store_opening", label: "Store opening", hint: "Grand opening foot-traffic surge" },
  { id: "competitor", label: "Competitor event", hint: "Expected demand drag or halo" },
  { id: "disruption", label: "Disruption", hint: "Weather, strike, or supply shock" },
];

function addDaysIso(iso: string, days: number): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function PromoStudio({
  ds,
  fc,
  onClose,
}: {
  ds: Dataset;
  fc?: ForecastResult | null;
  onClose?: () => void;
}) {
  const startDefault = ds.settings.planning_start;
  const [name, setName] = useState("");
  const [kind, setKind] = useState<DemandEvent["kind"]>("promo");
  const [start, setStart] = useState(startDefault);
  const [end, setEnd] = useState(addDaysIso(startDefault, 13));
  const [liftPct, setLiftPct] = useState("25");

  // Location targeting
  const demandLocations = useMemo(
    () => (ds.locations ?? []).filter((l) => l.type !== "supplier"),
    [ds.locations],
  );
  const regions = useMemo(
    () => [...new Set(demandLocations.map((l) => l.region).filter(Boolean) as string[])].sort(),
    [demandLocations],
  );
  const [locMode, setLocMode] = useState<ScopeMode>("pick");
  const [selectedRegions, setSelectedRegions] = useState<string[]>([]);
  const [selectedLocs, setSelectedLocs] = useState<string[]>(() =>
    demandLocations.length ? [demandLocations[0].id] : [],
  );

  // Product targeting
  const sellableProducts = useMemo(
    () => (ds.products ?? []).filter((p) => p.type === "FG" || p.type === "SFG" || !p.type),
    [ds.products],
  );
  const families = useMemo(
    () => [...new Set(sellableProducts.map((p) => p.family).filter(Boolean) as string[])].sort(),
    [sellableProducts],
  );
  const [prodMode, setProdMode] = useState<ScopeMode>("pick");
  const [selectedFamilies, setSelectedFamilies] = useState<string[]>([]);
  const [selectedProds, setSelectedProds] = useState<string[]>(() =>
    sellableProducts.length ? [sellableProducts[0].id] : [],
  );

  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  // Resolve concrete target IDs (empty array = all)
  const resolvedLocations = useMemo(() => {
    if (locMode === "all") return [] as string[];
    if (locMode === "group") {
      if (!selectedRegions.length) return [];
      return demandLocations.filter((l) => l.region && selectedRegions.includes(l.region)).map((l) => l.id);
    }
    return selectedLocs;
  }, [locMode, selectedRegions, selectedLocs, demandLocations]);

  const resolvedProducts = useMemo(() => {
    if (prodMode === "all") return [] as string[];
    if (prodMode === "group") {
      if (!selectedFamilies.length) return [];
      return sellableProducts.filter((p) => p.family && selectedFamilies.includes(p.family)).map((p) => p.id);
    }
    return selectedProds;
  }, [prodMode, selectedFamilies, selectedProds, sellableProducts]);

  // Live impact preview across the forecast or demand table
  const preview = useMemo(() => {
    const lift = Number(liftPct) / 100;
    const validLift = Number.isFinite(lift) ? lift : 0;
    const locSet = new Set(resolvedLocations);
    const prodSet = new Set(resolvedProducts);
    const matchesLoc = (id: string) => locMode === "all" || (locSet.size > 0 && locSet.has(id));
    const matchesProd = (id: string) => prodMode === "all" || (prodSet.size > 0 && prodSet.has(id));

    const prodPrice = new Map(
      (ds.products ?? []).map((p) => [p.id, p.price || null]),
    );

    let matchedSeries = 0;
    let baselineUnits = 0;
    let incrementalUnits = 0;
    let incrementalRevenue = 0;
    const unpriced = new Set<string>();

    if (fc?.ok && fc.series.length) {
      for (const s of fc.series) {
        if (!matchesLoc(s.location) || !matchesProd(s.product)) continue;
        matchedSeries++;
        const price = prodPrice.get(s.product) ?? null;
        for (const p of s.forecast) {
          if (p.end <= start || p.start > end) continue;
          baselineUnits += p.statistical;
          const inc = p.statistical * validLift;
          incrementalUnits += inc;
          if (price === null) unpriced.add(s.product);
          else incrementalRevenue += inc * price;
        }
      }
    } else {
      const seen = new Set<string>();
      for (const d of ds.demand ?? []) {
        if (!matchesLoc(d.location) || !matchesProd(d.product)) continue;
        seen.add(`${d.location}|${d.product}`);
        if (d.date >= start && d.date <= end) {
          const price = prodPrice.get(d.product) ?? null;
          baselineUnits += d.qty;
          incrementalUnits += d.qty * validLift;
          if (price === null) unpriced.add(d.product);
          else incrementalRevenue += d.qty * validLift * price;
        }
      }
      matchedSeries = seen.size;
    }

    return {
      matchedSeries,
      locCount: locMode === "all" ? demandLocations.length : resolvedLocations.length,
      prodCount: prodMode === "all" ? sellableProducts.length : resolvedProducts.length,
      baselineUnits: Math.round(baselineUnits),
      incrementalUnits: Math.round(incrementalUnits),
      incrementalRevenue: Math.round(incrementalRevenue),
      unpriced: unpriced.size,
      validLift,
    };
  }, [ds, fc, start, end, liftPct, locMode, prodMode, resolvedLocations, resolvedProducts, demandLocations.length, sellableProducts.length]);

  const toggleItem = (list: string[], id: string, setter: (v: string[]) => void) => {
    setter(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  };

  const canSave =
    (locMode === "all" || resolvedLocations.length > 0) &&
    (prodMode === "all" || resolvedProducts.length > 0) &&
    Number.isFinite(Number(liftPct)) &&
    start <= end;

  const saveCampaign = () => {
    if (!canSave) return;
    const lift = Number(liftPct) / 100;
    const label =
      name.trim() ||
      `${EVENT_KINDS.find((k) => k.id === kind)?.label ?? "Promo"} (${Number(liftPct) >= 0 ? "+" : ""}${liftPct}%)`;
    const kept = store.update((d) => {
      const taken = new Set((d.events ?? []).map((e) => e.id));
      let n = (d.events?.length ?? 0) + 1;
      while (taken.has(`EV-${n}`)) n++;
      const evt: DemandEvent = {
        id: `EV-${n}`,
        name: label,
        kind,
        start,
        end,
        lift,
        products: prodMode === "all" ? [] : resolvedProducts,
        locations: locMode === "all" ? [] : resolvedLocations,
      };
      d.events = [...(d.events ?? []), evt];
    });
    if (!kept) return;
    setSavedNotice(`"${label}" across ${preview.locCount} location(s) & ${preview.prodCount} product(s). Recalculating forecast…`);
    setName("");
    void store.run("forecast");
  };

  const existingEvents = ds.events ?? [];

  return (
    <Panel
      className="promo-studio"
      title={
        <div className="row wrap" style={{ gap: 8 }}>
          <h3>Promotions and events</h3>
          <Badge sev="info">{existingEvents.length} active events</Badge>
        </div>
      }
      actions={onClose && <button type="button" className="btn sm ghost" onClick={onClose}>Close</button>}
    >
      <div className="stack" data-testid="promo-studio">
        <p className="small muted" style={{ margin: 0 }}>
          Define a promotion, price change, store opening, or launch across <b>one store, a region, or your entire network</b>.
          Past events are automatically cleansed from history; future events lift the forecast across every matched store–SKU series.
        </p>

        {savedNotice && (
          <div className="banner ok" role="status">
            <Kept>Saved</Kept><span>{savedNotice}</span>
            <span className="spacer" />
            <button type="button" className="btn sm ghost" onClick={() => setSavedNotice(null)}>✕</button>
          </div>
        )}

        <div className="promo-grid">
          {/* Column 1: Campaign details */}
          <div className="promo-box">
            <div className="promo-box-title">1. Campaign &amp; Lift</div>
            <div className="stack" style={{ gap: 10 }}>
              <label className="promo-field">
                <span>Campaign name</span>
                <input
                  className="input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Back-to-School Store Promo"
                  data-testid="promo-name-input"
                />
              </label>
              <div className="row wrap" style={{ gap: 10 }}>
                <label className="promo-field" style={{ flex: "1 1 150px" }}>
                  <span>Event type</span>
                  <select className="select" value={kind} onChange={(e) => setKind(e.target.value as DemandEvent["kind"])}>
                    {EVENT_KINDS.map((k) => (
                      <option key={k.id} value={k.id}>{k.label}</option>
                    ))}
                  </select>
                </label>
                <label className="promo-field" style={{ width: 120 }}>
                  <span>Expected lift (%)</span>
                  <div className="row" style={{ gap: 4 }}>
                    <input
                      className="input num"
                      type="number"
                      step={5}
                      value={liftPct}
                      onChange={(e) => setLiftPct(e.target.value)}
                      data-testid="promo-lift-input"
                    />
                    <span className="small muted">%</span>
                  </div>
                </label>
              </div>
              <div className="row wrap" style={{ gap: 10 }}>
                <label className="promo-field" style={{ flex: "1 1 130px" }}>
                  <span>Start date</span>
                  <input
                    className="input"
                    type="date"
                    value={start}
                    onChange={(e) => {
                      setStart(e.target.value);
                      if (e.target.value > end) setEnd(e.target.value);
                    }}
                  />
                </label>
                <label className="promo-field" style={{ flex: "1 1 130px" }}>
                  <span>End date</span>
                  <input
                    className="input"
                    type="date"
                    min={start}
                    value={end}
                    onChange={(e) => setEnd(e.target.value)}
                  />
                </label>
              </div>
            </div>
          </div>

          {/* Column 2: Store / Location Scope */}
          <div className="promo-box">
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
              <span className="promo-box-title" style={{ margin: 0 }}>2. Stores &amp; Locations</span>
              <div className="seg sm" role="radiogroup" aria-label="Location scope">
                <button type="button" className={locMode === "pick" ? "on" : ""} onClick={() => setLocMode("pick")}>Pick</button>
                {regions.length > 0 && (
                  <button type="button" className={locMode === "group" ? "on" : ""} onClick={() => setLocMode("group")}>Region</button>
                )}
                <button type="button" className={locMode === "all" ? "on" : ""} onClick={() => setLocMode("all")}>All</button>
              </div>
            </div>

            {locMode === "all" ? (
              <div className="small muted">Applies to all <b>{demandLocations.length}</b> demand locations across the network.</div>
            ) : locMode === "group" ? (
              <div className="promo-chip-list">
                {regions.map((r) => {
                  const on = selectedRegions.includes(r);
                  return (
                    <button
                      key={r}
                      type="button"
                      className={`chip ${on ? "on" : ""}`}
                      onClick={() => toggleItem(selectedRegions, r, setSelectedRegions)}
                    >
                      {on ? "✓ " : ""}{r}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="promo-check-list">
                {demandLocations.map((l) => (
                  <label key={l.id} className="promo-check-item">
                    <input
                      type="checkbox"
                      checked={selectedLocs.includes(l.id)}
                      onChange={() => toggleItem(selectedLocs, l.id, setSelectedLocs)}
                    />
                    <span><b>{l.name || l.id}</b> <span className="faint small">({l.type})</span></span>
                  </label>
                ))}
              </div>
            )}
          </div>

          {/* Column 3: SKU / Product Scope */}
          <div className="promo-box">
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
              <span className="promo-box-title" style={{ margin: 0 }}>3. Products &amp; Families</span>
              <div className="seg sm" role="radiogroup" aria-label="Product scope">
                <button type="button" className={prodMode === "pick" ? "on" : ""} onClick={() => setProdMode("pick")}>Pick</button>
                {families.length > 0 && (
                  <button type="button" className={prodMode === "group" ? "on" : ""} onClick={() => setProdMode("group")}>Family</button>
                )}
                <button type="button" className={prodMode === "all" ? "on" : ""} onClick={() => setProdMode("all")}>All</button>
              </div>
            </div>

            {prodMode === "all" ? (
              <div className="small muted">Applies to all <b>{sellableProducts.length}</b> finished / sellable SKUs.</div>
            ) : prodMode === "group" ? (
              <div className="promo-chip-list">
                {families.map((f) => {
                  const on = selectedFamilies.includes(f);
                  return (
                    <button
                      key={f}
                      type="button"
                      className={`chip ${on ? "on" : ""}`}
                      onClick={() => toggleItem(selectedFamilies, f, setSelectedFamilies)}
                    >
                      {on ? "✓ " : ""}{f}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="promo-check-list">
                {sellableProducts.slice(0, 80).map((p) => (
                  <label key={p.id} className="promo-check-item">
                    <input
                      type="checkbox"
                      checked={selectedProds.includes(p.id)}
                      onChange={() => toggleItem(selectedProds, p.id, setSelectedProds)}
                    />
                    <span><b>{p.name || p.id}</b> <span className="faint small">{p.id}</span></span>
                  </label>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Live Projected Impact Strip + Save Action */}
        <div className="promo-impact-bar" data-testid="promo-impact-preview">
          <div className="row wrap" style={{ gap: 16 }}>
            <div>
              <div className="faint small">Scope</div>
              <b>{preview.locCount} location{preview.locCount === 1 ? "" : "s"} × {preview.prodCount} SKU{preview.prodCount === 1 ? "" : "s"}</b>
              <span className="faint small"> ({preview.matchedSeries} active series)</span>
            </div>
            <div>
              <div className="faint small">Projected unit lift</div>
              <b className="num" style={{ color: preview.incrementalUnits >= 0 ? "var(--good-text)" : "var(--critical-text)" }}>
                {preview.incrementalUnits >= 0 ? "+" : ""}{qty(preview.incrementalUnits)} units
              </b>
            </div>
            <div>
              <div className="faint small">More sales, at the uplift you set</div>
              <b className="num">{preview.incrementalRevenue >= 0 ? "+" : ""}{money(preview.incrementalRevenue, ds.settings.currency)}</b>
              {preview.unpriced > 0 && <div className="small muted">{plural(preview.unpriced, "product")} without a price left out</div>}
            </div>
          </div>
          <Edits>
            <button
              type="button"
              className="btn primary"
              disabled={!canSave}
              onClick={saveCampaign}
              data-testid="promo-save-btn"
            >
              Add campaign &amp; refresh forecast
            </button>
          </Edits>
        </div>
      </div>
    </Panel>
  );
}
