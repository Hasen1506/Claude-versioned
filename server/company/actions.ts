/**
 * What a command posted to a company may do, by kind and action: the same engine functions the pages call, so an order
 * taken, goods received or a lot decided come out the same whichever way they arrive. `commands.ts` gives each its id,
 * its revision and its one save.
 */
import { createOneOffPo, createPurchaseOrders, purchasingAction } from "../engine/buying.ts";
import { postActual } from "../engine/execution.ts";
import { firmOrders, salesOrder, samePlan, type OrderRequest } from "../engine/orders.ts";
import { createQmLot, recordQmDecision, toggleProductInspection } from "../engine/quality.ts";
import { salesAction } from "../engine/selling.ts";
import { releaseSop } from "../engine/sop.ts";
import { executeTransportAction } from "../engine/transport.ts";
import { lenient } from "../engine/validate.ts";
import { normalizeDataset } from "../examples.ts";
import { Refused } from "../refused.ts";
import type { Dataset } from "../types.ts";
import { same, type Doc } from "./rights.ts";

type Row = Record<string, unknown>;
/** What the engine answers: the company as it is then, or none, and what it says about it. */
type Answer = { dataset?: Dataset | null; ok?: boolean; message?: string; report?: { ok?: boolean; message?: string; skipped?: Record<string, string> } };
/** `by`: who is signed in. */
type Action = (ds: Dataset, p: Row, by: { id: string; email: string }) => Answer;
export interface Ordered { kind: string; action: string; posting_date: string; parameters: Row }

const each = (names: string[], act: Action): Record<string, Action> => Object.fromEntries(names.map((n) => [n, act]));
const list = (x: unknown) => (Array.isArray(x) ? x : []);
const as = <T>(p: Row) => p as unknown as T;
const buy: Action = (ds, p, by) => purchasingAction(ds, as({ ...p, by: by.email || by.id }));
const sell: Action = (ds, p) => salesAction(ds, as(p));
const take: Action = (ds, p) => salesOrder(ds, as<OrderRequest>(p));
const post: Action = (ds, p, by) => postActual(ds, as({ ...p, counted_by: by.id }));

/** Quick postings that calculate no plan. They are worked out where the company is kept. */
const HERE: Record<string, Record<string, Action>> = {
  sales: each(["pay"], sell),
  purchasing: each(["pay_invoice", "enter_invoice", "cancel_invoice", "release_invoice", "reverse_invoice_payment"], buy),
  stock: each(["count", "reverse", "count_book", "count_enter", "count_post"], post),
  transport: each(["settle"], (ds, p) => executeTransportAction(ds, String(p.action), p)),
};
/** The rest may plan first, a second on a middle-sized company, so a thread works them out and nobody else waits. */
const ON_A_THREAD: Record<string, Record<string, Action>> = {
  purchasing: {
    create: (ds, p) => { samePlan(ds, p.plan_sha256); return createPurchaseOrders(ds, list(p.lines), String(p.date)); },
    one_off: (ds, p) => createOneOffPo(ds, String(p.source_id ?? ""), Number(p.qty ?? 0), (p.due_date ?? null) as string | null, String(p.date)),
    ...each(["approve", "send", "send_all", "change", "cancel", "confirm", "receive", "create_agreement", "return_goods"], buy),
  },
  sales: {
    ...each(["accept", "change", "substitute", "cancel"], take),
    ...each(["create_order", "add_lines", "release_credit", "send_confirmation", "cancel_order", "create_quotation", "win_quotation", "lose_quotation",
      "create_deliveries", "pick", "pack", "issue", "proof", "cancel_delivery", "create_invoices", "cancel_invoice"], sell),
  },
  stock: each(["receive", "deliver", "ship", "take_back", "move", "goods_in", "goods_out", "scrap", "scrap_expired", "shorten", "count_doc", "count_cancel", "cycle_count"], post),
  quality: {
    create_lot: (ds, p) => createQmLot(ds, as(p)),
    decide: (ds, p) => recordQmDecision(ds, as(p)),
    toggle_product: (ds, p) => toggleProductInspection(ds, String(p.product ?? ""), p.enabled === true),
  },
  sop: {
    release: (ds) => {
      const out = releaseSop(ds);
      if (!out.release.records && !out.release.replaced) throw new Refused("There is no demand plan to release: put the company's data problems right first, then look at the S&OP page.", 422);
      return out;
    },
  },
  orders: { firm: (ds, p) => firmOrders(ds, p) },
};
const find = (all: typeof HERE, { kind, action }: Ordered): Action | undefined => (Object.hasOwn(all, kind) && Object.hasOwn(all[kind], action) ? all[kind][action] : undefined);
export const quick = (k: Ordered) => !!find(HERE, k);
export const known = (k: Ordered) => quick(k) || !!find(ON_A_THREAD, k);

