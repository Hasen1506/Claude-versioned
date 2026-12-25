// Every batch: where it lies, how long it keeps, where it came from and who got it. The list to work through before
// goods expire, and the one to open when a batch is recalled.
import { Fragment, useState } from "react";
import { api } from "../api/client";
import type { Dataset } from "../api/types";
import type { BatchRow } from "../../../../server/engine/batchTypes";
import { Kept } from "../components/SaveStatus";
import { Badge, CardTable, Edits, Empty, MoreRows, Panel, Reading, ROW_LIMIT, StatTile } from "../components/ui";
import { day, money, plural, qty } from "../lib/format";
import { useLatest } from "../lib/latest";
import { Loc, Prod, useNames } from "../lib/names";
import { store } from "../state/store";
import { TYPE_WORD, postAct } from "./ExecutionStock";

const keyOf = (r: BatchRow) => `${r.product}|${r.batch}`;

function Left({ r }: { r: BatchRow }) {
  if (r.days_left === null) return <span className="faint">keeps</span>;
  if (r.expired) return <Badge sev={r.qty > 1e-6 ? "error" : "info"}>expired {plural(-r.days_left, "day")} ago</Badge>;
  return <Badge sev={r.days_left <= 7 ? "warning" : "info"}>{r.days_left === 0 ? "last day" : `${plural(r.days_left, "day")} left`}</Badge>;
}

