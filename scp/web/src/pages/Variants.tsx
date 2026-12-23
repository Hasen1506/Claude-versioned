import { useEffect, useState } from "react";
import { api, type VariantPick } from "../api/client";
import type { components } from "../api/schema";
import type { Dataset } from "../api/types";
import { Badge, CardTable, Edits, Empty, Panel, StageHeader, StatTile } from "../components/ui";
import { day, exactMoney, money, pct, qty as q } from "../lib/format";
import { href } from "../lib/router";
import { store, useReadOnly } from "../state/store";

type S = components["schemas"];
const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Products made to order: what a customer can choose, what that costs, and when it can be there. */
export function Variants({ ds }: { ds: Dataset }) {
  const ro = useReadOnly();
  const [view, setView] = useState<S["VariantsView"] | null>(null);
  const [product, setProduct] = useState(""), [selections, setSelections] = useState<Record<string, string>>({});
  const [amount, setAmount] = useState("10"), [customer, setCustomer] = useState(""), [due, setDue] = useState(""), [note, setNote] = useState("");
  const [answer, setAnswer] = useState<{ ds: Dataset; to: string; cfg: S["VariantConfig"] | null } | null>(null);
  const [adding, setAdding] = useState(false), [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null), [msg, setMsg] = useState<string | null>(null);
  const cur = ds.settings.currency ?? "INR";

  useEffect(() => {
    let alive = true;
    api.variants(ds).then((v) => {
      if (!alive) return;
      setView(v);
      setProduct((p) => (v.products.some((x) => x.product === p) ? p : v.products[0]?.product ?? ""));
      setCustomer((c) => (v.customers.some((x) => x.id === c) ? c : v.customers[0]?.id ?? ""));
    }, (e) => alive && setErr(said(e)));
    return () => { alive = false; };
  }, [ds]);

  const model = view?.products.find((p) => p.product === product) ?? null;
  const pick: VariantPick = { product, selections, qty: Number(amount), customer, due_date: due || null, note };
  const picked = JSON.stringify({ ...pick, note: "" });
  // an answer counts only for the choice it was worked out for
  const asked = !!model && Number(amount) > 0, waiting = asked && !(answer?.to === picked && answer.ds === ds), cfg = asked && !waiting ? answer!.cfg : null;
  useEffect(() => {
    if (!asked) return;
    let alive = true;
    const wait = window.setTimeout(() => {
      api.configureVariant(ds, pick).then((r) => { if (alive) { setAnswer({ ds, to: picked, cfg: r }); setErr(null); } }, (e) => { if (alive) { setAnswer({ ds, to: picked, cfg: null }); setErr(said(e)); } });
    }, 200);
    return () => { alive = false; window.clearTimeout(wait); };
  }, [ds, model?.product, picked]);

  const order = async () => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const r = await api.orderVariant(ds, pick);
      store.replace(r.dataset, ds);
      setMsg(r.message); setNote("");
      void store.planAll();
    } catch (e) { setErr(said(e)); } finally { setBusy(false); }
  };

  const options = model?.groups.reduce((n, g) => n + g.options.length, 0) ?? 0;
  return <div data-testid="variants-studio">
    <StageHeader title="Product variants" kicker="Choose what a customer wants on a product you make to order. See its cost, its margin and the date, then take the order."
      right={<>{waiting && <span className="status running " role="status">Calculating…</span>}<a className="btn sm" href={href("data", "variant_options")}>All options</a></>} />
    <div className="content stack">
      {msg && <div className="banner ok" role="status" data-testid="variants-status"><span>{msg}</span></div>}
      {err && <div className="banner error" role="alert"><span>{err}</span></div>}
      {view && !model && <Panel><Empty title="Nothing here is made yet">
        <p>A variant is built from a product's recipe. Add the recipe first: its parts and the machine time.</p>
        <a className="btn primary" href={href("data", "production_sources")}>Add a recipe</a>
      </Empty></Panel>}
      {model && <>
        <div className="grid-auto" aria-busy={waiting}>
          <StatTile label="Unit price" value={waiting ? "…" : cfg?.unit_price != null ? exactMoney(cfg.unit_price, cur) : "Not entered"}
            delta={cfg?.unit_price != null ? `Order ${money(cfg.unit_price * cfg.qty, cur)}` : waiting ? "Calculating…" : asked && !err ? "The product has no selling price" : ""} />
          <StatTile label="Unit cost" value={waiting ? "…" : cfg?.unit_cost != null ? exactMoney(cfg.unit_cost, cur) : "Not known"}
            delta={cfg?.missing_costs.length ? `No cost for ${cfg.missing_costs.join(", ")}` : "Parts, machine time and other costs"} />
          <StatTile label="Margin" value={waiting ? "…" : cfg?.margin != null ? pct(cfg.margin) : "–"} delta={cfg?.margin != null && cfg.margin < 0 ? "Sells below its cost" : ""} deltaTone="bad" />
          <StatTile label={due ? "All delivered by" : "Earliest date"} value={waiting ? "…" : cfg?.date ? day(cfg.date) : "–"}
            delta={cfg?.date ? (due && cfg.date > due ? "Later than asked" : "From stock, parts and machine time") : cfg?.date_note} deltaTone={due && cfg?.date && cfg.date > due ? "warn" : "neutral"} />
        </div>
        <div className="var-split">
          <Panel title="Options">
            <div className="stack" style={{ gap: 16 }}>
              <label className="field"><span className="label">Product</span>
                <select className="input" value={product} data-testid="variants-model-select" onChange={(e) => { setProduct(e.target.value); setSelections({}); }}>
                  {view!.products.map((p) => <option key={p.product} value={p.product}>{p.name}, made at {p.plant_name}{p.groups.length ? "" : " (no options yet)"}</option>)}
                </select></label>
              {!options && <p className="muted">No options are entered for {model.name}. Add what customers can choose, for example a finish or a voltage. Until then an order here is for the standard product.</p>}
              {model.groups.map((g) => <fieldset key={g.group} className="var-group"><legend>{g.group}</legend>
                <div className="var-choice-grid">
                  {[null, ...g.options].map((o) => {
                    const code = o?.code ?? "", on = (selections[g.group] ?? "") === code;
                    const adds = !o ? "The normal parts list" : [o.add_product && o.add_qty ? `adds ${q(o.add_qty)} ${ds.products?.find((p) => p.id === o.add_product)?.name || o.add_product}` : "",
                      (o.material_factor ?? 1) !== 1 ? `${q((o.material_factor ?? 1) * 100)}% of the normal parts` : "", o.cost_delta ? `${exactMoney(o.cost_delta, cur)} other cost` : ""].filter(Boolean).join(", ");
                    return <button key={code} type="button" aria-pressed={on} className={`var-choice ${on ? "selected" : ""}`} data-testid={`var-opt-${g.group}-${code || "standard"}`}
                      onClick={() => setSelections((s) => ({ ...s, [g.group]: code }))}>
                      <span className="var-choice-top"><strong>{o?.name ?? "Standard"}</strong>{o && <span>{o.price_delta ? `${o.price_delta > 0 ? "+" : "−"}${exactMoney(Math.abs(o.price_delta), cur)}` : "Same price"}</span>}</span>
                      {adds && <span className="faint small">{adds}</span>}
                    </button>;
                  })}
                </div></fieldset>)}
              <Edits>{adding ? <OptionForm key={product} ds={ds} product={product} onDone={(o) => { setAdding(false); if (o) setSelections((s) => ({ ...s, [o.group]: o.code })); }} />
                : <button type="button" className="btn sm" style={{ alignSelf: "flex-start" }} onClick={() => setAdding(true)} data-testid="variants-add-option">Add an option</button>}</Edits>
            </div>
          </Panel>
          <div className="stack">
            <Panel title="Order">
              <div className="stack" style={{ gap: 12 }}>
                <div className="var-order">
                  <label className="field"><span className="label">Customer</span>
                    <select className="input" value={customer} onChange={(e) => setCustomer(e.target.value)}>{view!.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
                  <label className="field"><span className="label">Quantity</span>
                    <input className="input num" type="number" min={0} step="any" value={amount} onChange={(e) => setAmount(e.target.value)} data-testid="variants-qty-input" /></label>
                  <label className="field"><span className="label">Wanted on</span>
                    <input className="input" type="date" value={due} onChange={(e) => setDue(e.target.value)} /></label>
                </div>
                <label className="field"><span className="label">Note</span><input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Customer's order number" /></label>
                <div className="row wrap" style={{ gap: 10 }}>
                  <button type="button" className="btn primary" disabled={busy || ro || !cfg || !customer || (!cfg.date && !due)} onClick={() => void order()} data-testid="variants-book-btn">{busy ? "Taking the order…" : "Take this order"}</button>
                  {cfg && <span className="faint small">{cfg.product}{due ? "" : cfg.date ? `, for ${day(cfg.date)}` : ""}</span>}
                </div>
              </div>
            </Panel>
            <Panel title="Parts it needs" flush>
              {!cfg ? <p className="muted" style={{ padding: 16 }}>{waiting ? "Working out the parts…" : "Enter a quantity to see the parts."}</p> : <div className="table-wrap"><CardTable label="Parts it needs">
                <thead><tr><th>Part</th><th className="num">Per unit</th><th className="num">Needed</th><th className="num">In stock</th><th>Stock covers it</th></tr></thead>
                <tbody>{cfg.parts.map((p) => <tr key={p.product}><td>{p.name}{p.added && <Badge sev="info">option</Badge>}</td>
                  <td className="num">{q(p.per_unit)}</td><td className="num">{q(p.required)}</td><td className="num">{q(p.on_hand)}</td>
                  <td>{p.on_hand >= p.required ? "Yes, before other orders" : `${q(p.required - p.on_hand)} short`}</td></tr>)}</tbody>
              </CardTable></div>}
            </Panel>
            {view!.orders.length > 0 && <Panel title="Variants on order" flush><div className="table-wrap"><CardTable label="Variants on order">
              <thead><tr><th>Order</th><th>Variant</th><th>Customer</th><th className="num">Quantity</th><th className="num">Unit price</th><th>Wanted on</th></tr></thead>
              <tbody>{view!.orders.map((o) => <tr key={o.order}><td>{o.order}</td><td>{o.name}</td><td>{o.customer}</td><td className="num">{q(o.qty)}</td>
                <td className="num">{o.price == null ? "Not entered" : exactMoney(o.price, cur)}</td><td>{day(o.due_date)}</td></tr>)}</tbody>
            </CardTable></div></Panel>}
          </div>
        </div>
      </>}
    </div>
  </div>;
}

