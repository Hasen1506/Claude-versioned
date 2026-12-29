/**
 * Operational Execution Engines (100% aligned to OpenAPI Dataset schema):
 *  - Inventory Valuation Ledger (Moving Average & Standard Cost, PPV, Group Elimination)
 *  - Warehouse Management (Bin Stock, Put-Away Rules, Min-Max Refill, FEFO/FIFO Waves & Picking)
 *  - Outside Work (GST Section 143 Job-Work Challans, ITC-04, Deemed Supply, Third-Party Drop-Ship)
 *  - Intercompany Consolidation & Transfer Pricing (Entity vs Group Books, Unrealized Profit Elimination)
 */
import type {
  Dataset,
  ValuationView,
  WarehouseView,
} from "../types.ts";
import { moneyRounder } from "./money.ts";
import { reversalTarget, signedQty, tupleKey } from "./reversals.ts";
import { ACCOUNT, entityOfLocation, stockLedger } from "./stockbooks.ts";

const round4 = (n: number) => {
  if (!Number.isFinite(n)) return n;
  const scaled = Math.abs(n) * 10000;
  const rounded = (Math.sign(n) * Math.round(scaled + Math.max(Number.EPSILON, scaled * 8 * Number.EPSILON))) / 10000;
  return rounded === 0 ? 0 : rounded;
};

function cloneDs(ds: Dataset): Dataset {
  return JSON.parse(JSON.stringify(ds)) as Dataset;
}

