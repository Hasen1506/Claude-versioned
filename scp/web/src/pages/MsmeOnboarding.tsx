/**
 * Section 3 — 10-Minute Guided MSME Setup Wizard
 * 4 plain-English steps:
 *   1. Company & GST details
 *   2. Products & Suppliers (inline editable table + Paste from Excel/CSV + Starter Factory preset)
 *   3. Stock & Weekly Sales check
 *   4. Review & Build Live Plan → loads schema-valid Dataset, runs full planAll(), opens MSME Today's Actions
 */
import { useState } from "react";
import type { Dataset } from "../api/types";
import { Panel, StageHeader } from "../components/ui";
import {
  buildMsmeDataset,
  parsePastedProducts,
  STARTER_FACTORY_PRODUCTS,
  type MsmeProductRow,
} from "../lib/msmeOnboarding";
import { go } from "../lib/router";
import { money } from "../lib/format";
import { detectIndustryType, INDUSTRY_LIST, INDUSTRY_PROFILES, type IndustryType } from "../lib/industryProfile";
import { setWorkspaceMode } from "../lib/workspaceMode";
import { store } from "../state/store";
import { nextMonday } from "./Company";

type Step = 1 | 2 | 3 | 4;

const STEPS: { id: Step; label: string }[] = [
  { id: 1, label: "1. Company & GST" },
  { id: 2, label: "2. Products & Suppliers" },
  { id: 3, label: "3. Stock & Sales" },
  { id: 4, label: "4. Launch Live Plan" },
];

