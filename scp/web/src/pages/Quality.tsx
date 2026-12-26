import { useEffect, useMemo, useState } from "react";
import { api, type QmCharacteristicClient, type QmLotClient, type QmViewClient } from "../api/client";
import type { Dataset } from "../api/types";
import { Badge, CardTable, Edits, Empty, Panel, PickRow, StageHeader, StatTile } from "../components/ui";
import { addDays, day, money, plural, qty } from "../lib/format";
import { useNames } from "../lib/names";
import { href } from "../lib/router";
import { store } from "../state/store";

const FAULT: Record<string, string> = {
  "DIM-OOT": "Size or weight out of tolerance", "VIS-DMG": "Damage or poor finish", "PKG-SEAL": "Packing or seal",
  "MAT-CONTAM": "Wrong or contaminated material", "FUNC-FAIL": "Does not work as it should", "DOC-COA": "Certificate missing", UNSPECIFIED: "No reason given",
};
const FROM: Record<QmLotClient["origin"], string> = {
  purchase_receipt: "Arrived from a supplier", production_receipt: "Made here", stock_audit: "Taken from stock", customer_return: "Returned by a customer",
};
const ANSWER = { pass: "Good", fail: "Bad", pending: "Not recorded" } as const;
const round = (n: number) => Math.round(n * 1000) / 1000;
const SHOWN = 12;