function nextId(prefix: string, existing: string[]): string {
  let max = 0;
  const re = new RegExp(`^${prefix}-?(\\d+)$`, "i");
  for (const id of existing) {
    const m = id.match(re);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}-${String(max + 1).padStart(4, "0")}`;
}

function prodName(ds: Dataset, id: string): string {
  return (ds.products ?? []).find((p) => p.id === id)?.name || id;
}

function locName(ds: Dataset, id: string): string {
  return (ds.locations ?? []).find((l) => l.id === id)?.name || id;
}

// ====================================================================================================
// 1. INVENTORY VALUATION LEDGER (/api/valuation)
// ====================================================================================================
export function runValuationEngine(ds: Dataset, books: "entity" | "group" = "entity"): ValuationView {
  const currency = ds.settings?.currency ?? "INR", ledger = stockLedger(ds, books), round = moneyRounder(currency);
  const names = new Map<string, string>([["", ds.settings?.company_name ?? "Entity"]]);
  for (const e of ((ds as unknown as Record<string, unknown>).entities as { id: string; name?: string }[] | undefined) ?? []) names.set(e.id, e.name || e.id);
  const to = (account: string, sales = false) => round(ledger.postings.filter((p) => !sales || !p.rest.some((r) => r.account === ACCOUNT.transit)).reduce((s, p) => s + p.rest.reduce((t, r) => t + (r.account === account ? r.amount : 0), 0), 0));
  const rows: ValuationView["rows"] = [...ledger.stock.values()].map((b) => {
    const entity = entityOfLocation(ds, b.location);
    return { location: b.location, entity: names.get(entity) ?? entity, product: b.product, control: b.control, qty: b.qty, value: b.value, price: round4(b.price), standard: round4(b.standard), changes: b.changes };
  });
  const differences = ledger.postings.flatMap((p) => p.rest.filter((r) => r.account === ACCOUNT.price).map((r) => ({ date: p.date, location: p.location, product: p.product, reference: p.movement ? p.reference : p.doc, amount: r.amount, why: p.why ?? "" })));
  return {
    as_of: ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10), currency, control: ledger.control, rows,
    entries: ledger.postings.filter((p) => p.qty || Math.abs(p.amount) > 0.0005).map((p) => ({ date: p.date, location: p.location, product: p.product, what: p.what, reference: p.movement ? p.reference : p.doc, qty: p.qty, amount: p.amount, price_before: p.price_before, price_after: p.price_after })).reverse(),
    differences: differences.reverse(), total_value: round(rows.reduce((s, r) => s + r.value, 0)), total_differences: to(ACCOUNT.price), cost_of_sales: to(ACCOUNT.sold, true), count_differences: round(-to(ACCOUNT.count)), scrapped: to(ACCOUNT.scrap),
    books, intercompany_sales: ledger.intercompany_sales, intercompany_cost: ledger.intercompany_cost, in_transit: ledger.in_transit,
    notes: books === "group" && ledger.intercompany_sales > 0 ? [`Group books leave out ${round(ledger.intercompany_sales - ledger.intercompany_cost)} ${currency} of profit on sales between group companies.`] : [],
  };
}

// ====================================================================================================
// 2. WAREHOUSE MANAGEMENT (EWM: Bins, Put-away, Refill, Waves, Picking)
// ====================================================================================================
type StockKind = "unrestricted" | "quality" | "blocked";

interface BinStockEntry {
  bin: string;
  product: string;
  batch: string | null;
  stock_type: StockKind;
  qty: number;
  since: string | null;
  expires_on: string | null;
}

function asStockKind(v: unknown): StockKind {
  return v === "quality" || v === "blocked" ? v : "unrestricted";
}

function computeBinBalances(ds: Dataset, location: string): {
  entries: Map<string, BinStockEntry>;
  byBin: Map<string, BinStockEntry[]>;
  byProductQty: Map<string, number>;
} {
  const entries = new Map<string, BinStockEntry>();
  const lotExpiry = new Map<string, string | null>();
  for (const b of (ds.batches ?? []) as unknown as Record<string, unknown>[]) {
    if (b.id) lotExpiry.set(tupleKey(String(b.product ?? ""), String(b.id)), (b.expires_on as string) ?? null);
  }
  const add = (bin: string, product: string, batch: string | null, stockType: StockKind, delta: number, date: string) => {
    const k = tupleKey(bin, product, batch ?? "", stockType);
    const cur = entries.get(k);
    if (!cur) {
      entries.set(k, {
        bin,
        product,
        batch,
        stock_type: stockType,
        qty: round4(delta),
        since: delta > 1e-9 ? date : null,
        expires_on: batch ? (lotExpiry.get(tupleKey(product, batch)) ?? null) : null,
      });
    } else {
      cur.qty = round4(cur.qty + delta);
      if (delta > 1e-9 && (!cur.since || (date && date < cur.since))) cur.since = date;
    }
  };

  const allMoves = (ds.movements ?? []) as unknown as Record<string, unknown>[];
  const byId = new Map<string, Record<string, unknown>>();
  for (const m of allMoves) if (m.id) byId.set(String(m.id), m);

  for (const m of allMoves) {
    if (m.location !== location) continue;
    const rawQty = Number(m.qty ?? 0);
    if (Math.abs(rawQty) <= 1e-9) continue;
    const prod = String(m.product ?? "");
    const batch = (m.batch as string | null) ?? null;
    const st = asStockKind(m.stock_type);
    const dt = String(m.date ?? ds.settings?.planning_start ?? "");
    const type = String(m.type ?? "");
    const revOf = (m.reversal_of as string | null | undefined) ?? null;
    const fromBin = m.from_bin ? String(m.from_bin) : "";
    const toBin = m.to_bin ? String(m.to_bin) : "";

    if (fromBin || toBin) {
      if (type === "status" || (fromBin && toBin)) {
        // Warehouse task / bin-to-bin transfer move: signed raw qty leaves from_bin and enters to_bin.
        const q = (revOf ? -1 : 1) * rawQty;
        if (fromBin) add(fromBin, prod, batch, st, -q, dt);
        if (toBin) add(toBin, prod, batch, st, q, dt);
      } else {
        const s = signedQty({ type, qty: rawQty, reversal_of: revOf });
        if (fromBin) add(fromBin, prod, batch, st, s, dt);
        if (toBin) add(toBin, prod, batch, st, s, dt);
      }
    } else {
      // Reversal written without bin fields: invert the referenced movement's bin delta proportionally.
      const target = reversalTarget({ reversal_of: revOf, note: m.note as string | null | undefined });
      const orig = target ? byId.get(target) : undefined;
      if (!orig || orig.location !== location) continue;
      const origQty = Math.abs(Number(orig.qty ?? 0));
      if (origQty <= 1e-9) continue;
      const origFrom = orig.from_bin ? String(orig.from_bin) : "";
      const origTo = orig.to_bin ? String(orig.to_bin) : "";
      if (!origFrom && !origTo) continue;
      const ratio = Math.min(1, Math.abs(rawQty) / origQty);
      const origType = String(orig.type ?? "");
      const origBatch = (orig.batch as string | null) ?? batch;
      const origSt = asStockKind(orig.stock_type);
      if (origType === "status" || (origFrom && origTo)) {
        const q = Number(orig.qty ?? 0) * ratio;
        if (origFrom) add(origFrom, prod, origBatch, origSt, q, dt);
        if (origTo) add(origTo, prod, origBatch, origSt, -q, dt);
      } else {
        const s = signedQty({ type: origType, qty: Number(orig.qty ?? 0), reversal_of: (orig.reversal_of as string | null | undefined) ?? null }) * ratio;
        if (origFrom) add(origFrom, prod, origBatch, origSt, -s, dt);
        if (origTo) add(origTo, prod, origBatch, origSt, -s, dt);
      }
    }
  }

  for (const [k, e] of entries) {
    if (e.qty <= 1e-9) entries.delete(k);
  }

  const byBin = new Map<string, BinStockEntry[]>();
  const byProductQty = new Map<string, number>();
  for (const e of entries.values()) {
    const list = byBin.get(e.bin) ?? [];
    list.push(e);
    byBin.set(e.bin, list);
    byProductQty.set(e.product, round4((byProductQty.get(e.product) ?? 0) + e.qty));
  }
  return { entries, byBin, byProductQty };
}

export function runWarehouseEngine(ds: Dataset, location: string): WarehouseView {
  const start = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const loc = location || (ds.bins ?? [])[0]?.location || "";
  const { byBin, byProductQty } = computeBinBalances(ds, loc);

  const bins: WarehouseView["bins"] = [];
  const locBins = (ds.bins ?? []).filter((b) => !loc || b.location === loc).sort((a, b) => (a.walk ?? 0) - (b.walk ?? 0) || a.id.localeCompare(b.id));
  for (const b of locBins) {
    const held = byBin.get(b.id) ?? [];
    const totalBinQty = held.reduce((s, x) => s + x.qty, 0);
    const maxQty = (b as unknown as Record<string, unknown>).max_qty as number | undefined;
    const fill = maxQty && maxQty > 0 ? round4(Math.min(1, totalBinQty / maxQty)) : null;
    if (held.length === 0) {
      bins.push({
        bin: b.id,
        storage_type: b.storage_type,
        walk: b.walk ?? 0,
        product: null,
        batch: null,
        stock_type: null,
        qty: 0,
        since: null,
        expires_on: null,
        fill,
        blocked: b.blocked ?? false,
        fixed_for: b.product ?? null,
      });
    } else {
      for (const h of held) {
        bins.push({
          bin: b.id,
          storage_type: b.storage_type,
          walk: b.walk ?? 0,
          product: h.product,
          batch: h.batch,
          stock_type: h.stock_type,
          qty: h.qty,
          since: h.since,
          expires_on: h.expires_on,
          fill,
          blocked: b.blocked ?? false,
          fixed_for: b.product ?? null,
        });
      }
    }
  }

  const openPutawayByProd = new Map<string, number>();
  for (const t of (ds.warehouse_tasks ?? []) as unknown as Record<string, unknown>[]) {
    if (t.location === loc && t.status === "open" && t.kind === "putaway") {
      const p = String(t.product ?? "");
      openPutawayByProd.set(p, round4((openPutawayByProd.get(p) ?? 0) + Number(t.qty ?? 0)));
    }
  }

  const loose: WarehouseView["loose"] = [];
  for (const lp of (ds.location_products ?? []).filter((x) => !loc || x.location === loc)) {
    const inBins = byProductQty.get(lp.product) ?? 0;
    const diff = round4((lp.on_hand ?? 0) - inBins);
    if (diff > 1e-6) {
      const pending = openPutawayByProd.get(lp.product) ?? 0;
      loose.push({
        product: lp.product,
        batch: null,
        stock_type: "unrestricted",
        qty: diff,
        to_put_away: Math.max(0, round4(diff - pending)),
      });
    }
  }

  const openCount = (ds.warehouse_tasks ?? []).filter((t) => (!loc || t.location === loc) && t.status === "open").length;
  return {
    location: loc,
    on: start,
    bins,
    loose,
    tasks_open: openCount,
    notes: [],
  };
}

export function proposePutaway(ds: Dataset, location: string) {
  const loc = location || (ds.bins ?? [])[0]?.location || "";
  const view = runWarehouseEngine(ds, loc);
  const locBins = (ds.bins ?? []).filter((b) => b.location === loc && !b.blocked).sort((a, b) => (a.walk ?? 0) - (b.walk ?? 0));
  const rules = ((ds as unknown as Record<string, unknown>).putaway_rules as Record<string, unknown>[] | undefined) ?? [];
  const capLeft = new Map<string, number>();
  for (const b of locBins) {
    const held = view.bins.filter((x) => x.bin === b.id && x.product).reduce((s, x) => s + x.qty, 0);
    const maxQ = Number((b as unknown as Record<string, unknown>).max_qty ?? 1e9);
    capLeft.set(b.id, Math.max(0, round4(maxQ - held)));
  }

  const tasks: { product: string; batch: string | null; stock_type: StockKind; qty: number; to_bin: string; storage_type: string }[] = [];
  const notes: string[] = [];

  for (const l of view.loose) {
    let rem = l.to_put_away;
    if (rem <= 1e-6) continue;
    const rule = rules.find((r) => r.location === loc && (!r.product || r.product === l.product));
    const prefTypes = Array.isArray(rule?.storage_types) ? (rule.storage_types as string[]) : [];

    const ranked = [...locBins].sort((a, b) => {
      const score = (bin: typeof a) => {
        if (bin.product === l.product) return 0;
        const ti = prefTypes.indexOf(bin.storage_type);
        const typeScore = prefTypes.length ? (ti >= 0 ? ti + 1 : 50) : 10;
        const empty = !view.bins.some((x) => x.bin === bin.id && x.product);
        const sameProd = view.bins.some((x) => x.bin === bin.id && x.product === l.product);
        return typeScore * 100 + (sameProd ? 0 : empty ? 10 : 90);
      };
      return score(a) - score(b) || (a.walk ?? 0) - (b.walk ?? 0);
    });

    for (const bin of ranked) {
      if (rem <= 1e-6) break;
      const room = capLeft.get(bin.id) ?? 0;
      if (room <= 1e-6) continue;
      if (bin.product && bin.product !== l.product) continue;
      const take = round4(Math.min(rem, room));
      tasks.push({
        product: l.product,
        batch: l.batch,
        stock_type: asStockKind(l.stock_type),
        qty: take,
        to_bin: bin.id,
        storage_type: bin.storage_type,
      });
      capLeft.set(bin.id, round4(room - take));
      rem = round4(rem - take);
    }
    if (rem > 1e-6) notes.push(`No bin capacity left at ${loc} for ${rem} units of ${l.product}.`);
  }

  return { location: loc, tasks, notes };
}

export function proposeRefill(ds: Dataset, location: string) {
  const loc = location || (ds.bins ?? [])[0]?.location || "";
  const today = ds.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const { byBin } = computeBinBalances(ds, loc);
  const locBins = (ds.bins ?? []).filter((b) => b.location === loc && !b.blocked);
  const blockedBinIds = new Set((ds.bins ?? []).filter((b) => b.location === loc && b.blocked).map((b) => b.id));
  const isUsable = (e: BinStockEntry) =>
    e.stock_type === "unrestricted" && (!e.expires_on || e.expires_on >= today) && !blockedBinIds.has(e.bin);
  const remaining = new Map<string, BinStockEntry[]>();
  for (const [bid, list] of byBin.entries()) {
    remaining.set(bid, list.map((e) => ({ ...e })));
  }

  const bins: { bin: string; product: string; level: number; min_qty: number; max_qty: number; refill: number }[] = [];
  const moves: { product: string; batch: string | null; qty: number; from_bin: string; to_bin: string }[] = [];
  const notes: string[] = [];

  for (const b of locBins) {
    const rec = b as unknown as Record<string, unknown>;
    const minQ = typeof rec.min_qty === "number" ? rec.min_qty : null;
    const prod = b.product;
    if (minQ == null || !prod) continue;
    const maxQ = typeof rec.max_qty === "number" && rec.max_qty > minQ ? rec.max_qty : minQ * 2;
    const held = (byBin.get(b.id) ?? []).filter((x) => x.product === prod && isUsable(x)).reduce((s, x) => s + x.qty, 0);
    if (held > minQ) continue;
    let need = round4(maxQ - held);
    bins.push({ bin: b.id, product: prod, level: held, min_qty: minQ, max_qty: maxQ, refill: need });

    const sources: BinStockEntry[] = [];
    for (const [bid, list] of remaining.entries()) {
      if (bid === b.id) continue;
      for (const e of list) if (e.product === prod && e.qty > 1e-6 && isUsable(e)) sources.push(e);
    }
    sources.sort((a, x) => (a.expires_on ?? "9999").localeCompare(x.expires_on ?? "9999") || (a.since ?? "9999").localeCompare(x.since ?? "9999"));
    for (const s of sources) {
      if (need <= 1e-6) break;
      const take = round4(Math.min(need, s.qty));
      if (take <= 1e-6) continue;
      s.qty = round4(s.qty - take);
      moves.push({ product: prod, batch: s.batch, qty: take, from_bin: s.bin, to_bin: b.id });
      need = round4(need - take);
    }
    if (need > 1e-6) notes.push(`Not enough reserve stock at ${loc} to refill ${b.id} (${prod}): short by ${need}.`);
  }

  return { location: loc, bins, moves, notes };
}

export function buildPickList(ds: Dataset, waveId: string) {
  const wave = ((ds.waves ?? []) as unknown as Record<string, unknown>[]).find((w) => w.id === waveId);
  const loc = String(wave?.location ?? (ds.bins ?? [])[0]?.location ?? "");
  const tasks = ((ds.warehouse_tasks ?? []) as unknown as Record<string, unknown>[]).filter((t) => t.wave === waveId);
  const walkOf = new Map((ds.bins ?? []).map((b) => [b.id, b.walk ?? 0]));
  const deliveries = new Map((ds.deliveries ?? []).map((d) => [d.id, d]));

  const groups = new Map<string, {
    bin: string | null;
    walk: number | null;
    product: string;
    name: string;
    batch: string | null;
    qty: number;
    picked: number;
    tasks: string[];
    deliveries: { delivery: string; order: string; qty: number; task: string; status: string }[];
  }>();

  for (const t of tasks) {
    const bin = (t.from_bin as string | null) ?? null;
    const prod = String(t.product ?? "");
    const batch = (t.batch as string | null) ?? null;
    const k = `${bin ?? ""}|${prod}|${batch ?? ""}`;
    let g = groups.get(k);
    if (!g) {
      g = {
        bin,
        walk: bin ? (walkOf.get(bin) ?? 0) : null,
        product: prod,
        name: prodName(ds, prod),
        batch,
        qty: 0,
        picked: 0,
        tasks: [],
        deliveries: [],
      };
      groups.set(k, g);
    }
    const q = Number(t.qty ?? 0);
    g.qty = round4(g.qty + q);
    if (t.status === "confirmed") g.picked = round4(g.picked + q);
    g.tasks.push(String(t.id));
    const delId = String(t.delivery ?? t.reference ?? "");
    const del = deliveries.get(delId);
    const firstOrder = String(t.order ?? "") || del?.lines?.find((l) => l.product === prod)?.order || del?.lines?.[0]?.order || "";
    g.deliveries.push({
      delivery: delId,
      order: firstOrder,
      qty: q,
      task: String(t.id),
      status: String(t.status ?? "open"),
    });
  }

  const rows = [...groups.values()].sort((a, b) => (a.walk ?? 9999) - (b.walk ?? 9999) || (a.bin ?? "").localeCompare(b.bin ?? ""));
  const done = tasks.length > 0 && tasks.every((t) => t.status === "confirmed" || t.status === "cancelled");
  return { wave: waveId, location: loc, rows, done };
}

export function executeWarehouseAction(ds: Dataset, action: string, input: Record<string, unknown>) {
  const next = cloneDs(ds);
  const start = next.settings?.planning_start ?? new Date().toISOString().slice(0, 10);
  const tasks = (next.warehouse_tasks ??= []);
  const movs = (next.movements ??= []);
  const waves = (next.waves ??= []);
  const loc = String(input.location ?? (next.bins ?? [])[0]?.location ?? "");

  if (action === "putaway") {
    const prop = proposePutaway(next, loc);
    const created: string[] = [];
    for (const p of prop.tasks) {
      const id = nextId("WT", tasks.map((t) => t.id));
      tasks.push({
        id,
        kind: "putaway",
        location: loc,
        product: p.product,
        qty: p.qty,
        from_bin: null,
        to_bin: p.to_bin,
        batch: p.batch,
        status: "open",
        created_on: start,
      } as never);
      created.push(id);
    }
    return {
      dataset: next,
      patch: null,
      report: { message: `Created ${created.length} put-away task(s) at ${locName(next, loc)}.`, tasks: created, wave: null, movements: [], next_task: created[0] ?? null },
      picks: null,
    };
  }

  if (action === "refill") {
    const prop = proposeRefill(next, loc);
    const created: string[] = [];
    for (const m of prop.moves) {
      const id = nextId("WT", tasks.map((t) => t.id));
      tasks.push({
        id,
        kind: "replenish",
        location: loc,
        product: m.product,
        qty: m.qty,
        from_bin: m.from_bin,
        to_bin: m.to_bin,
        batch: m.batch,
        status: "open",
        created_on: start,
      } as never);
      created.push(id);
    }
    return {
      dataset: next,
      patch: null,
      report: { message: `Created ${created.length} refill task(s) at ${locName(next, loc)}.`, tasks: created, wave: null, movements: [], next_task: created[0] ?? null },
      picks: null,
    };
  }

  if (action === "wave") {
    const delIds = Array.isArray(input.deliveries) ? (input.deliveries as string[]) : [];
    const targetDeliveries = (next.deliveries ?? []).filter((d) =>
      d.ship_from === loc && !d.issued_on && !(d as unknown as Record<string, unknown>).cancelled && (delIds.length === 0 || delIds.includes(d.id)),
    );
    const waveId = nextId("WAV", waves.map((w) => String((w as unknown as Record<string, unknown>).id ?? "")));
    waves.push({ id: waveId, location: loc, created_on: start, deliveries: targetDeliveries.map((d) => d.id), status: "open" } as never);
    const { entries } = computeBinBalances(next, loc);
    const blockedBinIds = new Set((next.bins ?? []).filter((b) => b.location === loc && b.blocked).map((b) => b.id));
    const avail = [...entries.values()]
      .filter((e) => e.stock_type === "unrestricted" && (!e.expires_on || e.expires_on >= start) && !blockedBinIds.has(e.bin))
      .sort((a, b) => (a.expires_on ?? "9999").localeCompare(b.expires_on ?? "9999") || (a.since ?? "9999").localeCompare(b.since ?? "9999"));
    // stock an open task is about to take from a bin is spoken for
    for (const t of tasks) {
      const slot = t.status === "open" && t.location === loc ? avail.find((x) => x.bin === t.from_bin && x.product === t.product && (x.batch ?? null) === (t.batch ?? null)) : undefined;
      if (slot) slot.qty = round4(slot.qty - Number(t.qty ?? 0));
    }
    const created: string[] = [];
    for (const d of targetDeliveries) {
      for (const ln of d.lines ?? []) {
        // what earlier waves already took for this line is not picked twice
        const asked = tasks.filter((t) => t.delivery === d.id && t.kind === "pick" && t.status !== "cancelled" && t.product === ln.product && ((t as { order?: string }).order ?? ln.order) === ln.order);
        let rem = round4(ln.qty - Math.max(ln.picked ?? 0, asked.reduce((a, t) => a + Number(t.qty ?? 0), 0)));
        for (const slot of avail) {
          if (rem <= 1e-6) break;
          if (slot.product !== ln.product || slot.qty <= 1e-6) continue;
          const take = round4(Math.min(rem, slot.qty));
          slot.qty = round4(slot.qty - take);
          rem = round4(rem - take);
          const id = nextId("WT", tasks.map((t) => t.id));
          tasks.push({
            id,
            kind: "pick",
            location: loc,
            product: ln.product,
            qty: take,
            from_bin: slot.bin,
            to_bin: null,
            batch: slot.batch,
            wave: waveId,
            delivery: d.id,
            order: ln.order,
            status: "open",
            created_on: start,
          } as never);
          created.push(id);
        }
      }
    }
    return {
      dataset: next,
      patch: null,
      report: { message: `Released wave ${waveId} with ${created.length} pick task(s).`, tasks: created, wave: waveId, movements: [], next_task: created[0] ?? null },
      picks: buildPickList(next, waveId),
    };
  }

  if (action === "confirm") {
    const taskId = String(input.task ?? "");
    const task = (tasks as unknown as Record<string, unknown>[]).find((t) => t.id === taskId);
    if (!task || task.status !== "open") throw new Error(`Warehouse task ${taskId} is not open.`);
    task.status = "confirmed";
    task.confirmed_on = start;
    // the delivery ships what was picked for it
    const dl = task.kind === "pick" ? (next.deliveries ?? []).find((d) => d.id === task.delivery && !d.issued_on) : undefined;
    const line = dl?.lines.find((l) => l.order === task.order) ?? dl?.lines.find((l) => l.product === task.product);
    if (line) line.picked = round4(Math.min(line.qty, (line.picked ?? 0) + Number(task.qty ?? 0)));
    const movId = nextId("MOV", movs.map((m) => m.id ?? ""));
    movs.push({
      id: movId,
      date: start,
      type: "status",
      location: String(task.location),
      product: String(task.product),
      qty: Number(task.qty ?? 0),
      from_bin: (task.from_bin as string | null) ?? null,
      to_bin: (task.to_bin as string | null) ?? null,
      batch: (task.batch as string | null) ?? null,
      reference: taskId,
    } as never);
    const nextOpen = (tasks as unknown as Record<string, unknown>[]).find((t) => t.location === task.location && t.status === "open");
    return {
      dataset: next,
      patch: null,
      report: {
        message: `Confirmed task ${taskId} (${task.qty} ${task.product}${task.to_bin ? ` → ${task.to_bin}` : ""}).`,
        tasks: [taskId],
        wave: (task.wave as string | null) ?? null,
        movements: [movId],
        next_task: (nextOpen?.id as string | null) ?? null,
      },
      picks: task.wave ? buildPickList(next, String(task.wave)) : null,
    };
  }

  if (action === "cancel") {
    const taskId = String(input.task ?? "");
    const task = (tasks as unknown as Record<string, unknown>[]).find((t) => t.id === taskId);
    if (!task) throw new Error(`Warehouse task ${taskId} not found.`);
    if (task.status !== "open") throw new Error(`Warehouse task ${taskId} is ${String(task.status)}: only an open task can be cancelled.`);
    task.status = "cancelled";
    return {
      dataset: next,
      patch: null,
      report: { message: `Cancelled task ${taskId}.`, tasks: [taskId], wave: (task.wave as string | null) ?? null, movements: [], next_task: null },
      picks: null,
    };
  }

  throw new Error(`The warehouse cannot do '${action}'. Nothing was changed.`);
}