export function Batches({ ds }: { ds: Dataset }) {
  const nm = useNames();
  const out = useLatest(() => api.batches(ds), [ds]);
  const [find, setFind] = useState("");
  const [gone, setGone] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const v = out.value;
  if (out.error) return <div className="banner error" role="alert"><Badge sev="error">Could not read the batches</Badge>{out.error}</div>;
  if (!v) return <Panel title="Batches"><p className="faint row" style={{ gap: 8 }}><span className="spin" aria-hidden />Reading the batches…</p></Panel>;
  if (!v.rows.length) return <Panel><Empty title="No batches yet">A product with a shelf life, or marked “kept by batch”, gets a batch number and an expiry date with every receipt.</Empty></Panel>;
  const act = async (action: "scrap_expired" | "move", extra: Parameters<typeof postAct>[2]) => {
    setBusy(true); setErr(null); setMsg(null);
    try { setMsg((await postAct(ds, action, extra)).text); } catch (e) { setErr(String(e).replace(/^Error:\s*/, "")); } finally { setBusy(false); }
  };
  /** Everything of the batch that can still be used is held back, place by place. */
  const hold = async (r: BatchRow) => {
    let cur = ds;
    setBusy(true); setErr(null); setMsg(null);
    try {
      let n = 0;
      for (const a of r.at.filter((x) => x.stock_type !== "blocked" && x.qty > 1e-6)) {
        const res = await api.postActual(cur, "move", { location: a.location, product: r.product, qty: a.qty, batch: r.batch, stock_type: a.stock_type as "unrestricted" | "quality", to_type: "blocked", note: "Batch held back" });
        cur = res.dataset; n += a.qty;
      }
      store.replace(cur, ds);
      await store.run("actuals");
      setMsg(`${qty(n)} of batch ${r.batch} blocked: not planned, promised or shipped until somebody unblocks it.`);
    } catch (e) { setErr(String(e).replace(/^Error:\s*/, "")); } finally { setBusy(false); }
  };
  const here = v.rows.filter((r) => r.qty > 1e-6), expired = here.filter((r) => r.expired), soon = here.filter((r) => !r.expired && r.days_left !== null && r.days_left <= 30);
  const sum = (rows: { value: number }[]) => rows.reduce((t, r) => t + r.value, 0);
  const q = find.trim().toLowerCase();
  const shown = v.rows.filter((r) => (gone || q || r.qty > 1e-6) && (!q || [r.batch, r.supplier_batch, r.product, nm.prod(r.product), ...r.came.map((c) => c.order ?? "")].some((x) => x.toLowerCase().includes(q))));
  return (
    <div className="stack">
      <div className="grid-auto">
        <StatTile label="Batches in stock" value={qty(here.length)} sub={money(sum(here), v.currency)} />
        <StatTile label="Expired" value={money(sum(expired), v.currency)} sub={expired.length ? `${plural(expired.length, "batch", "batches")} still in stock` : "none in stock"} tone={expired.length ? "hl" : undefined} />
        <StatTile label="Expires within 30 days" value={money(sum(soon), v.currency)} sub={plural(soon.length, "batch", "batches")} />
        <StatTile label="The plan leaves over" value={money(sum(v.unused), v.currency)} sub={v.unused.length ? `will expire unsold at ${plural(v.unused.length, "place")}` : "every batch is used in time"} tone={v.unused.length ? "hl" : undefined} />
      </div>
      {expired.length > 0 && <div className="banner warning"><Badge sev="warning">Expired</Badge>
        <span>{plural(expired.length, "batch", "batches")} worth {money(sum(expired), v.currency)} {expired.length === 1 ? "is" : "are"} past the date. The plan, promises and deliveries leave {expired.length === 1 ? "it" : "them"} out already.</span>
        <span className="spacer" /><Edits><button className="btn sm" disabled={busy} onClick={() => act("scrap_expired", {})}>Scrap what has expired</button></Edits></div>}
      {msg && <div className="banner info" role="status"><Kept>Posted</Kept><span>{msg}</span></div>}
      {err && <div className="banner error" role="alert"><Badge sev="error">Not posted</Badge><span>{err}</span></div>}
      {v.unused.length > 0 && <Panel title="Will expire before the plan uses it" flush><div className="table-wrap"><CardTable label="Left over when it expires">
        <thead><tr><th>Product</th><th>Place</th><th className="num">Left over</th><th className="num">Value</th></tr></thead>
        <tbody>{v.unused.map((u) => <tr key={`${u.location}|${u.product}`}><td><Prod id={u.product} /></td><td><Loc id={u.location} /></td><td className="num">{qty(u.qty)}</td><td className="num">{money(u.value, v.currency)}</td></tr>)}</tbody>
      </CardTable></div></Panel>}
      <Panel flush title="Batches, first to expire on top" actions={<div className="row wrap" style={{ gap: 10 }}>
        <input className="input" style={{ width: 220 }} placeholder="Batch, supplier's batch, product, order" value={find} onChange={(e) => setFind(e.target.value)} aria-label="Find a batch" />
        <label className="row small"><input type="checkbox" checked={gone} onChange={(e) => setGone(e.target.checked)} /> Show used up batches</label></div>}>
        {!shown.length ? <Empty title="No batch like that" /> : <div className="table-wrap"><CardTable label="Batches">
          <thead><tr><th>Batch</th><th>Product</th><th className="num">In stock</th><th className="num">Value</th><th>Good until</th><th>Keeps</th><th className="num">Customers</th><th><span className="sr">Details</span></th></tr></thead>
          <tbody>{shown.slice(0, ROW_LIMIT).map((r) => {
            const k = keyOf(r), is = open === k;
            return <Fragment key={k}><tr>
              <td><b>{r.batch}</b>{r.supplier_batch && <div className="faint small">supplier's {r.supplier_batch}</div>}</td><td><Prod id={r.product} /></td>
              <td className="num">{r.qty > 1e-6 ? qty(r.qty) : <span className="faint">used up</span>}</td><td className="num">{r.qty > 1e-6 ? money(r.value, v.currency) : ""}</td>
              <td>{r.expires_on ? day(r.expires_on) : ""}</td><td><Left r={r} /></td><td className="num">{new Set(r.customers.map((c) => c.customer)).size || ""}</td>
              <td><button className="btn sm ghost" aria-expanded={is} aria-label={`${is ? "Close" : "Trace"} batch ${r.batch}`} onClick={() => setOpen(is ? null : k)}>{is ? "Close" : "Trace"}</button></td>
            </tr>{is && <tr className="sub"><td colSpan={8}><Trace r={r} busy={busy} hold={() => hold(r)} /></td></tr>}</Fragment>;
          })}</tbody>
        </CardTable></div>}
        <MoreRows shown={Math.min(shown.length, ROW_LIMIT)} total={shown.length} what="batches" how="Find a batch, product or order to narrow the list." />
      </Panel>
      <Reading formula="Goods leave first to expire, first out. Stock without a batch leaves last: no date says when it goes off, and a batch that waited behind it could."
        soWhat="To recall a batch: block what is left of it, then use its trace to tell every customer who got it, also inside a product made of it." />
    </div>
  );
}

function Trace({ r, busy, hold }: { r: BatchRow; busy: boolean; hold: () => void }) {
  const usable = r.at.some((a) => a.stock_type !== "blocked" && a.qty > 1e-6);
  return (
    <div className="stack" style={{ gap: 12, padding: "8px 4px" }}>
      <div className="grid-auto">
        <div><b className="small">Came from</b>{r.came.length ? <ul className="plain small">{r.came.map((c, i) => <li key={i}>{day(c.date)}: {qty(c.qty)} at <Loc id={c.location} />{c.from && <> from <Loc id={c.from} /></>}{c.order && <span className="faint"> ({c.order})</span>}</li>)}</ul>
          : <p className="small faint">Not posted here: it was in stock when the company was set up.</p>}</div>
        <div><b className="small">Lies at</b>{r.at.length ? <ul className="plain small">{r.at.map((a, i) => <li key={i}><Loc id={a.location} />: {qty(a.qty)}, {TYPE_WORD[a.stock_type] ?? a.stock_type}</li>)}</ul> : <p className="small faint">Nothing left.</p>}</div>
        <div><b className="small">Used in</b>{r.used.length ? <ul className="plain small">{r.used.map((u, i) => <li key={i}>{day(u.date)}: {qty(u.qty)} for {u.product ? <Prod id={u.product} /> : u.order} <span className="faint">({u.order}{u.batches.length ? `, batch ${[...new Set(u.batches)].join(", ")}` : ""})</span></li>)}</ul>
          : <p className="small faint">No production order.</p>}</div>
      </div>
      <div><b className="small">Customers who got it</b>{r.customers.length ? <ul className="plain small">{r.customers.map((c, i) => <li key={i}>{c.customer ? <Loc id={c.customer} /> : "Customer not recorded"}: {qty(c.qty)} <Prod id={c.product} />{c.batch !== r.batch && <> of batch {c.batch}</>} on {day(c.date)} <span className="faint">({c.order})</span></li>)}</ul>
        : <p className="small faint">None so far.</p>}</div>
      {usable && <Edits><div><button className="btn sm" disabled={busy} onClick={hold}>Block all that is left of it</button></div></Edits>}
    </div>
  );
}