/** The company after the action, and what the engine says about it; or the reason there is none. */
export function perform(ds: Dataset, k: Ordered, by: { id: string; email: string }): { dataset: Dataset; result: Row } {
  const act = find(HERE, k) ?? find(ON_A_THREAD, k);
  if (!act) throw new Refused(`This server can't post '${k.action}' (${k.kind.replace(/_/g, " ")}) yet. Nothing was changed.`, 501);
  let out: Answer;
  try { out = act(ds, { ...k.parameters, action: k.action, date: k.posting_date }, by); } catch (e) {
    if (e instanceof Refused) throw e.status === 400 ? new Refused(e.message, 422, e.extra) : e;
    if (e instanceof Error && e.constructor === Error) throw new Refused(e.message, 422);   // the engine's own words; a fault in the code is not
    throw e;
  }
  const { dataset, patch: _patch, view: _view, ...result } = out as Answer & Row;
  if (!dataset || out.ok === false || out.report?.ok === false) {
    throw new Refused(out.report?.message || out.message || Object.values(out.report?.skipped ?? {})[0] || "The action was refused. Nothing was changed.", 422);
  }
  return { dataset, result };
}

/** The same on a thread, for the company as it is kept: records it can't plan with yet are left out of the calculation
 *  and stay in the company. Answers only the lists and settings that changed. */
export function performApart(kept: Dataset, k: Ordered, by: { id: string; email: string }): { changed: Doc; result: Row } {
  const raw = kept as unknown as Doc, { clean, set_aside } = lenient(raw), before = normalizeDataset(clean) as unknown as Doc;
  const { dataset, result } = perform(before as unknown as Dataset, k, by), after = dataset as unknown as Doc, changed: Doc = {};
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (same(before[name], after[name])) continue;
    const was = raw[name], now = after[name];
    if (Array.isArray(now) && Array.isArray(was)) {
      const aside = set_aside.filter((a) => a.collection === name), rules = aside.filter((a) => a.rule);
      const at = (r: Row) => JSON.stringify([r.location, r.product]), typed = new Map(rules.map((a) => [at(was[a.index] as Row), was[a.index] as Row])), read = new Map((typed.size ? before[name] as Row[] : []).map((r) => [at(r), r]));
      const rows = !typed.size ? now : now.map((r: Row) => {   // a stock policy whose rule isn't finished: the rule stays as it was typed
        const o = typed.get(at(r)), b = o && read.get(at(r));
        return o && b ? { ...r, ...Object.fromEntries(Object.keys({ ...o, ...b }).filter((f) => !same(o[f], b[f]) && same(r[f], b[f])).map((f) => [f, o[f]])) } : r;
      });
      changed[name] = [...rows, ...aside.filter((a) => !a.rule).map((a) => was[a.index])];
    } else if (now && typeof now === "object" && !Array.isArray(now) && was && typeof was === "object") {
      const b = (before[name] ?? {}) as Doc;
      changed[name] = { ...was, ...Object.fromEntries(Object.entries(now).filter(([f, v]) => !same(b[f], v))) };
    } else changed[name] = now;
  }
  return { changed, result };
}
