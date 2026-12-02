import { useMemo, useRef, useState } from "react";
import type { Dataset } from "../api/types";
import { Badge, Edits, Panel, StageHeader, StatTile } from "../components/ui";
import {
  analyzeErpWorkbook,
  ERP_ENTITY_LABELS,
  SAMPLE_MESSY_ERP_SHEETS,
  type ErpEntityKey,
} from "../lib/erpWorkbook";
import { go, href } from "../lib/router";
import { parseDelimited, readXlsxWorkbook, type WorkbookSheet } from "../lib/tabular";
import { store } from "../state/store";

export function ErpOnboarding({ ds }: { ds: Dataset }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [sheets, setSheets] = useState<WorkbookSheet[] | null>(null);
  const [sourceLabel, setSourceLabel] = useState<string>("");
  const [overrides, setOverrides] = useState<Record<string, ErpEntityKey>>({});
  const [replaceExisting, setReplaceExisting] = useState<boolean>(false);
  const [autoHygiene, setAutoHygiene] = useState<boolean>(true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);

  const preview = useMemo(() => {
    if (!sheets || !sheets.length) return null;
    return analyzeErpWorkbook(sheets, ds, {
      entityOverrides: overrides,
      replaceExisting,
      autoHygiene,
    });
  }, [sheets, ds, overrides, replaceExisting, autoHygiene]);

  const handleFiles = async (files: FileList | null) => {
    if (!files || !files.length) return;
    setErr(null);
    setDoneMsg(null);
    setOverrides({});
    try {
      const collected: WorkbookSheet[] = [];
      for (const f of Array.from(files)) {
        if (/\.xlsx$/i.test(f.name)) {
          const wbSheets = await readXlsxWorkbook(await f.arrayBuffer());
          collected.push(...wbSheets);
        } else if (/\.xls$/i.test(f.name)) {
          throw new Error(`"${f.name}" is legacy .xls. Save as .xlsx or CSV first.`);
        } else {
          const grid = parseDelimited(await f.text());
          if (grid.length > 0) {
            collected.push({ name: f.name.replace(/\.[^.]+$/, ""), grid });
          }
        }
      }
      if (!collected.length) throw new Error("No non-empty worksheets or CSV rows found.");
      setSheets(collected);
      setSourceLabel(files.length === 1 ? files[0].name : `${files.length} files`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const loadSamplePack = () => {
    setErr(null);
    setDoneMsg(null);
    setOverrides({});
    setReplaceExisting(false);
    setAutoHygiene(true);
    setSheets(SAMPLE_MESSY_ERP_SHEETS);
    setSourceLabel("Bharat_Valves_Raw_ERP_Export.xlsx (6-sheet demo)");
  };

  const commitImport = async () => {
    if (!preview) return;
    setBusy(true);
    setErr(null);
    try {
      store.replace(preview.resultingDataset, ds);
      const totalImported = Object.values(preview.counts).reduce((a, b) => a + b, 0);
      setDoneMsg(
        `Imported ${totalImported} records across ${preview.sheets.filter((s) => s.entity !== "unknown").length} ERP sheets`
          + (preview.hygieneFixesApplied > 0
            ? ` and auto-repaired ${preview.hygieneFixesApplied} data faults (Hygiene ${preview.hygieneBefore.score} → ${preview.hygieneAfter.score}).`
            : ".")
          + " Running full live plan…",
      );
      await store.planAll();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="erp-onboarding-view">
      <StageHeader
        title="Universal Multi-Sheet ERP Onboarding"
        kicker="Drop one multi-sheet Excel workbook (.xlsx) or a batch of SAP/Oracle/NetSuite CSV exports. We auto-detect every tab, fuzzy-map headers, bootstrap missing master nodes, repair anomalies, and generate an instant live plan."
        right={
          <div className="row" style={{ gap: 8 }}>
            <a className="btn" href={href("setup", "hygiene")}>
              Master Data Hygiene
            </a>
            <a className="btn" href={href("setup")}>
              Back to setup
            </a>
          </div>
        }
      />

      <div className="content stack">
        <Panel
          title="1. Upload ERP Workbook (.xlsx) or Multi-CSV Batch"
          actions={
            <button
              type="button"
              className="btn sm"
              onClick={loadSamplePack}
              data-testid="erp-load-sample-btn"
            >
              Load sample messy ERP pack (6 sheets)
            </button>
          }
        >
          <div className="erp-dropzone">
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,.csv,.tsv,.txt"
              multiple
              style={{ display: "none" }}
              onChange={(e) => void handleFiles(e.target.files)}
            />
            <div className="row between wrap" style={{ gap: 12 }}>
              <div>
                <b>Drop a multi-sheet .xlsx workbook or select multiple CSV exports</b>
                <div className="small faint">
                  Supports SAP MARA/MB52/VBAP exports, NetSuite saved searches, and custom multi-tab spreadsheets.
                  {sourceLabel && (
                    <>
                      {" "}
                      Loaded: <b className="mono">{sourceLabel}</b>
                    </>
                  )}
                </div>
              </div>
              <button type="button" className="btn primary" onClick={() => fileRef.current?.click()}>
                Choose .xlsx / CSV files
              </button>
            </div>
          </div>
        </Panel>

        {err && (
          <div className="banner error" role="alert">
            <Badge sev="error">Import error</Badge>
            {err}
          </div>
        )}

        {doneMsg && (
          <div className="banner ok" role="status" data-testid="erp-committed-banner">
            <Badge sev="ok">Live plan updated</Badge>
            <span>{doneMsg}</span>
            <button type="button" className="btn sm" onClick={() => go("home")} style={{ marginLeft: "auto" }}>
              Open Home Overview
            </button>
          </div>
        )}

        {preview && (
          <>
            <div
              className="grid-auto"
              style={{ gridTemplateColumns: "repeat(4, minmax(0, 1fr))" }}
              data-testid="erp-preview-kpis"
            >
              <StatTile
                label="Detected sheets"
                value={`${preview.sheets.filter((s) => s.entity !== "unknown").length} / ${preview.sheets.length}`}
                sub={`${Object.values(preview.counts).reduce((a, b) => a + b, 0)} rows parsed`}
              />
              <StatTile
                label="Auto-bootstrapped nodes"
                value={preview.bootstrappedLocations.length + preview.bootstrappedProducts.length}
                sub={`${preview.bootstrappedLocations.length} places · ${preview.bootstrappedProducts.length} SKUs`}
              />
              <StatTile
                label="Raw hygiene score"
                value={`${preview.hygieneBefore.score} / 100 (${preview.hygieneBefore.grade})`}
                sub={`${preview.hygieneBefore.total_findings} faults detected`}
                tone={preview.hygieneBefore.score < 80 ? "hl" : undefined}
              />
              <StatTile
                label="Post-hygiene score"
                value={`${preview.hygieneAfter.score} / 100 (${preview.hygieneAfter.grade})`}
                sub={`${preview.hygieneFixesApplied} auto-repairs ready`}
              />
            </div>

            <Panel
              title="2. Auto-Detected Sheet & Column Mapping"
              actions={
                <div className="row wrap" style={{ gap: 12 }}>
                  <label className="row small" style={{ gap: 5, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={autoHygiene}
                      onChange={(e) => setAutoHygiene(e.target.checked)}
                    />
                    Auto-repair data faults
                  </label>
                  <label className="row small" style={{ gap: 5, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={replaceExisting}
                      onChange={(e) => setReplaceExisting(e.target.checked)}
                    />
                    Replace existing tables
                  </label>
                  <Edits>
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={busy}
                      onClick={() => void commitImport()}
                      data-testid="erp-commit-btn"
                    >
                      {busy ? "Importing & planning…" : "Import & run live plan"}
                    </button>
                  </Edits>
                </div>
              }
            >
              <div className="table-wrap">
                <table className="t" aria-label="Detected ERP sheets">
                  <thead>
                    <tr>
                      <th>Sheet / File</th>
                      <th>Detected entity</th>
                      <th className="num">Confidence</th>
                      <th className="num">Rows</th>
                      <th>Fuzzy-mapped fields</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.sheets.map((sh) => (
                      <tr key={sh.name} data-testid="erp-sheet-row">
                        <td className="mono">
                          <b>{sh.name}</b>
                        </td>
                        <td>
                          <select
                            className="select"
                            value={sh.entity}
                            aria-label={`Entity mapping for ${sh.name}`}
                            onChange={(e) =>
                              setOverrides((prev) => ({
                                ...prev,
                                [sh.name]: e.target.value as ErpEntityKey,
                              }))
                            }
                          >
                            {(Object.keys(ERP_ENTITY_LABELS) as ErpEntityKey[]).map((k) => (
                              <option key={k} value={k}>
                                {ERP_ENTITY_LABELS[k]}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="num mono">
                          <Badge sev={sh.confidence >= 70 ? "ok" : sh.confidence >= 40 ? "warning" : "info"}>
                            {sh.confidence}%
                          </Badge>
                        </td>
                        <td className="num mono">{sh.rowCount}</td>
                        <td className="small faint">{sh.mappedFields.join(", ") || "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {(preview.bootstrappedLocations.length > 0 || preview.bootstrappedProducts.length > 0) && (
                <div className="banner" style={{ marginTop: 12 }}>
                  <Badge sev="info">Auto-bootstrap</Badge>
                  <span>
                    Missing master nodes discovered in stock/demand will be created automatically:{" "}
                    {preview.bootstrappedLocations.length > 0 && (
                      <>
                        Locations <b className="mono">{preview.bootstrappedLocations.join(", ")}</b>
                      </>
                    )}
                    {preview.bootstrappedLocations.length > 0 && preview.bootstrappedProducts.length > 0 && " · "}
                    {preview.bootstrappedProducts.length > 0 && (
                      <>
                        Products <b className="mono">{preview.bootstrappedProducts.join(", ")}</b>
                      </>
                    )}
                  </span>
                </div>
              )}
            </Panel>
          </>
        )}
      </div>
    </div>
  );
}