function OptionForm({ ds, product, onDone }: { ds: Dataset; product: string; onDone: (o: S["VariantOption"] | null) => void }) {
  const [group, setGroup] = useState(""), [name, setName] = useState(""), [code, setCode] = useState("");
  const [price, setPrice] = useState(""), [part, setPart] = useState(""), [per, setPer] = useState("1"), [cost, setCost] = useState("");
  const [err, setErr] = useState("");
  const mine = (ds.variant_options ?? []).filter((o) => o.product === product), groups = [...new Set(mine.map((o) => o.group))];
  const save = () => {
    const short = (code || name.split(/\s+/).map((w) => w[0] ?? "").join("")).toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!group.trim() || !name.trim() || !short) return setErr("Enter what the customer chooses, and the option's name.");
    if (mine.some((o) => o.code === short)) return setErr(`${short} is used by another option of this product. Give this one another code.`);
    if (part && !(Number(per) > 0)) return setErr("Enter how much of the extra part goes into one unit.");
    const o: S["VariantOption"] = { product, group: group.trim(), code: short, name: name.trim(), price_delta: Number(price) || 0, add_product: part || null, add_qty: part ? Number(per) : 0, material_factor: 1, cost_delta: Number(cost) || 0 };
    store.update((d) => { d.variant_options = [...(d.variant_options ?? []), o]; });
    onDone(o);
  };
  return <div className="panel-inset stack" style={{ gap: 12 }}>
    <div className="var-order">
      <label className="field"><span className="label">What is chosen</span><input className="input" list="variant-groups" value={group} onChange={(e) => setGroup(e.target.value)} placeholder="Finish" /></label>
      <label className="field"><span className="label">Option</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Stainless steel" /></label>
      <label className="field"><span className="label">Code</span><input className="input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="SS" /></label>
      <label className="field"><span className="label">Price change per unit</span><input className="input num" type="number" step="any" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0" /></label>
      <label className="field"><span className="label">Extra part</span><select className="input" value={part} onChange={(e) => setPart(e.target.value)}><option value="">None</option>
        {(ds.products ?? []).filter((p) => p.id !== product && p.type !== "FG").map((p) => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}</select></label>
      {part && <label className="field"><span className="label">Of it per unit</span><input className="input num" type="number" min={0} step="any" value={per} onChange={(e) => setPer(e.target.value)} /></label>}
      <label className="field"><span className="label">Other cost per unit</span><input className="input num" type="number" step="any" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="0" /></label>
    </div>
    <datalist id="variant-groups">{groups.map((g) => <option key={g} value={g} />)}</datalist>
    {err && <p className="small" role="alert" style={{ color: "var(--critical-text)" }}>{err}</p>}
    <div className="row" style={{ gap: 8 }}><button type="button" className="btn primary sm" onClick={save} data-testid="variants-save-option">Save option</button>
      <button type="button" className="btn sm ghost" onClick={() => onDone(null)}>Cancel</button></div>
  </div>;
}