export function MsmeOnboarding({ ds }: { ds?: Dataset | null }) {
  const [step, setStep] = useState<Step>(1);

  const existingPlant = ds?.locations?.find((l) => l.type === "plant");
  const existingCustomer = ds?.locations?.find((l) => l.type === "customer");
  const inferredRegion =
    ds?.settings.company_region ||
    (ds?.settings.company_address?.match(/Tamil Nadu|Maharashtra|Karnataka|Gujarat|Delhi|Telangana|Europe|US-East/i)?.[0] ?? "");
  const cleanName = ds?.settings.company_name
    ? ds.settings.company_name.replace(/^Example case:\s*/i, "").replace(/\s*\(fictional\)\s*/gi, "").trim()
    : "";

  // Step 1: Company profile (derived from active company when open, or clean starter defaults when starting fresh)
  const [companyName, setCompanyName] = useState(cleanName || "");
  const [industry, setIndustry] = useState<IndustryType>(() => detectIndustryType(ds));
  const [currency, setCurrency] = useState(ds?.settings.currency || "INR");
  const [region, setRegion] = useState(inferredRegion || "");
  const [taxId, setTaxId] = useState(ds?.settings.company_tax_id || "");
  const [gstRatePct, setGstRatePct] = useState<number>(Math.round((ds?.sales?.tax_rate ?? 0.18) * 100));
  const [plantName, setPlantName] = useState(existingPlant?.name || "");
  const [customerName, setCustomerName] = useState(existingCustomer?.name || "");
  const [customerRegion, setCustomerRegion] = useState(existingCustomer?.region || inferredRegion || "");
  const [customerTaxId, setCustomerTaxId] = useState("");
  const [planningStart, setPlanningStart] = useState(ds?.settings.planning_start || nextMonday());
  const indProfile = INDUSTRY_PROFILES[industry];
  const isInr = currency === "INR";

  // Step 2 & 3: Products, stock, weekly sales
  const [products, setProducts] = useState<MsmeProductRow[]>(() =>
    STARTER_FACTORY_PRODUCTS.map((p) => ({ ...p })),
  );
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const [launching, setLaunching] = useState(false);

  const updateProduct = (idx: number, patch: Partial<MsmeProductRow>) => {
    setProducts((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const addBlankProduct = (kind: "finished" | "raw") => {
    const num = products.length + 1;
    setProducts((prev) => [
      ...prev,
      {
        sku: kind === "raw" ? `RM-NEW-${num}` : `FG-NEW-${num}`,
        name: kind === "raw" ? `New Raw Material ${num}` : `New Finished Product ${num}`,
        kind,
        uom: "EA",
        sellingPrice: kind === "finished" ? 1000 : 0,
        unitCost: kind === "finished" ? 600 : 200,
        onHand: 100,
        weeklySales: kind === "finished" ? 60 : 0,
        leadTimeDays: kind === "raw" ? 7 : 2,
        supplierName: kind === "raw" ? "Primary Supplier" : "In-house Plant",
      },
    ]);
  };

  const applyPaste = () => {
    const parsed = parsePastedProducts(pasteText);
    if (parsed.length === 0) {
      setPasteNotice("No valid rows found. Paste columns: SKU, Name, Type (finished/raw), Price, Cost, Stock, Weekly Sales, Lead Days, Supplier.");
      return;
    }
    setProducts(parsed);
    setPasteNotice(`Imported ${parsed.length} items from your spreadsheet paste.`);
    setPasteOpen(false);
  };

  const handleLaunch = async () => {
    setLaunching(true);
    try {
      const built = buildMsmeDataset({
        companyName,
        industry,
        currency,
        region,
        taxId,
        gstRatePct,
        plantName,
        customerName,
        customerRegion,
        customerTaxId,
        planningStart,
        products,
      });
      setWorkspaceMode("msme");
      store.load(built);
      go("msme");
      void store.planAll();
    } finally {
      setLaunching(false);
    }
  };

  const fgCount = products.filter((p) => p.kind === "finished").length;
  const rmCount = products.filter((p) => p.kind === "raw").length;
  const estWeeklyRev = products
    .filter((p) => p.kind === "finished")
    .reduce((s, p) => s + p.weeklySales * p.sellingPrice, 0);

  return (
    <div data-testid="msme-onboarding">
      <StageHeader
        title="10-Minute Quick Setup"
        kicker={`Set up your operations, products, stock, and ${isInr ? "GST" : "tax"} details in 4 plain steps — we configure calendars, safety buffers, ${indProfile.hasManufacturing ? "BOMs" : "replenishment lanes"}, and forecasts automatically.`}
      />

      <div className="content stack" style={{ gap: 16 }}>
        {/* Step Bar */}
        <nav className="msme-step-bar" aria-label="Setup steps">
          {STEPS.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`msme-step-btn ${step === s.id ? "active" : step > s.id ? "done" : ""}`}
              onClick={() => setStep(s.id)}
              data-testid={`wizard-step-${s.id}`}
            >
              {s.id === 1 ? (isInr ? "1. Company & GST" : "1. Company & Tax") : s.label}
            </button>
          ))}
        </nav>

        {/* STEP 1: Company & Industry Profile */}
        {step === 1 && (
          <Panel title="Step 1 · Your Company, Industry Blueprint & Tax Profile">
            <div className="msme-bank-grid">
              <label className="msme-field">
                <span>Company name</span>
                <input
                  className="input"
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  placeholder="e.g. Acme Industrial Systems"
                  data-testid="wiz-company-name"
                />
              </label>
              <label className="msme-field">
                <span>Industry blueprint</span>
                <select
                  className="select"
                  value={industry}
                  onChange={(e) => setIndustry(e.target.value as IndustryType)}
                  data-testid="wiz-industry-select"
                >
                  {INDUSTRY_LIST.map((ind) => (
                    <option key={ind.id} value={ind.id}>{ind.label}</option>
                  ))}
                </select>
              </label>
              <label className="msme-field">
                <span>Currency</span>
                <select className="select" value={currency} onChange={(e) => setCurrency(e.target.value)}>
                  <option value="INR">INR (Indian Rupee)</option>
                  <option value="USD">USD (US Dollar)</option>
                  <option value="EUR">EUR (Euro)</option>
                  <option value="GBP">GBP (British Pound)</option>
                  <option value="AED">AED (UAE Dirham)</option>
                </select>
              </label>
              <label className="msme-field">
                <span>{isInr ? "State / Region (GST split)" : "Region / State"}</span>
                <input className="input" value={region} onChange={(e) => setRegion(e.target.value)} />
              </label>
              <label className="msme-field">
                <span>{isInr ? "Company GSTIN / Tax ID" : "Company Tax / VAT ID"}</span>
                <input className="input mono" value={taxId} onChange={(e) => setTaxId(e.target.value.toUpperCase())} />
              </label>
              <label className="msme-field">
                <span>{isInr ? "Default GST rate (%)" : "Default Tax / VAT rate (%)"}</span>
                <input
                  className="input mono"
                  type="number"
                  min={0}
                  max={50}
                  value={gstRatePct}
                  onChange={(e) => setGstRatePct(Number(e.target.value) || 0)}
                />
              </label>
              <label className="msme-field">
                <span>{indProfile.terms.onboardingPlantLabel}</span>
                <input className="input" value={plantName} placeholder={indProfile.terms.sitePlaceholder} onChange={(e) => setPlantName(e.target.value)} />
              </label>
              <label className="msme-field">
                <span>Primary customer / distributor name</span>
                <input className="input" value={customerName} onChange={(e) => setCustomerName(e.target.value)} />
              </label>
              <label className="msme-field">
                <span>Customer state / region</span>
                <input className="input" value={customerRegion} onChange={(e) => setCustomerRegion(e.target.value)} />
              </label>
              <label className="msme-field">
                <span>{isInr ? "Customer GSTIN (optional)" : "Customer Tax / VAT ID (optional)"}</span>
                <input
                  className="input mono"
                  value={customerTaxId}
                  onChange={(e) => setCustomerTaxId(e.target.value.toUpperCase())}
                />
              </label>
              <label className="msme-field">
                <span>Plan start date (Monday)</span>
                <input
                  className="input"
                  type="date"
                  value={planningStart}
                  onChange={(e) => setPlanningStart(e.target.value)}
                />
              </label>
            </div>
            <div className="row" style={{ justifyContent: "flex-end", marginTop: 16 }}>
              <button type="button" className="btn primary" onClick={() => setStep(2)} data-testid="wiz-next-1">
                Next: Products &amp; Suppliers →
              </button>
            </div>
          </Panel>
        )}

        {/* STEP 2: Products & Suppliers */}
        {step === 2 && (
          <Panel
            title="Step 2 · Products You Sell & Raw Materials You Buy"
            actions={
              <div className="row wrap" style={{ gap: 6 }}>
                <button type="button" className="btn sm" onClick={() => addBlankProduct("finished")}>
                  + Finished Product
                </button>
                <button type="button" className="btn sm" onClick={() => addBlankProduct("raw")}>
                  + Raw Material
                </button>
                <button type="button" className="btn sm ghost" onClick={() => setPasteOpen((v) => !v)}>
                  {pasteOpen ? "Hide Paste Box" : "Paste from Excel / CSV"}
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  onClick={() => {
                    setProducts(STARTER_FACTORY_PRODUCTS.map((p) => ({ ...p })));
                    setPasteNotice("Loaded 5-item Starter Appliance Factory template.");
                  }}
                >
                  Load Starter Factory
                </button>
              </div>
            }
          >
            {pasteNotice && (
              <div className="banner info" style={{ marginBottom: 10 }}>
                <span>{pasteNotice}</span>
                <span className="spacer" />
                <button type="button" className="btn sm ghost" onClick={() => setPasteNotice(null)}>✕</button>
              </div>
            )}

            {pasteOpen && (
              <div className="msme-share-box" style={{ marginBottom: 12 }}>
                <div className="small" style={{ marginBottom: 6 }}>
                  <b>Paste rows directly from Excel, Google Sheets, or Tally CSV:</b>{" "}
                  <span className="muted">SKU, Name, Type (finished/raw), Selling Price, Unit Cost, Stock, Weekly Sales, Lead Days, Supplier</span>
                </div>
                <textarea
                  className="input mono small"
                  rows={5}
                  style={{ width: "100%" }}
                  placeholder={"FG-01,Steel Bottle 1L,finished,450,240,300,120,2,In-house Plant\nRM-01,304 Steel Sheet,raw,0,140,200,0,10,Jindal Metals"}
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  data-testid="wiz-paste-area"
                />
                <div className="row" style={{ marginTop: 8, gap: 8 }}>
                  <button type="button" className="btn sm primary" onClick={applyPaste} data-testid="wiz-apply-paste">
                    Import pasted rows
                  </button>
                  <button type="button" className="btn sm ghost" onClick={() => setPasteOpen(false)}>
                    Cancel
                  </button>
                </div>
              </div>
            )}

            <div className="table-wrap">
              <table className="t" aria-label="Products and raw materials">
                <thead>
                  <tr>
                    <th>Code</th>
                    <th>Name</th>
                    <th>Type</th>
                    <th className="num">Sell price ({currency})</th>
                    <th className="num">Unit cost ({currency})</th>
                    <th className="num">Lead days</th>
                    <th>Supplier / Plant</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {products.map((p, i) => (
                    <tr key={i}>
                      <td>
                        <input
                          className="input sm mono"
                          style={{ width: 118 }}
                          value={p.sku}
                          onChange={(e) => updateProduct(i, { sku: e.target.value })}
                        />
                      </td>
                      <td>
                        <input
                          className="input sm"
                          style={{ minWidth: 160 }}
                          value={p.name}
                          onChange={(e) => updateProduct(i, { name: e.target.value })}
                        />
                      </td>
                      <td>
                        <select
                          className="select"
                          value={p.kind}
                          onChange={(e) => updateProduct(i, { kind: e.target.value as "finished" | "raw" })}
                        >
                          <option value="finished">Finished Good</option>
                          <option value="raw">Raw Material</option>
                        </select>
                      </td>
                      <td className="num">
                        <input
                          className="input sm num"
                          style={{ width: 88 }}
                          type="number"
                          disabled={p.kind === "raw"}
                          value={p.kind === "raw" ? 0 : p.sellingPrice}
                          onChange={(e) => updateProduct(i, { sellingPrice: Math.max(0, Number(e.target.value) || 0) })}
                        />
                      </td>
                      <td className="num">
                        <input
                          className="input sm num"
                          style={{ width: 88 }}
                          type="number"
                          value={p.unitCost}
                          onChange={(e) => updateProduct(i, { unitCost: Math.max(0, Number(e.target.value) || 0) })}
                        />
                      </td>
                      <td className="num">
                        <input
                          className="input sm num"
                          style={{ width: 64 }}
                          type="number"
                          min={1}
                          value={p.leadTimeDays}
                          onChange={(e) => updateProduct(i, { leadTimeDays: Math.max(1, Number(e.target.value) || 1) })}
                        />
                      </td>
                      <td>
                        <input
                          className="input sm"
                          style={{ minWidth: 140 }}
                          value={p.supplierName}
                          onChange={(e) => updateProduct(i, { supplierName: e.target.value })}
                        />
                      </td>
                      <td>
                        {products.length > 1 && (
                          <button
                            type="button"
                            className="btn sm ghost"
                            aria-label={`Remove ${p.name}`}
                            onClick={() => setProducts(products.filter((_, idx) => idx !== i))}
                          >
                            ✕
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="row" style={{ justifyContent: "space-between", marginTop: 16 }}>
              <button type="button" className="btn ghost" onClick={() => setStep(1)}>
                ← Back
              </button>
              <button type="button" className="btn primary" onClick={() => setStep(3)} data-testid="wiz-next-2">
                Next: Current Stock &amp; Sales →
              </button>
            </div>
          </Panel>
        )}

        {/* STEP 3: Current Stock & Weekly Sales */}
        {step === 3 && (
          <Panel title="Step 3 · Current Stock on Hand & Average Weekly Sales">
            <p className="muted small" style={{ marginTop: 0 }}>
              Tell us roughly how many units are in your factory today and how many finished units you sell per week.
              We automatically build 16 weeks of demand history, safety stock buffers, and initial customer orders.
            </p>
            <div className="table-wrap">
              <table className="t" aria-label="Current stock and weekly sales">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th>Type</th>
                    <th className="num">Current stock on hand</th>
                    <th className="num">Avg. weekly sales (units)</th>
                    <th className="num">Weeks of stock cover</th>
                  </tr>
                </thead>
                <tbody>
                  {products.map((p, i) => {
                    const cover = p.kind === "finished" && p.weeklySales > 0 ? (p.onHand / p.weeklySales).toFixed(1) : "—";
                    return (
                      <tr key={i}>
                        <td>
                          <b>{p.name}</b>
                          <div className="faint small mono">{p.sku}</div>
                        </td>
                        <td>{p.kind === "finished" ? "Finished Good" : "Raw Material"}</td>
                        <td className="num">
                          <input
                            className="input sm num"
                            style={{ width: 100 }}
                            type="number"
                            min={0}
                            value={p.onHand}
                            onChange={(e) => updateProduct(i, { onHand: Math.max(0, Number(e.target.value) || 0) })}
                          />
                        </td>
                        <td className="num">
                          {p.kind === "finished" ? (
                            <input
                              className="input sm num"
                              style={{ width: 100 }}
                              type="number"
                              min={0}
                              value={p.weeklySales}
                              onChange={(e) => updateProduct(i, { weeklySales: Math.max(0, Number(e.target.value) || 0) })}
                            />
                          ) : (
                            <span className="faint small">Auto from BOM</span>
                          )}
                        </td>
                        <td className="num mono">{cover === "—" ? "—" : `${cover} wks`}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="row" style={{ justifyContent: "space-between", marginTop: 16 }}>
              <button type="button" className="btn ghost" onClick={() => setStep(2)}>
                ← Back
              </button>
              <button type="button" className="btn primary" onClick={() => setStep(4)} data-testid="wiz-next-3">
                Next: Review &amp; Launch →
              </button>
            </div>
          </Panel>
        )}

        {/* STEP 4: Review & Launch */}
        {step === 4 && (
          <Panel title="Step 4 · Ready to Build Your Live Supply Chain & Billing Workspace">
            <div className="msme-kpi-grid" style={{ marginBottom: 14 }}>
              <div className="msme-kpi-card">
                <div className="msme-kpi-label">Company &amp; Blueprint</div>
                <div className="msme-kpi-val" style={{ fontSize: 17 }}>{companyName || "New Company"}</div>
                <div className="msme-kpi-sub">{indProfile.shortLabel} · {isInr ? `GST ${gstRatePct}%` : `Tax ${gstRatePct}%`} · {currency}</div>
              </div>
              <div className="msme-kpi-card">
                <div className="msme-kpi-label">Catalog ready</div>
                <div className="msme-kpi-val mono">{fgCount} FG · {rmCount} RM</div>
                <div className="msme-kpi-sub">{indProfile.hasManufacturing ? "Auto-wired BOMs & suppliers" : "Auto-wired suppliers & replenishment"}</div>
              </div>
              <div className="msme-kpi-card">
                <div className="msme-kpi-label">Est. weekly revenue</div>
                <div className="msme-kpi-val mono">
                  {money(estWeeklyRev, currency)}
                </div>
                <div className="msme-kpi-sub">12-week forecast + booked orders</div>
              </div>
              <div className="msme-kpi-card">
                <div className="msme-kpi-label">Auto-configured</div>
                <div className="msme-kpi-val" style={{ fontSize: 17 }}>6-day calendar</div>
                <div className="msme-kpi-sub">{isInr ? "Safety stock, Tally XML & GSTR-1" : "Safety stock, invoicing & tax export"}</div>
              </div>
            </div>

            <p className="muted small">
              Clicking <b>Build &amp; Calculate Live Plan</b> loads your company into the workspace, runs the full demand
              forecast, material requirement plan, capacity check, and opens your plain-English <b>Today&apos;s Actions</b> screen.
            </p>

            <div className="row" style={{ justifyContent: "space-between", marginTop: 16 }}>
              <button type="button" className="btn ghost" onClick={() => setStep(3)}>
                ← Back
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={launching}
                onClick={() => void handleLaunch()}
                data-testid="wiz-launch-btn"
              >
                {launching ? "Building live workspace…" : "Build & Calculate Live Plan"}
              </button>
            </div>
          </Panel>
        )}
      </div>
    </div>
  );
}