export function Quality({ ds, embedded = false }: { ds: Dataset; embedded?: boolean }) {
  const [view, setView] = useState<QmViewClient | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [closed, setClosed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState("");

  useEffect(() => {
    let live = true;
    api.quality(ds).then((v) => { if (live) setView(v); }, (e) => { if (live) setErr(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, [ds]);

  /** Sends one change; the page keeps what was typed when it is refused. */
  const act = async (action: "create_lot" | "decide" | "toggle_product", extra: Record<string, unknown>) => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const out = await api.qualityAct(ds, action, extra);
      if (!out.ok) { setErr(out.message); return null; }
      store.replace(out.dataset, ds);
      setView(out.view); setMsg(out.message);
      if (action !== "toggle_product") void store.run("actuals");
      return out;
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      return null;
    } finally { setBusy(false); }
  };

  const lots = view?.lots ?? [], shown = lots.filter((l) => (l.status === "closed") === closed);
  const lot = lots.find((l) => l.id === picked) ?? shown[0] ?? null;
  const cur = view?.currency ?? ds.settings.currency, k = view?.kpis;
  const add = !adding && <Edits><button type="button" className="btn" onClick={() => setAdding(true)} data-testid="qm-new-lot-btn">Check goods in stock</button></Edits>;

  const content = (
    <div className="stack" data-testid="qm-studio">
      {msg && <div className="banner ok" role="status" data-testid="qm-status"><span>{msg}</span><span className="spacer" />
        <button type="button" className="btn sm ghost" aria-label="Dismiss" onClick={() => setMsg(null)}>✕</button></div>}
      {err && <div className="banner error" role="alert"><span>{err}</span><span className="spacer" />
        <button type="button" className="btn sm ghost" aria-label="Dismiss" onClick={() => setErr(null)}>✕</button></div>}

      {k && lots.length > 0 && <div className="grid-auto">
        <StatTile label="Waiting for a check" value={plural(k.open_lots, "lot")} sub={`${qty(k.units_in_qa)} units, worth ${money(k.qa_value, cur)}`} />
        <StatTile label="Good the first time" value={k.first_pass_yield_pct === null ? "—" : `${k.first_pass_yield_pct.toFixed(1)}%`}
          sub={k.total_inspected_units ? `of ${qty(k.total_inspected_units)} units checked` : "nothing decided yet"} />
        <StatTile label="Scrapped" value={k.scrap_rate_pct === null ? "—" : `${k.scrap_rate_pct.toFixed(1)}%`} sub="of the units checked" />
        <StatTile label="Blocked" value={qty(k.blocked_rework_units)} sub="units, most often waiting for rework" />
      </div>}

      {adding && <NewCheck ds={ds} busy={busy} onClose={() => setAdding(false)}
        onAdd={async (x) => { const out = await act("create_lot", { ...x, origin: "stock_audit" }); if (out) { setAdding(false); setClosed(false); if (out.lot) setPicked(out.lot.id); } }} />}

      {!view ? !err && <p className="muted" role="status">Loading the checks…</p>
        : lots.length === 0 ? !adding && <Panel><Empty title="Nothing is waiting for a check">
          <p>Goods can be held for a check as they arrive: choose the products below. Or hold some of what is already in stock.</p>{add}</Empty></Panel>
        : <div className="qm-split">
          <Panel flush title={closed ? "Decided" : "Waiting for a check"} actions={<div className="seg" role="group" aria-label="Which checks">
            {[false, true].map((c) => <button key={String(c)} type="button" className={c === closed ? "on" : ""} aria-pressed={c === closed}
              onClick={() => { setClosed(c); setPicked(""); }}>{c ? `Decided (${k!.closed_lots})` : `Waiting (${k!.open_lots})`}</button>)}</div>}>
            {shown.length === 0 ? <Empty title={closed ? "Nothing decided yet" : "Nothing is waiting"} />
              : <div className="table-wrap"><CardTable label={closed ? "Decided checks" : "Checks waiting"}>
                <thead><tr><th>Product</th><th>Lot</th><th>Where from</th><th className="num">{closed ? "Checked" : "To decide"}</th></tr></thead>
                <tbody>{shown.map((l) => (
                  <PickRow key={l.id} selected={l.id === lot?.id} onPick={() => setPicked(l.id)}>
                    <td><b>{l.product_name}</b><div className="faint small">{l.location_name}</div></td>
                    <td>{l.id}<div className="faint small">{day(l.created_on)}</div></td>
                    <td>{FROM[l.origin]}{l.order_ref && <div className="faint small">{l.order_ref}</div>}</td>
                    <td className="num"><b>{qty(closed ? l.lot_qty : l.remaining_qty)}</b>{l.status === "partial" && <div className="faint small">of {qty(l.lot_qty)}</div>}</td>
                  </PickRow>))}</tbody></CardTable></div>}
          </Panel>
          {lot && <div data-detail><Decide key={`${lot.id} ${lot.remaining_qty}`} lot={lot} today={view!.as_of} cur={cur} busy={busy} onPost={(x) => act("decide", { lot_id: lot.id, ...x })} /></div>}
        </div>}

      <div className={view?.defect_pareto.length ? "qm-split" : ""}>
        <OnArrival ds={ds} busy={busy} onSet={(product, enabled) => void act("toggle_product", { product, enabled })} />
        {!!view?.defect_pareto.length && <Panel flush title="What goes wrong">
          <div className="table-wrap"><CardTable label="What goes wrong">
            <thead><tr><th>Fault</th><th className="num">Units</th><th className="num">Lots</th><th className="num">Share</th></tr></thead>
            <tbody>{view.defect_pareto.map((d) => <tr key={d.code}><td><b>{FAULT[d.code] ?? d.code}</b></td>
              <td className="num">{qty(d.qty)}</td><td className="num">{d.lots}</td><td className="num">{d.share_pct.toFixed(1)}%</td></tr>)}</tbody>
          </CardTable></div></Panel>}
      </div>
    </div>
  );
  if (embedded) return content;
  return <div>
    <StageHeader title="Quality" kicker="Hold goods until someone has checked them, then say what happens to them: into stock, reworked, scrapped or sent back."
      right={lots.length > 0 ? add : undefined} />
    <div className="content">{content}</div>
  </div>;
}

/** Holding goods that are already in stock. Goods that are arriving are received on their order, which keeps the books right. */
function NewCheck({ ds, busy, onAdd, onClose }: { ds: Dataset; busy: boolean; onAdd: (x: { location: string; product: string; qty: number; note: string }) => void; onClose: () => void }) {
  const nm = useNames();
  const held = useMemo(() => (ds.location_products ?? []).filter((x) => (x.on_hand ?? 0) > 0), [ds]);
  const places = [...new Set(held.map((x) => x.location))];
  const [place, setPlace] = useState(places[0] ?? ""), [product, setProduct] = useState(""), [n, setN] = useState(""), [note, setNote] = useState("");
  const here = held.filter((x) => x.location === place), stock = here.find((x) => x.product === product)?.on_hand ?? 0;
  if (!held.length) return <Panel title="Check goods in stock"><Empty title="Nothing is in stock"><button type="button" className="btn" onClick={onClose}>Close</button></Empty></Panel>;
  return <Panel title="Check goods in stock"><Edits>
    <div className="qm-form-grid">
      <label className="msme-field"><span>Place</span><select className="input" value={place} data-testid="qm-new-loc" onChange={(e) => { setPlace(e.target.value); setProduct(""); setN(""); }}>
        {places.map((p) => <option key={p} value={p}>{nm.loc(p)}</option>)}</select></label>
      <label className="msme-field"><span>Product</span><select className="input" value={product} data-testid="qm-new-prod"
        onChange={(e) => { setProduct(e.target.value); setN(String(here.find((x) => x.product === e.target.value)?.on_hand ?? "")); }}>
        <option value="">Choose…</option>{here.map((x) => <option key={x.product} value={x.product}>{nm.prod(x.product)}</option>)}</select></label>
      <label className="msme-field"><span>How many{product ? `, of ${qty(stock)} in stock` : ""}</span>
        <input type="number" min={0} className="input" value={n} data-testid="qm-new-qty" onChange={(e) => setN(e.target.value)} /></label>
    </div>
    <label className="msme-field" style={{ marginTop: 12 }}><span>Why (optional)</span><input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="A customer complained about the finish" /></label>
    <div className="row" style={{ marginTop: 12, gap: 8 }}>
      <button type="button" className="btn primary" disabled={busy || !product || !(Number(n) > 0)} data-testid="qm-create-submit"
        onClick={() => onAdd({ location: place, product, qty: Number(n), note: note.trim() })}>{busy ? "Holding…" : "Hold for a check"}</button>
      <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
    </div>
    <p className="faint small" style={{ marginBottom: 0 }}>Goods that are just arriving: receive them on their order under <a href={href("execution")}>Stock and actuals</a>.</p>
  </Edits></Panel>;
}

const PARTS = [
  { key: "pass_qty", label: "Good, into stock", test: "qm-pass-qty" }, { key: "rework_qty", label: "To rework", test: "qm-rework-qty" },
  { key: "scrap_qty", label: "Scrap", test: "qm-scrap-qty" }, { key: "return_qty", label: "Send back", test: "qm-return-qty" },
] as const;

/** One lot: what was checked, and what happens to the goods. */
function Decide({ lot, today, cur, busy, onPost }: { lot: QmLotClient; today: string; cur: string; busy: boolean; onPost: (x: Record<string, unknown>) => void }) {
  const over = lot.status === "closed";
  const [checks, setChecks] = useState<QmCharacteristicClient[]>(() => lot.characteristics.map((c) => ({ ...c })));
  const [n, setN] = useState<Record<string, string>>({ pass_qty: String(lot.remaining_qty) });
  const [fault, setFault] = useState(lot.defect_code ?? ""), [by, setBy] = useState(lot.inspector ?? ""), [note, setNote] = useState(""), [ready, setReady] = useState(() => addDays(today, 3));
  const from = lot.return_orders ?? [], [order, setOrder] = useState(from[0] ?? "");
  const val = (key: string) => Math.max(0, Number(n[key]) || 0), total = round(PARTS.reduce((a, p) => a + val(p.key), 0)), rest = round(lot.remaining_qty - total);
  const bad = total - val("pass_qty") > 0;
  // what isn't good comes off the good ones, so the parts keep adding up
  const change = (key: string, v: string) => setN((old) => {
    const next = { ...old, [key]: v };
    if (key !== "pass_qty") next.pass_qty = String(Math.max(0, round(lot.remaining_qty - PARTS.reduce((a, p) => a + (p.key === "pass_qty" ? 0 : Math.max(0, Number(next[p.key]) || 0)), 0))));
    return next;
  });
  return <Panel title={`${lot.product_name}, ${lot.id}`} actions={<Badge sev={over ? "ok" : "warning"}>{over ? "Decided" : `${qty(lot.remaining_qty)} to decide`}</Badge>}>
    <div className="stack" style={{ gap: 16 }}>
      <p className="muted" style={{ margin: 0 }}>{FROM[lot.origin]}{lot.order_ref && <> on {lot.order_ref}</>}{lot.counterparty && <>, {lot.counterparty}</>}. {lot.location_name}
        {lot.batch && <>, batch {lot.batch}</>}. {!over && <>Worth {money(lot.qa_value, cur)}. The goods are held: they can't be promised or shipped yet.</>}{lot.note && <> {lot.note}</>}</p>

      <Edits><div className="qm-char-list">{checks.map((c, i) => (
        <div key={c.code} className="qm-char-row">
          <div><b className="small">{c.name}</b><div className="faint small">{c.spec}</div></div>
          {over ? <span className={`small ${c.result === "fail" ? "neg-text" : c.result === "pending" ? "faint" : ""}`}>{ANSWER[c.result]}</span>
            : <div className="seg" role="group" aria-label={c.name}>{(["pass", "fail"] as const).map((r) => (
              <button key={r} type="button" className={c.result === r ? "on" : ""} aria-pressed={c.result === r}
                onClick={() => setChecks((all) => all.map((x, j) => (j === i ? { ...x, result: x.result === r ? "pending" : r } : x)))}>{ANSWER[r]}</button>))}</div>}
        </div>))}</div></Edits>

      {!over && <Edits>
        <div className="qm-decision-box">
          <div className="qm-split-inputs">{PARTS.map((p) => <label key={p.key} className="msme-field"><span>{p.label}</span>
            <input type="number" min={0} className="input" value={n[p.key] ?? ""} placeholder="0" data-testid={p.test} onChange={(e) => change(p.key, e.target.value)} /></label>)}</div>
          <div className="qm-who">
            {bad && <label className="msme-field"><span>What is wrong</span><select className="input" value={fault} data-testid="qm-defect-code" onChange={(e) => setFault(e.target.value)}>
              <option value="">Choose…</option>{Object.entries(FAULT).filter(([c]) => c !== "UNSPECIFIED").map(([c, t]) => <option key={c} value={c}>{t}</option>)}</select></label>}
            {val("return_qty") > 0 && from.length > 0 && <label className="msme-field"><span>Sent back on order</span><select className="input" value={order} data-testid="qm-return-order" onChange={(e) => setOrder(e.target.value)}>
              {from.map((o) => <option key={o} value={o}>{o}</option>)}<option value="">None of them: no credit</option></select></label>}
            <label className="msme-field"><span>Checked by</span><input className="input" value={by} onChange={(e) => setBy(e.target.value)} data-testid="qm-by" /></label>
            <label className="msme-field"><span>Note (optional)</span><input className="input" value={note} onChange={(e) => setNote(e.target.value)} /></label>
          </div>
          {val("rework_qty") > 0 && <div>
            <label className="msme-field"><span>Rework ready on</span><input type="date" className="input" value={ready} min={today} onChange={(e) => setReady(e.target.value)} data-testid="qm-rework-ready" /></label>
            <p className="faint small">{ready === addDays(today, 3) && "Three days is only a guess: enter the day you expect them back. "}Rework opens an order for {qty(val("rework_qty"))}, and the plan counts them from that day. They stay blocked until it is finished.</p>
          </div>}
          <div className="row wrap" style={{ marginTop: 12, gap: 12 }}>
            <button type="button" className="btn primary" disabled={busy || total <= 0 || rest < 0 || (bad && !fault) || (val("rework_qty") > 0 && !ready)} data-testid="qm-record-decision-btn"
              onClick={() => onPost({ ...Object.fromEntries(PARTS.map((p) => [p.key, val(p.key)])), return_order: val("return_qty") > 0 && from.length ? order : undefined, rework_ready: val("rework_qty") > 0 ? ready : undefined, defect_code: (bad && fault) || undefined, inspector: by.trim(), note: note.trim(), characteristics: checks })}>
              {busy ? "Saving…" : "Save the decision"}</button>
            <span className={`small ${rest < 0 ? "neg-text" : "muted"}`} role="status">{rest < 0 ? `${qty(-rest)} more than the ${qty(lot.remaining_qty)} held` : bad && !fault ? "Say what is wrong" : rest > 0 ? `${qty(rest)} stay held for later` : ""}</span>
          </div>
        </div>
      </Edits>}

      {lot.decisions.length > 0 && <div className="table-wrap"><CardTable label="Decisions so far">
        <thead><tr><th>Decided</th><th className="num">Good</th><th className="num">Rework</th><th className="num">Scrap</th><th className="num">Sent back</th><th>Why</th></tr></thead>
        <tbody>{lot.decisions.map((d, i) => <tr key={i}><td>{day(d.date)}<div className="faint small">{d.inspector || "no name given"}</div></td>
          {[d.pass_qty, d.rework_qty, d.scrap_qty, d.return_qty].map((v, j) => <td key={j} className="num">{qty(v)}</td>)}
          <td>{[d.defect_code && (FAULT[d.defect_code] ?? d.defect_code), d.rework_order_id && `rework order ${d.rework_order_id}`, d.note].filter(Boolean).join(", ")}</td></tr>)}</tbody>
      </CardTable></div>}
    </div>
  </Panel>;
}

/** Which products are held when they arrive. Those switched on come first; the rest are found by name. */
function OnArrival({ ds, busy, onSet }: { ds: Dataset; busy: boolean; onSet: (product: string, on: boolean) => void }) {
  const [find, setFind] = useState("");
  const all = ds.products ?? [], on = all.filter((p) => p.inspect_on_receipt).length, q = find.trim().toLowerCase();
  const hits = all.filter((p) => !q || p.id.toLowerCase().includes(q) || (p.name ?? "").toLowerCase().includes(q))
    .sort((a, b) => Number(!!b.inspect_on_receipt) - Number(!!a.inspect_on_receipt));
  return <Panel title="Check when they arrive" actions={<span className="faint small">{on ? `${plural(on, "product")} held on arrival` : "none held on arrival"}</span>}>
    <p className="muted small" style={{ marginTop: 0 }}>A tick means: whatever is received from a supplier or finished in the plant is held here first.</p>
    {all.length > SHOWN && <input className="input" type="search" aria-label="Find a product" placeholder={`Find one of ${all.length} products`} value={find} onChange={(e) => setFind(e.target.value)} style={{ marginBottom: 10, width: "100%", maxWidth: 360 }} />}
    <Edits><div className="qm-arrive">{hits.slice(0, SHOWN).map((p) => <label key={p.id} className="row small" title={p.id}>
      <input type="checkbox" checked={!!p.inspect_on_receipt} disabled={busy} onChange={(e) => onSet(p.id, e.target.checked)} />{p.name || p.id}</label>)}</div></Edits>
    {!hits.length ? <p className="muted small">No product is called that.</p>
      : hits.length > SHOWN && <p className="faint small" style={{ marginBottom: 0 }}>{plural(hits.length - SHOWN, "more product")}: type part of the name.</p>}
  </Panel>;
}
