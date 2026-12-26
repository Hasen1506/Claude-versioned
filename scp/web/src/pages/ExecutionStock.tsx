// Stock you can trace (Phase O): lots by batch and stock type with what can be done to them, the fields a receipt
// takes for batches and serial numbers, the firm orders a short receipt leaves short, physical inventory documents,
// and the company's stock rules.
import { useMemo, useState } from "react";
import { api, ApiError, type PostExtra } from "../api/client";
import type { ActionReport, CountItem, Dataset, InventoryDoc, LotRow, PostAction, ShortOrder, StockRow, StockType } from "../api/types";
import { Kept } from "../components/SaveStatus";
import { Badge, Edits, Panel, Reading } from "../components/ui";
import { day, plural, qty } from "../lib/format";
import { Loc, namesOf, Prod, useNames } from "../lib/names";
import { SchemaForm, type Obj } from "../schema/SchemaForm";
import { store, useStore } from "../state/store";

/** Post through the engine, keep the new dataset, re-read the journal; the message in names and the whole report. */
export async function postAct(ds: Dataset, action: PostAction, extra: PostExtra = {}): Promise<{ text: string; report: ActionReport }> {
  const company = store.get().company;
  if (company?.live && ds.finance?.inventory_count_limits && (action === "count" || action === "reverse")) {
    const start = ds.settings.planning_start;
    const movement = ds.movements?.find((m) => m.id === extra.movement);
    const date = extra.date ?? (movement && movement.date > start ? movement.date : start);
    const { date: _date, ...parameters } = extra;
    const reply = await store.postCompanyCommand(company.id, { id: crypto.randomUUID(), kind: "stock", action,
      posting_date: date, parameters });
    const { report } = reply.result as { report: ActionReport };
    await store.run("actuals");
    return { text: namesOf(store.get().dataset ?? ds).text(report.message), report };
  }
  const out = await api.postActual(ds, action, extra);
  store.replace(out.dataset, ds);
  await store.run("actuals");
  return { text: namesOf(out.dataset).text(out.report.message), report: out.report };
}

export const TYPE_WORD: Record<string, string> = { unrestricted: "free to use", quality: "in inspection", blocked: "blocked" };

export const daysBetween = (a: string, b: string) =>
  Math.round((new Date(b + "T00:00:00Z").getTime() - new Date(a + "T00:00:00Z").getTime()) / 86_400_000);

/** A row has something more to show than one plain figure: batches, stock types, expiry, serials or a count running. */
export const hasDetail = (r: StockRow) =>
  r.lots.length > 0 || r.serials.length > 0 || !!r.counting || r.quality > 1e-6 || r.blocked > 1e-6;

/** The stock cells Phase O adds to the reconciliation table. */
export function StockTypeCells({ r }: { r: StockRow }) {
  const cell = (v: number, sev?: "warning" | "error") => Math.abs(v) > 1e-6
    ? <td className="num">{sev ? <Badge sev={sev}>{qty(v)}</Badge> : qty(v)}</td> : <td className="num none"><span className="faint">—</span></td>;
  return <>
    <td className="num">{qty(r.unrestricted)}</td>
    {cell(r.quality)}
    {cell(r.blocked)}
    {cell(r.expired, "warning")}
    {cell(r.in_transit)}
  </>;
}

