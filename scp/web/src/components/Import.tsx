// Upload a table from CSV or Excel (or paste it), see exactly which rows will be added, updated or skipped and why,
// then apply. Phase 9.1: Automatically detects and bootstraps unknown products, locations, resources, and
// location_products pairs (opt-out checkbox ON by default) so importing messy spreadsheets never breaks downstream planning.
import { useMemo, useState } from "react";
import { Edits } from "../components/ui";
import type { Dataset } from "../api/types";
import { columnsFor, exportRows, templateRows, unpivotPeriods, type ImportKind } from "../lib/importer";
import { commitImportWithBootstrap, previewImportWithBootstrap } from "../lib/importBootstrap";
import { download, parseDelimited, readFile, toCsv, type Grid } from "../lib/tabular";
import { byKey, type CollectionKey } from "../model/collections";
import { useSchema } from "../schema/SchemaForm";
import { store } from "../state/store";
import { Badge, Panel } from "./ui";

const KIND_LABEL: Record<ImportKind, string> = {
  records: "Production sources, one row each",
  bom: "Bill of material lines (plant, product, component, quantity)",
  routing: "Routing steps (plant, product, step, machine, hours)",
};

export function ImportPanel({ ds, ckey, onClose, kinds }: { ds: Dataset; ckey: CollectionKey; onClose: () => void; kinds?: ImportKind[] }) {
  const schema = useSchema();
  const def = byKey[ckey];
  const [kind, setKind] = useState<ImportKind>(kinds?.[0] ?? "records");
  const [grid, setGrid] = useState<Grid | null>(null);
  const [paste, setPaste] = useState("");
  const [file, setFile] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [dayFirst, setDayFirst] = useState(true);
  const [replace, setReplace] = useState(false);
  const [autoBootstrap, setAutoBootstrap] = useState(true);
  const [done, setDone] = useState<string | null>(null);

  const cols = useMemo(() => (schema ? columnsFor(schema, ckey, kind) : []), [schema, ckey, kind]);
  // months (or weeks) across the top of a sales sheet become one row per period
  const wide = useMemo(() => (grid && (ckey === "demand" || ckey === "history") ? unpivotPeriods(grid, dayFirst) : null), [grid, ckey, dayFirst]);
  const table = wide?.grid ?? grid;

  const preview = useMemo(
    () => (table && cols.length ? previewImportWithBootstrap(ds, table, cols, ckey, kind, { dayFirst, autoBootstrap }) : null),
    [table, cols, ds, ckey, kind, dayFirst, autoBootstrap],
  );
  const res = preview?.res ?? null;
  const plan = preview?.plan ?? null;
  const viewDs = preview?.virtualDs ?? ds;

  if (!schema) return null;

  const base = kind === "records" ? def.label.toLowerCase().replace(/\s+/g, "-") : kind;
  const load = async (f: File | undefined) => {
    if (!f) return;
    setErr(null);
    setDone(null);
    try {
      setGrid(await readFile(f));
      setFile(f.name);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const good = res?.rows.filter((r) => r.record) ?? [];
  const adds = good.filter((r) => r.action === "add").length;
  const ups = good.filter((r) => r.action === "update").length;
  const bad = (res?.rows.length ?? 0) - good.length;

  const apply = () => {
    if (!table || !res) return;
    let summary = "";
    store.update((d) => {
      const outcome = commitImportWithBootstrap(d, table, cols, ckey, kind, { dayFirst, autoBootstrap, replace });
      const extras: string[] = [];
      if (outcome.created.createdProducts) extras.push(`${outcome.created.createdProducts} new product${outcome.created.createdProducts === 1 ? "" : "s"}`);
      if (outcome.created.createdLocations) extras.push(`${outcome.created.createdLocations} new location${outcome.created.createdLocations === 1 ? "" : "s"}`);
      if (outcome.created.createdResources) extras.push(`${outcome.created.createdResources} new resource${outcome.created.createdResources === 1 ? "" : "s"}`);
      if (outcome.created.createdLocationProducts) extras.push(`${outcome.created.createdLocationProducts} stocking pair${outcome.created.createdLocationProducts === 1 ? "" : "s"}`);
      summary = `${outcome.imported} row${outcome.imported === 1 ? "" : "s"} imported${outcome.skipped ? `; ${outcome.skipped} skipped` : ""}${extras.length ? ` · Auto-created ${extras.join(", ")} in Master Data` : ""}. Undo (Ctrl+Z) reverts everything.`;
    });
    setDone(summary);
    setGrid(null);
    setPaste("");
    setFile("");
  };

  const dates = cols.some((c) => c.kind === "date");
  const name = (k: "product" | "location", id: string) =>
    ((k === "product" ? viewDs.products : viewDs.locations) ?? []).find((x) => x.id === id)?.name || id;

  const hasAutoCreates = !!plan && (plan.totalMissingEntities > 0 || plan.missingLocationProductsCount > 0);
  const autoCreateSummary = plan
    ? [
        plan.products.length ? `${plan.products.length} new product${plan.products.length === 1 ? "" : "s"} (${plan.products.slice(0, 4).map((p) => p.id).join(", ")}${plan.products.length > 4 ? "…" : ""})` : "",
        plan.locations.length ? `${plan.locations.length} new location${plan.locations.length === 1 ? "" : "s"} (${plan.locations.slice(0, 4).map((l) => l.id).join(", ")}${plan.locations.length > 4 ? "…" : ""})` : "",
        plan.resources.length ? `${plan.resources.length} new resource${plan.resources.length === 1 ? "" : "s"}` : "",
        plan.missingLocationProductsCount ? `${plan.missingLocationProductsCount} stocking pair${plan.missingLocationProductsCount === 1 ? "" : "s"}` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  return (
    <Panel
      className="import"
      title={<h3>Upload {kind === "records" ? def.label.toLowerCase() : kind === "bom" ? "bills of material" : "routings"}</h3>}
      actions={<button className="btn sm ghost" onClick={onClose}>Close</button>}
    >
      <div className="stack" data-testid="import-panel">
        {kinds && kinds.length > 1 && (
          <div className="row wrap">
            <span className="small muted">The file holds</span>
            <select className="select" style={{ width: "auto" }} value={kind} onChange={(e) => { setKind(e.target.value as ImportKind); setGrid(null); }} aria-label="The file holds">
              {kinds.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
            </select>
          </div>
        )}
        <div className="import-help">
          <p className="small">
            One row per {kind === "records" ? def.singular : kind === "bom" ? "component of a product" : "step"}, first row the column names. CSV, Excel (.xlsx) or text pasted from a spreadsheet.
            Columns can be in any order; names like “Qty”, “SKU”, “Store”, or “Item” are recognised automatically — and <b>unknown products or stores can be auto-created in Master Data on import</b>.
          </p>
          <details>
            <summary className="small">The columns</summary>
            <table className="t small">
              <tbody>
                {cols.map((c) => (
                  <tr key={c.path}>
                    <td className="mono">{c.header}</td>
                    <td>{c.label}{c.required && <b> (required)</b>}</td>
                    <td className="faint">
                      {c.enum
                        ? `one of ${c.enum.join(", ")}`
                        : c.kind === "date"
                        ? ckey === "demand" || ckey === "history"
                          ? "a date, e.g. 2026-10-05, or a month (Oct 2026) or week (2026-W41)"
                          : "a date, e.g. 2026-10-05"
                        : c.percent
                        ? "a percentage, e.g. 5"
                        : c.kind === "list"
                        ? "several, separated by ;"
                        : c.ref
                        ? `a ${c.ref} id or name (auto-created if new)`
                        : c.help ?? ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
          <div className="row wrap">
            <button className="btn sm" onClick={() => download(`${base}-template.csv`, toCsv(templateRows(ds, ckey, cols, kind)))}>Download a template</button>
            <button className="btn sm ghost" onClick={() => download(`${base}.csv`, toCsv(exportRows(ds, ckey, cols, kind)))}>Download the current table</button>
          </div>
        </div>
        <div className="row wrap">
          <label className="btn primary">
            Choose a file…
            <input type="file" accept=".csv,.tsv,.txt,.xlsx" hidden onChange={(e) => load(e.target.files?.[0])} aria-label="Choose a file" />
          </label>
          {file && <span className="small">{file}</span>}
        </div>
        <details>
          <summary className="small">…or paste from a spreadsheet</summary>
          <textarea
            className="input"
            rows={6}
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
            aria-label="Paste rows"
            placeholder={cols.slice(0, 5).map((c) => c.header).join("\t")}
            style={{ width: "100%", fontFamily: "var(--mono)", fontSize: 12 }}
          />
          <button
            className="btn sm"
            disabled={!paste.trim()}
            data-testid="import-parse-paste-btn"
            onClick={() => {
              setGrid(parseDelimited(paste));
              setFile("pasted rows");
              setDone(null);
            }}
          >
            Read the pasted rows
          </button>
        </details>
        {err && <div className="banner error" role="alert">{err}</div>}
        {done && <div className="banner ok" role="status" data-testid="import-done-banner">{done}</div>}
        {res && (
          <>
            {res.missing.length > 0 && (
              <div className="banner error" role="alert">
                The file has no {res.missing.map((c) => `“${c.header}”`).join(", ")} column{res.missing.length > 1 ? "s" : ""}, which {res.missing.length > 1 ? "are" : "is"} needed.
                Rename a column to match, or start from the template.
              </div>
            )}
            {wide && (
              <div className="banner info">
                The file has {wide.periods} periods across the top: each becomes its own row, with a month or week spread over its days.
              </div>
            )}
            <div className="small">
              Columns read:{" "}
              {table![0].map((h, i) => (
                <span key={i} className={`chip ${res.mapped[i] ? "" : "faint"}`} title={res.mapped[i] ? res.mapped[i]!.label : "not used"}>
                  {h}{res.mapped[i] ? ` → ${res.mapped[i]!.label}` : " (not used)"}
                </span>
              ))}
            </div>
            {dates && (
              <label className="row small">
                <input type="checkbox" checked={dayFirst} onChange={(e) => setDayFirst(e.target.checked)} />
                Dates like 05/10/2026 are day/month/year
              </label>
            )}
            {hasAutoCreates && (
              <div className={`banner ${autoBootstrap ? "info" : "warning"}`} data-testid="import-bootstrap-banner">
                <label className="row" style={{ gap: 8, cursor: "pointer", alignItems: "flex-start" }}>
                  <input
                    type="checkbox"
                    checked={autoBootstrap}
                    onChange={(e) => setAutoBootstrap(e.target.checked)}
                    style={{ marginTop: 3 }}
                    data-testid="import-auto-bootstrap-toggle"
                  />
                  <span>
                    <b>Auto-create missing master records so planning runs immediately with zero errors:</b>{" "}
                    <span className="small">{autoCreateSummary}</span>
                  </span>
                </label>
              </div>
            )}
            {!res.missing.length && (
              <div className="row wrap">
                <Badge sev="ok">{kind === "records" ? `${adds} new` : `${good.length} ${kind === "bom" ? "parts" : "steps"}`}</Badge>
                {ups > 0 && <Badge sev="info">{ups} update existing</Badge>}
                {bad > 0 && <Badge sev="error">{bad} can't be read</Badge>}
              </div>
            )}
            <div className="table-wrap" style={{ maxHeight: 320 }}>
              <table className="t small">
                <thead>
                  <tr><th>Row</th><th>What happens</th>{table![0].map((h, i) => <th key={i}>{h}</th>)}</tr>
                </thead>
                <tbody>
                  {res.rows.slice(0, 300).map((r, n) => (
                    <tr key={n} className={r.problems.length ? "bad" : ""}>
                      <td className="num">{r.line}</td>
                      <td>
                        {res.missing.length ? (
                          <span className="faint">not imported: a column is missing</span>
                        ) : r.problems.length ? (
                          <span className="err-text">{r.problems.join("; ")}</span>
                        ) : kind !== "records" ? (
                          `${kind === "bom" ? "a part" : "a step"} of ${name("product", r.record!.product as string)} at ${name("location", r.record!.location as string)}`
                        ) : (
                          (r.action === "update" ? "updates " + r.key : "added") +
                          (typeof r.record?.period_days === "number" && r.record.period_days > 1 && !grid![0].some((h) => /period|days|spread/i.test(h))
                            ? `, spread over ${r.record.period_days} days`
                            : "")
                        )}
                      </td>
                      {table![n + 1]?.map((c, i) => <td key={i}>{c}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {res.rows.length > 300 && <p className="faint small">Showing the first 300 of {res.rows.length} rows.</p>}
            {kind === "records" && (
              <label className="row small">
                <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
                Replace every {def.singular} now in the table ({((ds as unknown as Record<string, unknown[]>)[ckey] ?? []).length}) with the file's rows
              </label>
            )}
            {kind !== "records" && (
              <p className="small muted">
                Each product's {kind === "bom" ? "components" : "steps"} in the file replace the ones it has now; a product made nowhere yet gets a new production source.
              </p>
            )}
            <div className="row">
              <Edits>
                <button
                  className="btn primary"
                  disabled={!good.length || res.missing.length > 0}
                  onClick={apply}
                  data-testid="import-commit-btn"
                >
                  Import {good.length} row{good.length === 1 ? "" : "s"}
                </button>
              </Edits>
              <button className="btn ghost" onClick={() => { setGrid(null); setFile(""); }}>Start again</button>
            </div>
          </>
        )}
      </div>
    </Panel>
  );
}