/** The lots at one place, and what can be done with them: release from inspection, block, unblock, scrap. */
export function LotsDetail({ r, ds, asOf, onDone }: { r: StockRow; ds: Dataset; asOf: string; onDone: (msg: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const lots: LotRow[] = r.lots.length ? r.lots
    : [{ batch: null, stock_type: "unrestricted", qty: r.unrestricted, made_on: null, expires_on: null, expired: false }];
  const act = async (key: string, action: PostAction, extra: PostExtra) => {
    setBusy(key);
    setErr(null);
    try { onDone((await postAct(ds, action, { location: r.location, product: r.product, ...extra })).text); }
    catch (e) { setErr(String(e)); }
    finally { setBusy(null); }
  };
  const move = (l: LotRow, to: StockType) => act(`${l.batch}|${l.stock_type}|${to}`, "move",
    { qty: l.qty, batch: l.batch, stock_type: l.stock_type as StockType, to_type: to });
  return (
    <div className="stack" style={{ gap: 8, padding: "6px 4px" }}>
      {r.counting && <div className="small"><Badge sev="info">counting</Badge> {r.counting} counts this: postings for it wait until the count is posted
        (<a href="#/execution/count">Count stock</a>).</div>}
      <Edits>
        <table className="t" style={{ width: "auto" }}>
          <thead><tr><th>Batch</th><th>Stock</th><th className="num">Quantity</th><th>Made</th><th>Expires</th><th /></tr></thead>
          <tbody>
            {lots.filter((l) => Math.abs(l.qty) > 1e-6).map((l) => {
              const key = `${l.batch}|${l.stock_type}`;
              const left = l.expires_on ? daysBetween(asOf, l.expires_on) : null;
              return (
                <tr key={key}>
                  <td>{l.batch ?? <span className="faint" title="Stock recorded without a batch, such as an opening balance">no batch</span>}</td>
                  <td>{TYPE_WORD[l.stock_type] ?? l.stock_type}</td>
                  <td className="num">{qty(l.qty)}</td>
                  <td>{l.made_on ? day(l.made_on) : ""}</td>
                  <td>{l.expires_on ? <>{day(l.expires_on)}{" "}
                    {l.expired ? <Badge sev="warning">expired</Badge> : left !== null && left <= 7 ? <Badge sev="info">{plural(left, "day")} left</Badge> : null}</> : ""}</td>
                  <td className="nowrap">
                    {l.qty > 0 && l.stock_type === "quality" && <button className="btn sm" disabled={!!busy} onClick={() => move(l, "unrestricted")}
                      title="It passed inspection: free to use">Release</button>}{" "}
                    {l.qty > 0 && l.stock_type !== "blocked" && <button className="btn sm ghost" disabled={!!busy} onClick={() => move(l, "blocked")}
                      title="Hold it back: damaged, recalled or waiting for a decision. Planning does not count it">Block</button>}{" "}
                    {l.qty > 0 && l.stock_type === "blocked" && <button className="btn sm" disabled={!!busy} onClick={() => move(l, "unrestricted")}
                      title="Free to use again">Unblock</button>}{" "}
                    {l.qty > 0 && <button className="btn sm ghost" disabled={!!busy}
                      onClick={() => act(`${key}|scrap`, "scrap", { qty: l.qty, batch: l.batch, stock_type: l.stock_type as StockType })}
                      title="Post it as scrapped: it leaves stock">Scrap</button>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Edits>
      {r.expired > 1e-6 && <div className="row" style={{ gap: 8 }}><span className="small">{qty(r.expired)} {r.expired === 1 ? "is" : "are"} past the expiry date:
        planning no longer counts {r.expired === 1 ? "it" : "them"}.</span>
        <Edits><button className="btn sm accent" disabled={!!busy} onClick={() => act("expired", "scrap_expired", {})}>Scrap what has expired</button></Edits></div>}
      {r.serials.length > 0 && <div className="small"><span className="muted">Serial numbers here ({r.serials.length}):</span>{" "}
        <span className="mono">{r.serials.slice(0, 40).join(", ")}{r.serials.length > 40 ? " …" : ""}</span></div>}
      {err && <div className="banner error" role="alert"><Badge sev="error">Not posted</Badge>{err}</div>}
    </div>
  );
}

/** What a receipt says about the goods: batch, expiry and the supplier's batch for a product kept by batch, and one
 *  serial number per unit for a serialised one (left empty: numbered by the system). */
export interface LotInput { batch: string; expires_on: string; supplier_batch: string; serials: string }
export const NO_LOT: LotInput = { batch: "", expires_on: "", supplier_batch: "", serials: "" };

export function lotExtra(v: LotInput): PostExtra {
  const serials = v.serials.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  return { batch: v.batch.trim() || null, expires_on: v.expires_on || null, supplier_batch: v.supplier_batch.trim() || null,
    serials: serials.length ? serials : null };
}

export function LotFields({ ds, product, value, onChange, receiving }: { ds: Dataset; product: string; value: LotInput;
  onChange: (v: LotInput) => void; receiving: boolean }) {
  const p = (ds.products ?? []).find((x) => x.id === product);
  if (!p) return null;
  const batches = p.batches ?? !!p.shelf_life_days;
  if (!batches && !p.serial_numbers) return null;
  const set = (k: keyof LotInput) => (e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...value, [k]: e.target.value });
  return (
    <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
      {batches && <>
        <label className="small muted">Batch <input className="input" style={{ width: 130 }} value={value.batch} onChange={set("batch")}
          placeholder={receiving ? "new, numbered" : "first expiring"} aria-label={`Batch of ${p.name || p.id}`} /></label>
        {receiving && <label className="small muted">Expires <input className="input" type="date" style={{ width: 160 }} value={value.expires_on} onChange={set("expires_on")}
          aria-label="Expires on" title={p.shelf_life_days ? `Empty: the day it is received plus ${p.shelf_life_days} days` : undefined} /></label>}
        {receiving && <label className="small muted">Supplier's batch <input className="input" style={{ width: 120 }} value={value.supplier_batch} onChange={set("supplier_batch")} /></label>}
      </>}
      {p.serial_numbers && <label className="small muted" style={{ flex: "1 1 260px" }}>Serial numbers <input className="input" style={{ width: "100%" }}
        value={value.serials} onChange={set("serials")} placeholder={receiving ? "empty: numbered for you" : "empty: the first ones in"}
        aria-label="Serial numbers" /></label>}
    </div>
  );
}

/** The firm orders a short receipt leaves without enough parts (R16), each with the offer to shorten it. */
export function ShortOrders({ list, ds, onDone }: { list: ShortOrder[]; ds: Dataset; onDone: (msg: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<Set<string>>(new Set());
  const nm = useNames();
  if (!list.length) return null;
  const shorten = async (s: ShortOrder) => {
    setBusy(s.order);
    setErr(null);
    try {
      onDone((await postAct(ds, "shorten", { order: s.order, qty: s.can_make })).text);
      setDone(new Set([...done, s.order]));
    } catch (e) { setErr(String(e)); } finally { setBusy(null); }
  };
  return (
    <div className="banner warning" role="status" style={{ display: "block" }}>
      <div className="row" style={{ gap: 8 }}><Badge sev="warning">Can no longer run in full</Badge>
        <span>{plural(list.length, "firm order")} {list.length === 1 ? "needs" : "need"} more than there is and is coming.</span></div>
      <table className="t" style={{ marginTop: 8, width: "auto" }}>
        <thead><tr><th>Order</th><th>Makes</th><th>Short of</th><th className="num">Needs</th><th className="num">Has</th><th className="num">Can make</th><th>The rest</th><th /></tr></thead>
        <tbody>
          {list.map((s) => (
            <tr key={`${s.order}|${s.part}`}>
              <td><b>{s.order}</b></td><td><Prod id={s.product} /> {qty(s.qty)}</td><td><Prod id={s.part} /> at <Loc id={s.location} /></td>
              <td className="num">{qty(s.needs)}</td><td className="num">{qty(s.available)}</td><td className="num"><b>{qty(s.can_make)}</b></td>
              <td>{s.complete_on ? <span title={`The order takes the part from ${day(s.starts ?? "")}; open receipts bring the rest by ${day(s.complete_on)}`}>
                late: there {day(s.complete_on)}</span> : <span className="faint">nothing coming</span>}</td>
              <td>{done.has(s.order) ? <Badge sev="ok">shortened</Badge>
                : <Edits><button className="btn sm" disabled={!!busy || s.can_make <= 0} onClick={() => shorten(s)}
                  title={s.can_make <= 0 ? "Nothing of it can be made: cancel it or find the parts" : `Make ${nm.prod(s.product)} ${qty(s.can_make)} instead of ${qty(s.qty)}; its parts in proportion`}>
                  Shorten to {qty(s.can_make)}</button></Edits>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {err && <div className="small" style={{ color: "var(--critical-text)" }}>{err}</div>}
      <div className="small muted" style={{ marginTop: 6 }}>Or leave them and find the rest: plan again, and the plan buys what is missing.</div>
    </div>
  );
}

// ---- physical inventory ---------------------------------------------------------------------------------
const countPostingId = (doc: string) => `inventory-count:post:${doc}`;

/** Physical inventory with independent book baseline and movement-block settings. */
export function PhysicalInventory({ ds, nodes }: { ds: Dataset; nodes: [string, string][] }) {
  const nm = useNames();
  const start = ds.settings.planning_start;
  const places = useMemo(() => [...new Set(nodes.map((n) => n[0]))].sort((a, b) => nm.loc(a).localeCompare(nm.loc(b))), [nodes, nm]);
  const [place, setPlace] = useState("");
  const [group, setGroup] = useState("");
  const [on, setOn] = useState(start);
  const [block, setBlock] = useState(true);
  const [bookBasis, setBookBasis] = useState<"frozen" | "at_count">("frozen");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const companyId = useStore((s) => s.company?.live ? s.company.id : null);
  const owner = useStore((s) => s.company?.role === "owner");
  const actor = useStore((s) => s.session?.user);
  const limits = ds.finance?.inventory_count_limits;
  const canReview = !!companyId && !!actor
    && (limits?.reviewers ?? []).some((email) => email.toLowerCase() === actor.email.trim().toLowerCase());
  const docs = (ds.inventory_docs ?? []);
  const open = docs.filter((d) => (d.status ?? "open") === "open");
  const latestPosting = docs.slice(-3).reverse().find((d) => d.status === "posted");
  const groups = [...new Set((ds.products ?? []).map((p) => p.family).filter(Boolean))] as string[];
  const fam = new Map((ds.products ?? []).map((p) => [p.id, p.family ?? ""]));
  const chosen = nodes.filter(([l, p]) => l === place && (!group || fam.get(p) === group));
  const run = async (action: PostAction, extra: PostExtra) => {
    setBusy(true);
    setErr(null); setMsg(null);
    try {
      if (companyId && (action === "count_book" || action === "count_enter" || action === "count_post")) {
        const target = docs.find((d) => d.id === extra.doc);
        if (!target || store.get().dataset !== ds) throw new Error("Review the current count before posting.");
        const counts = action === "count_post" ? (target.items ?? []).map((i) => ({ location: i.location, product: i.product,
          batch: i.batch ?? null, stock_type: i.stock_type ?? "unrestricted", qty: i.counted ?? null })) : extra.counts;
        const id = action === "count_post" ? countPostingId(target.id) : action === "count_book"
          ? `inventory-count:book:${target.id}` : crypto.randomUUID();
        const reply = await store.postCompanyCommand(companyId, { id, kind: "stock", action,
          posting_date: extra.date ?? target.counted_on ?? target.date,
          parameters: { doc: target.id, counts, ...(extra.review_reason ? { review_reason: extra.review_reason } : {}) } });
        await Promise.allSettled([store.run("actuals")]);
        setMsg(nm.text((reply.result as { report: ActionReport }).report.message));
      } else {
        setMsg((await postAct(ds, action, extra)).text);
      }
      return true;
    } catch (e) {
      setErr(String(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const checkPosting = async (company: string, doc: string) => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const receipt = await api.companyCommandRecord(company, countPostingId(doc));
      setMsg(nm.text((receipt.result as { report: ActionReport }).report.message));
    } catch (e) {
      setErr(e instanceof ApiError && e.status === 404 ? `${doc} is posted in the company history. No command receipt is available.` : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title="Physical inventory">
      {companyId && owner && <InventoryPostingPolicy key={JSON.stringify([companyId, limits])} ds={ds} />}
      <Edits><div className="row wrap" style={{ gap: 10, alignItems: "end" }}>
        <label className="field"><span className="label">Place</span><select className="input" style={{ width: 220 }} value={place} onChange={(e) => setPlace(e.target.value)} aria-label="Place to count">
          <option value="">Choose a place…</option>
          {places.map((l) => <option key={l} value={l}>{nm.loc(l)}</option>)}
        </select></label>
        {groups.length > 0 && <label className="field"><span className="label">Products</span><select className="input" style={{ width: 180 }} value={group} onChange={(e) => setGroup(e.target.value)} aria-label="Product group">
          <option value="">Every product</option>
          {groups.map((g) => <option key={g} value={g}>{g}</option>)}
        </select></label>}
        <label className="field"><span className="label">Count date</span><input type="date" className="input" style={{ width: 160 }} value={on} onChange={(e) => setOn(e.target.value)} /></label>
        <label className="field"><span className="label">Book quantity</span><select className="input" aria-label="Book quantity" value={bookBasis}
          onChange={(e) => setBookBasis(e.target.value === "at_count" ? "at_count" : "frozen")}>
          <option value="frozen">Freeze when opened</option><option value="at_count">Record at count entry</option>
        </select></label>
        <label className="small" style={{ alignSelf: "center" }}><input type="checkbox" checked={block} onChange={(e) => setBlock(e.target.checked)} /> Hold postings for these until the count is posted</label>
        <span className="spacer" />
        <button className="btn sm accent" disabled={busy || !chosen.length} onClick={() => run("count_doc",
          { nodes: chosen.map(([location, product]) => ({ location, product })), date: on, block, book_basis: bookBasis })}>
          {chosen.length ? `Start counting ${plural(chosen.length, "product")}` : "Start counting"}</button>
      </div></Edits>
      {msg && <div className="banner info" role="status" style={{ marginTop: 10 }}><Kept>Done</Kept><span>{msg}</span><span className="spacer" />
        <button className="btn sm ghost" aria-label="Dismiss" onClick={() => setMsg(null)}>✕</button></div>}
      {err && <div className="banner error" role="alert" style={{ marginTop: 10 }}><span>{err}</span></div>}
      {open.map((d) => <CountSheet key={d.id} d={d} busy={busy} run={run}
        controlled={!!companyId && !!limits} reviewer={canReview ? actor?.id : undefined} />)}
      {!open.length && <p className="small muted" style={{ marginTop: 10 }}>No count is under way.
        {docs.length > 0 && <> Last: {docs.slice(-3).reverse().map((d) => `${d.id} (${d.status}, ${day(d.counted_on ?? d.date)})`).join(", ")}.</>}</p>}
      {companyId && latestPosting && <button className="btn sm" disabled={busy}
        onClick={() => checkPosting(companyId, latestPosting.id)}>Check posting {latestPosting.id}</button>}
    </Panel>
  );
}

function InventoryPostingPolicy({ ds }: { ds: Dataset }) {
  const limits = ds.finance?.inventory_count_limits;
  const [item, setItem] = useState(limits?.item_minor?.toString() ?? "");
  const [document, setDocument] = useState(limits?.document_minor?.toString() ?? "");
  const [reviewers, setReviewers] = useState((limits?.reviewers ?? []).join(", "));
  const valid = (x: string) => /^\d+$/.test(x.trim()) && Number.isSafeInteger(Number(x));
  const write = (next: NonNullable<Dataset["finance"]>["inventory_count_limits"]) => store.update((d) => {
    d.finance = { ...d.finance, inventory_count_limits: next } as Dataset["finance"];
  });
  return <details style={{ marginBottom: 10 }}>
    <summary>Inventory posting limits {limits ? "· active" : ""}</summary>
    <Edits><div className="row wrap" style={{ marginTop: 8 }}>
      <label className="field-inline">Per line ({ds.settings.currency} minor units)
        <input className="input sm" inputMode="numeric" value={item} onChange={(e) => setItem(e.target.value)} /></label>
      <label className="field-inline">Per document ({ds.settings.currency} minor units)
        <input className="input sm" inputMode="numeric" value={document} onChange={(e) => setDocument(e.target.value)} /></label>
      <label className="field-inline">Reviewer emails
        <input className="input sm" value={reviewers} onChange={(e) => setReviewers(e.target.value)} placeholder="Comma separated" /></label>
      <button className="btn sm" disabled={!valid(item) || !valid(document)}
        onClick={() => write({ item_minor: Number(item), document_minor: Number(document),
          reviewers: reviewers.split(",").map((email) => email.trim()).filter(Boolean) })}>Save posting limits</button>
      {limits && <button className="btn sm ghost" onClick={() => write(null)}>Remove posting limits</button>}
    </div></Edits>
  </details>;
}

function CountSheet({ d, busy, run, controlled, reviewer }: {
  d: InventoryDoc; busy: boolean; run: (a: PostAction, e: PostExtra) => Promise<boolean>;
  controlled: boolean; reviewer?: string;
}) {
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [book, setBook] = useState(false);
  const [countDate, setCountDate] = useState(d.date);
  const [reason, setReason] = useState("");
  const needsBook = d.book_basis === "at_count" && !d.counted_on;
  const key = (i: CountItem) => `${i.location}|${i.product}|${i.batch ?? ""}|${i.stock_type ?? "unrestricted"}`;
  const items = d.items ?? [];
  const counted = items.filter((i) => i.counted !== null && i.counted !== undefined).length;
  const unattributed = items.filter((i) => i.counted != null && !i.counted_by);
  const independentReviewer = !!reviewer && items.length > 0
    && items.every((i) => i.counted_by && i.counted_by !== reviewer);
  const changed = Object.entries(edits).filter(([, v]) => v.trim() !== "" && Number.isFinite(Number(v)) && Number(v) >= 0);
  const dirty = Object.keys(edits).length;
  const save = () => run("count_enter", { doc: d.id, counts: changed.map(([k, v]) => {
    const [location, product, batch, stock_type] = k.split("|");
    return { location, product, batch: batch || null, stock_type: stock_type as StockType, qty: Number(v) };
  }) }).then((saved) => { if (saved) setEdits({}); });
  return (
    <div className="stack" style={{ marginTop: 12, gap: 8 }}>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <b>{d.id}</b><span className="muted small">count on {day(d.counted_on ?? d.date)} · {counted} of {plural(items.length, "line")} counted
          {d.block && " · postings held"}</span>
        <span className="spacer" />
        {!needsBook && <label className="small"><input type="checkbox" checked={book} onChange={(e) => setBook(e.target.checked)} /> Show the book stock</label>}
        <Edits><>
          {needsBook ? <><label className="small muted">Actual count date <input className="input" type="date" value={countDate}
            onChange={(e) => setCountDate(e.target.value)} /></label>
            <button className="btn sm" disabled={busy || !countDate} onClick={() => run("count_book", { doc: d.id, date: countDate })}>Record book stock</button></>
            : <><button className="btn sm" disabled={busy || !changed.length || changed.length !== dirty} onClick={save}>Save {changed.length ? plural(changed.length, "count") : "counts"}</button>{" "}
          <button className="btn sm accent" disabled={busy || counted < items.length || dirty > 0} onClick={() => run("count_post", { doc: d.id })}
            title={dirty ? "Save count edits first" : counted < items.length ? "Count every line first" : "Post the differences against the recorded book stock"}>Post differences</button></>}{" "}
          <button className="btn sm ghost" disabled={busy} onClick={() => run("count_cancel", { doc: d.id })}>Cancel the count</button>
        </></Edits>
      </div>
      {!needsBook && controlled && !dirty && unattributed.length > 0 && <Edits>
        <button className="btn sm" disabled={busy} onClick={() => run("count_enter", { doc: d.id,
          counts: unattributed.map((i) => ({ location: i.location, product: i.product, batch: i.batch ?? null,
            stock_type: i.stock_type, qty: i.counted ?? null })) })}>Confirm unattributed quantities as my count</button>
      </Edits>}
      {!needsBook && independentReviewer && <Edits><div className="row wrap">
        <label className="field-inline">Reason for above-limit posting
          <input className="input sm" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} /></label>
        <button className="btn sm" disabled={busy || dirty > 0 || counted !== items.length || !reason.trim()}
          onClick={() => run("count_post", { doc: d.id, review_reason: reason.trim() })}>Review and post above limit</button>
      </div></Edits>}
      {!needsBook && <Edits><div className="table-wrap" style={{ maxHeight: 420 }}>
        <table className="t">
          <thead><tr><th>Product</th><th>Batch</th><th>Stock</th>{book && <th className="num">Book quantity</th>}<th className="num">Counted</th>
            {book && <th className="num">Difference</th>}</tr></thead>
          <tbody>
            {items.map((i) => {
              const k = key(i);
              const v = edits[k] ?? (i.counted ?? "").toString();
              const n = v === "" ? null : Number(v);
              return (
                <tr key={k}>
                  <td><Prod id={i.product} /></td><td>{i.batch ?? <span className="faint">no batch</span>}</td><td>{TYPE_WORD[i.stock_type ?? "unrestricted"]}</td>
                  {book && <td className="num">{qty(i.book_qty)}</td>}
                  <td className="num"><input className="input" type="number" min={0} step="any" style={{ width: 110, textAlign: "right" }} value={v} disabled={busy}
                    onChange={(e) => setEdits({ ...edits, [k]: e.target.value })} aria-label={`Counted ${i.product} ${i.batch ?? ""}`} /></td>
                  {book && <td className="num">{n === null ? "" : n - i.book_qty === 0 ? <span className="faint">0</span> : <Badge sev="warning">{n > i.book_qty ? "+" : ""}{qty(n - i.book_qty)}</Badge>}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div></Edits>}
    </div>
  );
}

// ---- the company's stock rules ------------------------------------------------------------------------------
export function StockRules({ ds }: { ds: Dataset }) {
  return (
    <details className="panel" style={{ padding: "10px 14px" }}>
      <summary><b>Stock rules</b> <span className="muted small">stock in inspection, cycle counts, the firm zone, short deliveries</span></summary>
      <div style={{ marginTop: 10 }}>
        <SchemaForm defName="ExecutionSettings" value={(ds.execution ?? {}) as unknown as Obj}
          onChange={(next) => store.update((d) => { d.execution = next as unknown as Dataset["execution"]; })} />
      </div>
      <Reading soWhat="A posting that takes more than there is gets refused: a receipt is missing, or the count is wrong. Stock in inspection is planned with, but never promised or shipped before it is released." />
    </details>
  );
}

/** Units received above what is open on a purchase line, where the supplier has no agreed tolerance for them. */
export const overBy = (ds: Dataset, supplier: string | null | undefined, open: number, got: number | string) =>
  ds.vendors?.find((v) => v.supplier === supplier)?.over_delivery_tolerance != null ? 0 : Math.max(0, Math.round((Number(got) - open) * 1000) / 1000) || 0;

/** More came than was ordered: send the extra back, or say why it is kept. */
export function OverReason({ id, over, open, value, onChange }: { id: string; over: number; open: number; value: string; onChange: (v: string) => void }) {
  return <label className="small">{qty(over)} more than ordered. To send them back with the driver, receive {qty(open)}. To keep them, say why:{" "}
    <input className="input" style={{ width: 260, maxWidth: "100%" }} value={value} onChange={(e) => onChange(e.target.value)} aria-label={`Why keep the extra ${id}`} /></label>;
}
