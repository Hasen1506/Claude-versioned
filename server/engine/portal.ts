/**
 * What a supplier sees and may do: the open lines of the purchase orders sent to them, their confirmation of each line,
 * and their shipping notices. Every action applies all its lines or none. Links and tokens: `company/supplier.ts`.
 */
import { Refused } from "../refused.ts";
import type { Dataset } from "../types.ts";
import { confirmLines, receiveLines, type LineInput } from "./buying.ts";
import { addDays } from "./core.ts";
import { currencyDigits, moneyRounder } from "./money.ts";
import { transitWholeDays } from "./plan/leadtime.ts";
import { isDay } from "./say.ts";

type Receipt = NonNullable<Dataset["receipts"]>[number];
type Notice = NonNullable<Dataset["shipping_notices"]>[number];
type Part = { date: string; qty: number };
const EPS = 1e-6;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const refuse = (message: string): never => { throw new Refused(message, 422); };
const escXml = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const nameOf = (ds: Dataset, id: string) => ds.locations?.find((l) => l.id === id)?.name || ds.products?.find((p) => p.id === id)?.name || id;
const targetOf = (r: Receipt) => r.ordered_qty ?? r.qty;
const gotOf = (r: Receipt) => Math.max(0, targetOf(r) - r.qty);

function supplierOf(ds: Dataset, r: Receipt): string {
  return (ds.purchase_orders ?? []).find((p) => p.id === r.po)?.supplier
    ?? (ds.purchasing_sources ?? []).find((s) => s.id === r.source)?.supplier ?? "";
}

/** The open lines of the orders sent to a supplier. An order not sent yet is not theirs to see, nor is a change to one
 *  that is not released and sent yet: until then they have what was sent before. */
function linesOf(ds: Dataset, supplier: string): Receipt[] {
  const orders = new Map((ds.purchase_orders ?? []).filter((p) => p.supplier === supplier && (p.sent_on || p.sent_before)).map((p) => [p.id, p]));
  return (ds.receipts ?? []).filter((r) => { const po = r.kind === "purchase" && r.po ? orders.get(r.po) : undefined; return po && (po.sent_on || po.sent_before!.lines.some((l) => l.id === r.id)); });
}
function asTheyHaveIt(ds: Dataset, r: Receipt): Receipt {
  const po = (ds.purchase_orders ?? []).find((p) => p.id === r.po), had = po?.sent_on ? undefined : po?.sent_before?.lines.find((l) => l.id === r.id);
  return had ? { ...r, ordered_qty: had.qty, qty: r3(Math.max(0, had.qty - gotOf(r))), price: had.price, due_date: had.due_date ?? r.due_date } : r;
}
const comingNotices = (ds: Dataset) => (ds.shipping_notices ?? []).filter((n) => !n.received_on && !n.cancelled);
const onTheWay = (ds: Dataset, line: string): Part[] => comingNotices(ds).flatMap((n) => n.lines.filter((l) => l.order === line).map((l) => ({ date: n.arrives_on, qty: l.qty })));
const sum = (parts: Part[]) => parts.reduce((t, p) => t + p.qty, 0);

export interface PortalLine {
  order: string; po: string; product: string; product_name: string; their_part: string; unit: string;
  ordered: number; received: number; on_the_way: number; open: number; price: number | null; due_date: string;
  confirmed_date: string | null; confirmed_qty: number | null; confirmations: Part[]; deliver_to: string; deliver_to_name: string; status: string;
}
export interface PortalNotice {
  id: string; reference: string; shipped_on: string; arrives_on: string; status: string;
  lines: { order: string; product: string; qty: number; batch: string | null; expires_on: string | null }[];
}
export interface PortalView {
  company: string; supplier: string; supplier_name: string; as_of: string; currency: string; lines: PortalLine[]; notices: PortalNotice[];
}
export interface SupplierView extends PortalView { link: string; expires_at: string }

export function buildPortalView(ds: Dataset, supplier: string, asOf?: string | null): PortalView {
  const shown = linesOf(ds, supplier);
  const poCurSet = new Set(shown.map((r) => (ds.purchase_orders ?? []).find((p) => p.id === r.po)?.currency || "").filter(Boolean));
  const lines = shown.map((r) => asTheyHaveIt(ds, r)).map((r): PortalLine => {
    const way = sum(onTheWay(ds, r.id)), ordered = targetOf(r);
    const confirmed = r.confirmed_date != null || r.confirmed_qty != null;
    const changed = confirmed && ((r.confirmed_date ?? r.due_date) !== r.due_date || Math.abs((r.confirmed_qty ?? ordered) - ordered) > EPS || (r.confirmations ?? []).length > 1);
    const product = ds.products?.find((p) => p.id === r.product);
    return {
      order: r.id, po: r.po!, product: r.product, product_name: product?.name || r.product,
      their_part: ds.purchasing_sources?.find((s) => s.id === r.source)?.vendor_material ?? "", unit: product?.base_uom || "EA",
      ordered, received: r3(gotOf(r)), on_the_way: r3(way), open: r.qty, price: r.price ?? null, due_date: r.due_date,
      confirmed_date: r.confirmed_date ?? null, confirmed_qty: r.confirmed_qty ?? null, confirmations: (r.confirmations ?? []).map(({ date, qty }) => ({ date, qty })),
      deliver_to: r.location, deliver_to_name: nameOf(ds, r.location),
      status: way >= r.qty - EPS ? "on the way" : !confirmed ? "to confirm" : changed ? "changed" : "confirmed",
    };
  }).sort((a, b) => a.due_date.localeCompare(b.due_date) || a.order.localeCompare(b.order));
  return {
    company: ds.settings?.company_name || "Company", supplier, supplier_name: nameOf(ds, supplier), as_of: asOf || ds.settings.planning_start,
    currency: poCurSet.size === 1 ? [...poCurSet][0] : ds.settings?.currency || "INR", lines,
    notices: (ds.shipping_notices ?? []).filter((n) => n.supplier === supplier).map((n) => ({
      id: n.id, reference: n.reference ?? "", shipped_on: n.shipped_on, arrives_on: n.arrives_on, status: n.cancelled ? "cancelled" : n.received_on ? "received" : "on the way",
      lines: n.lines.map((l) => ({ order: l.order, product: l.product ?? "", qty: l.qty, batch: l.batch ?? null, expires_on: l.expires_on ?? null })),
    })).reverse(),
  };
}

/** The deliveries still expected on a line, as confirmed: what was received counts against the earliest. */
function expectedParts(r: Receipt): Part[] {
  const said = r.confirmations?.length ? r.confirmations : [{ date: r.confirmed_date ?? r.due_date, qty: r.confirmed_qty ?? targetOf(r) }];
  let got = gotOf(r);
  return [...said].sort((a, b) => a.date.localeCompare(b.date)).map((p) => {
    const take = Math.min(got, p.qty);
    got -= take;
    return { date: p.date, qty: p.qty - take };
  }).filter((p) => p.qty > EPS);
}

/** The line's confirmation once goods are on their way: each notice arrives on its own date and the rest keeps the date
 *  confirmed for it. A new notice takes from the earliest delivery still expected; a cancelled one goes back to the last. */
function reconfirm(r: Receipt, coming: Part[], o: { added?: Part; freed?: Part }) {
  let parts = expectedParts(r);
  if (o.freed) {
    const at = parts.find((p) => p.date === o.freed!.date), back = Math.min(at?.qty ?? 0, o.freed.qty);
    if (at) at.qty -= back;
    parts = parts.filter((p) => p.qty > EPS);
    if (back > EPS) parts.push({ date: [r.due_date, ...parts.map((p) => p.date)].sort().at(-1)!, qty: back });
  }
  const pool = parts.map((p) => ({ ...p })), all = o.added ? [...coming, o.added] : coming;
  for (const n of all) {
    let left = n.qty;
    const first = (p: Part) => (n !== o.added && p.date === n.date ? "" : p.date);
    for (const p of pool.sort((a, b) => first(a).localeCompare(first(b)))) { const take = Math.min(left, p.qty); p.qty -= take; left -= take; }
  }
  const byDay = new Map<string, number>();
  for (const p of [...all, ...pool]) if (p.qty > EPS) byDay.set(p.date, (byDay.get(p.date) ?? 0) + p.qty);
  const out = [...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([date, qty]) => ({ date, qty: r3(qty) }));
  if (!out.length) return;
  out[0].qty = r3(out[0].qty + gotOf(r));
  r.confirmed_date = out.at(-1)!.date;
  r.confirmed_qty = r3(Math.max(r.confirmed_qty ?? 0, sum(out)));
  r.confirmations = out.length > 1 ? out : [];
}

export interface PortalActionBody {
  action: "respond" | "dispatch" | "receive_notice" | "cancel_notice" | "message";
  supplier?: string; reference?: string; lines?: LineInput[] | null; shipped_on?: string | null; arrives_on?: string | null;
  notice?: string | null; date?: string | null; xml?: string | null; source?: "portal" | "message" | "entered"; note?: string;
}
export interface PortalOutcome { dataset: Dataset; patch: null; message: string; id: string | null }

function respond(ds: Dataset, supplier: string, lines: LineInput[], reference: string): PortalOutcome {
  if (!lines.length) refuse("Say which order lines you confirm.");
  const own = new Map(linesOf(ds, supplier).map((r) => [r.id, r]));
  const groups = new Map<string, LineInput[]>();
  for (const raw of lines) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse("Each confirmation line must be an object.");
    const l = raw as Record<string, unknown>;
    if (Object.hasOwn(l, "price") && l.price != null) {
      refuse("A supplier can't change a purchase order's price through this link. Ask your customer to update the price.");
    }
    const r = own.get(String(l.order ?? "")) ?? refuse(`${String(l.order || "A line with no number")} is not an open line of an order sent to ${nameOf(ds, supplier)}.`);
    const clean: LineInput = { id: r.id, order: r.id };
    if (Object.hasOwn(l, "date") && l.date !== undefined) clean.date = l.date as LineInput["date"];
    if (Object.hasOwn(l, "qty") && l.qty !== undefined) {
      if (l.qty !== null && !Number.isFinite(Number(l.qty))) refuse(`${r.id}: the quantity must be a finite number.`);
      clean.qty = l.qty as LineInput["qty"];
    }
    if (Object.hasOwn(l, "parts") && l.parts !== undefined) {
      if (l.parts !== null) {
        if (!Array.isArray(l.parts)) return refuse(`${r.id}: deliveries must be a list.`);
        clean.parts = l.parts.map((part: unknown) => {
          if (!part || typeof part !== "object") return refuse(`${r.id}: each delivery needs a date and a quantity.`);
          const p = part as Record<string, unknown>;
          const q = Number(p.qty);
          if (!Number.isFinite(q)) return refuse(`${r.id}: each delivery quantity must be a finite number.`);
          return { date: String(p.date ?? ""), qty: q };
        });
      } else clean.parts = null;
    }
    groups.set(r.po!, [...(groups.get(r.po!) ?? []), clean]);
  }
  const said: string[] = [];
  for (const [po, ls] of groups) { const r = confirmLines(ds, po, ls, reference); ds = r.dataset; said.push(r.message); }
  return { dataset: ds, patch: null, message: said.join(" "), id: reference || null };
}

function dispatch(input: Dataset, supplier: string, b: PortalActionBody): PortalOutcome {
  const wanted = b.lines ?? [];
  if (!wanted.length) refuse("Say what is on the way.");
  const ds = structuredClone(input), own = new Map(linesOf(ds, supplier).map((r) => [r.id, r]));
  const shipped = b.shipped_on || ds.settings.planning_start;
  if (!isDay(shipped) || (b.arrives_on && !isDay(b.arrives_on))) refuse("A date is written 2026-01-31.");
  if (b.arrives_on && b.arrives_on < shipped) refuse("Goods can't arrive before they leave.");
  const over = ds.vendors?.find((v) => v.supplier === supplier)?.over_delivery_tolerance ?? 0;
  const seen = new Set<string>(), lines: Notice["lines"] = [], arrivals: string[] = [];
  for (const l of wanted) {
    const r = own.get(String(l.order ?? "")) ?? refuse(`${l.order || "A line with no number"} is not an open line of an order sent to ${nameOf(ds, supplier)}.`);
    if (seen.has(r.id)) refuse(`${r.id} is on the notice twice.`);
    seen.add(r.id);
    const coming = onTheWay(ds, r.id), way = sum(coming), most = targetOf(asTheyHaveIt(ds, r)), left = r3((r.confirmed_qty ?? most) - gotOf(r) - way);
    const qty = l.qty == null ? left : Number(l.qty);
    if (!Number.isFinite(qty) || qty <= EPS) refuse(l.qty == null ? `${r.id}: nothing is left to send.` : `${r.id}: the quantity sent must be above zero.`);
    const total = r3(gotOf(r) + way + qty);
    if (total > most * (1 + over) + EPS) refuse(`${r.id}: ${qty} more makes ${total} of the ${most} ordered, more than the order allows.`);
    if (l.expires_on && !isDay(l.expires_on)) refuse(`${r.id}: the expiry date is written 2026-01-31.`);
    const modes = ds.lanes?.find((x) => x.origin === supplier && x.destination === r.location && (!x.products?.length || x.products.includes(r.product)))?.modes ?? [];
    const transit = (modes.find((m) => m.default) ?? modes[0])?.transit_days ?? 0;
    const arrives = b.arrives_on || addDays(shipped, transitWholeDays(transit));
    arrivals.push(arrives);
    lines.push({ order: r.id, product: r.product, qty: r3(qty), batch: l.batch || null, expires_on: l.expires_on || null } as Notice["lines"][number]);
    reconfirm(r, coming, { added: { date: arrives, qty } });
  }
  const id = `ASN-${String(Math.max(0, ...(ds.shipping_notices ?? []).map((n) => Number(/^ASN-(\d+)$/.exec(n.id)?.[1] ?? 0))) + 1).padStart(5, "0")}`;
  const arrives_on = arrivals.sort().at(-1)!;
  ds.shipping_notices = [...(ds.shipping_notices ?? []), { id, supplier, reference: String(b.reference ?? "").slice(0, 64), shipped_on: shipped, arrives_on, lines, source: b.source ?? "entered", received_on: null, cancelled: false, note: String(b.note ?? "").slice(0, 400) }];
  return { dataset: ds, patch: null, id, message: `${id}: ${lines.map((l) => `${l.qty} ${nameOf(ds, l.product ?? "")} (${l.order})`).slice(0, 4).join(", ")}${lines.length > 4 ? ` and ${lines.length - 4} more` : ""} left on ${shipped}, arriving ${arrives_on}. The plan counts on that date.` };
}

function openNotice(ds: Dataset, id: string | null | undefined, supplier?: string): Notice {
  const n = ds.shipping_notices?.find((x) => x.id === id) ?? refuse(`There is no shipping notice ${id ?? ""}.`);
  if (supplier && n.supplier !== supplier.trim()) refuse(`${n.id} belongs to another supplier.`);
  if (n.cancelled || n.received_on) refuse(`${n.id} is ${n.cancelled ? "cancelled" : "received"} already.`);
  return n;
}

function receiveNotice(ds: Dataset, b: PortalActionBody): PortalOutcome {
  const n = openNotice(ds, b.notice, b.supplier), day = b.date || ds.settings.planning_start;
  if (!isDay(day)) refuse("A date is written 2026-01-31.");
  const came = new Map((b.lines ?? []).map((l) => [String(l.order ?? ""), l.qty]));
  for (const o of came.keys()) if (!n.lines.some((l) => l.order === o)) refuse(`${o} is not on ${n.id}.`);
  const groups = new Map<string, LineInput[]>();
  for (const l of n.lines) {
    const r = ds.receipts?.find((x) => x.id === l.order) ?? refuse(`${l.order} is no longer open. Receive the rest on Buying.`);
    const rawQty = came.has(l.order) ? came.get(l.order) : l.qty;
    const qty = rawQty == null ? l.qty : Number(rawQty);
    if (!Number.isFinite(qty) || qty < 0) refuse(`${l.order}: the quantity received must be a finite number of 0 or more.`);
    if (qty > EPS) groups.set(r.po ?? r.id, [...(groups.get(r.po ?? r.id) ?? []), { id: r.id, qty, batch: l.batch, expires_on: l.expires_on }]);
  }
  if (!groups.size) refuse(`Nothing on ${n.id} came. Cancel it instead.`);
  let next = ds;
  const said: string[] = [];
  for (const [po, ls] of groups) { const r = receiveLines(next, po, ls, day); next = r.dataset; said.push(r.message); }
  next = { ...next, shipping_notices: next.shipping_notices!.map((x) => (x.id === n.id ? { ...x, received_on: day } : x)) };
  return { dataset: next, patch: null, id: n.id, message: `${n.id} received on ${day}. ${said.join(" ")}` };
}

function cancelNotice(input: Dataset, b: PortalActionBody): PortalOutcome {
  const ds = structuredClone(input), n = openNotice(ds, b.notice, b.supplier);
  n.cancelled = true;
  for (const l of n.lines) {
    const r = ds.receipts?.find((x) => x.id === l.order);
    if (r) reconfirm(r, onTheWay(ds, r.id), { freed: { date: n.arrives_on, qty: l.qty } });
  }
  return { dataset: ds, patch: null, id: n.id, message: `${n.id} cancelled. Its goods are expected again on the last date confirmed for each line.` };
}

// ---------------------------------------------------------------- UBL 2.1 messages
interface Element { name: string; text: string; children: Element[] }
/** The elements of a message, names without their prefix. Messages come from outside: no document type, a size limit, linear-time scan. */
function readXml(xml: string): Element {
  if (xml.length > 2_000_000) refuse("The message is larger than 2 MB.");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) refuse("The message has a document type declaration, which is not read.");
  const plain = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
  const root: Element = { name: "", text: "", children: [] }, open = [root];
  const len = xml.length;
  let pos = 0;
  while (pos < len) {
    const at = open.at(-1)!;
    if (xml[pos] !== "<") {
      const lt = xml.indexOf("<", pos);
      const end = lt === -1 ? len : lt;
      at.text += plain(xml.slice(pos, end));
      pos = end;
      continue;
    }
    if (xml.startsWith("<!--", pos)) {
      const end = xml.indexOf("-->", pos + 4);
      if (end === -1) refuse("The message is not well-formed XML.");
      pos = end + 3;
      continue;
    }
    if (xml.startsWith("<?", pos)) {
      const end = xml.indexOf("?>", pos + 2);
      if (end === -1) refuse("The message is not well-formed XML.");
      pos = end + 2;
      continue;
    }
    if (xml.startsWith("<![CDATA[", pos)) {
      const end = xml.indexOf("]]>", pos + 9);
      if (end === -1) refuse("The message is not well-formed XML.");
      at.text += xml.slice(pos + 9, end);
      pos = end + 3;
      continue;
    }
    const gt = xml.indexOf(">", pos + 1);
    if (gt === -1) refuse("The message is not well-formed XML.");
    const inside = xml.slice(pos + 1, gt);
    if (inside.includes("<")) refuse("The message is not well-formed XML.");
    const closing = inside.startsWith("/");
    if (closing) {
      const m = /^(?:[\w.-]+:)?([\w.-]+)\s*$/.exec(inside.slice(1));
      if (!m || open.length < 2 || open.pop()!.name !== m[1]) refuse("The message is not well-formed XML.");
    } else {
      const trimmed = inside.trimEnd();
      const selfClose = trimmed.endsWith("/");
      const body = selfClose ? trimmed.slice(0, -1) : trimmed;
      const m = /^(?:[\w.-]+:)?([\w.-]+)(?:$|\s)/.exec(body);
      if (!m) return refuse("The message is not well-formed XML.");
      const e: Element = { name: m[1], text: "", children: [] };
      at.children.push(e);
      if (!selfClose) open.push(e);
    }
    pos = gt + 1;
  }
  if (open.length !== 1 || root.children.length !== 1) refuse("The message is not well-formed XML.");
  return root.children[0];
}
const all = (e: Element | undefined, path: string): Element[] => path.split("/").reduce<Element[]>((at, name) => at.flatMap((x) => x.children.filter((c) => c.name === name)), e ? [e] : []);
const textAt = (e: Element | undefined, ...paths: string[]) => paths.map((p) => all(e, p)[0]?.text.trim()).find(Boolean) ?? "";
const qtyAt = (s: string, line: string) => (s === "" ? null : Number.isFinite(Number(s)) && Number(s) >= 0 ? Number(s) : refuse(`${line}: “${s}” is not a quantity.`));
const dayAt = (s: string, line: string) => (s === "" ? null : isDay(s) ? s : refuse(`${line}: “${s}” is not a date.`));

/** An OrderResponse (each line accepted, changed or rejected) or a DespatchAdvice, taken as the portal would. */
function message(ds: Dataset, b: PortalActionBody): PortalOutcome {
  const root = readXml((b.xml ?? "").trim() || refuse("Paste the OrderResponse or DespatchAdvice."));
  const reference = textAt(root, "ID");
  const ownerOf = (line: string) => { const r = ds.receipts?.find((x) => x.id === line); return r ? supplierOf(ds, r) : ""; };
  if (root.name === "OrderResponse") {
    const lines = all(root, "OrderLine").map((o): LineInput => {
      const item = all(o, "LineItem")[0], order = textAt(o, "OrderLineReference/LineID") || textAt(item, "ID");
      if (textAt(item, "LineStatusCode") === "7") return { order, qty: 0 };
      return { order, qty: qtyAt(textAt(item, "Quantity"), order), date: dayAt(textAt(item, "Delivery/PromisedDeliveryPeriod/EndDate", "Delivery/ActualDeliveryDate"), order) };
    });
    const po = textAt(root, "OrderReference/ID");
    if (!lines.length) {
      const code = textAt(root, "OrderResponseCode");
      if (code && code !== "RE" && code !== "AP") refuse(`The response changes order ${po} but names no lines.`);
      for (const r of ds.receipts ?? []) if (r.po && r.po === po) lines.push(code === "RE" ? { order: r.id, qty: 0 } : { order: r.id });
    }
    if (!lines.length) refuse(`The response is for order ${po || "(none)"}, which has no open lines here.`);
    return respond(ds, b.supplier || ownerOf(String(lines[0].order)), lines, reference);
  }
  if (root.name === "DespatchAdvice") {
    const lines = all(root, "DespatchLine").map((l): LineInput => {
      const order = textAt(l, "OrderLineReference/LineID"), lot = all(l, "Item/ItemInstance/LotIdentification")[0];
      return { order, qty: qtyAt(textAt(l, "DeliveredQuantity"), order), batch: textAt(lot, "LotNumberID") || null, expires_on: dayAt(textAt(lot, "ExpiryDate"), order) };
    });
    if (!lines.length) refuse("The despatch advice has no lines.");
    return dispatch(ds, b.supplier || ownerOf(String(lines[0].order)), { action: "dispatch", lines, reference, source: "message", note: textAt(root, "Note"),
      shipped_on: dayAt(textAt(root, "Shipment/Delivery/Despatch/ActualDespatchDate", "IssueDate"), "Despatch"),
      arrives_on: dayAt(textAt(root, "Shipment/Delivery/EstimatedDeliveryPeriod/EndDate", "Shipment/Delivery/RequestedDeliveryPeriod/EndDate"), "Arrival") });
  }
  return refuse(`The message is a ${root.name}, not an OrderResponse or a DespatchAdvice.`);
}

export function applyPortalAction(ds: Dataset, b: PortalActionBody): PortalOutcome {
  const supplier = String(b.supplier ?? "").trim();
  switch (b.action) {
    case "respond": return respond(ds, supplier || refuse("Say which supplier answers."), b.lines ?? [], String(b.reference ?? "").slice(0, 64));
    case "dispatch": return dispatch(ds, supplier || refuse("Say which supplier ships."), b);
    case "receive_notice": return receiveNotice(ds, b);
    case "cancel_notice": return cancelNotice(ds, b);
    case "message": return message(ds, b);
    default: return refuse(`This server cannot do '${String(b.action)}'. Nothing was changed.`);
  }
}

export function generateUblOrderXml(ds: Dataset, poId: string, expectedSupplier?: string): string {
  const po = (ds.purchase_orders ?? []).find((p) => p.id === poId);
  const lines = expectedSupplier ? linesOf(ds, expectedSupplier).filter((r) => r.po === poId).map((r) => asTheyHaveIt(ds, r)) : (ds.receipts ?? []).filter((r) => r.kind === "purchase" && (r.po === poId || r.id === poId));
  if (!po && !lines.length) throw new Refused(`There is no purchase order ${poId}.`, 404);
  if (expectedSupplier) {
    if (!po || po.supplier !== expectedSupplier || !(po.sent_on || po.sent_before)) throw new Refused(`There is no purchase order ${poId}.`, 404);
  }

  const locById = new Map((ds.locations ?? []).map((l) => [l.id, l]));
  const prodById = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const cur = po?.currency || ds.settings?.currency || "INR";
  const round = moneyRounder(cur), digits = currencyDigits(cur);
  const issueDate = po?.order_date || ds.settings?.planning_start || new Date().toISOString().slice(0, 10);
  const supId = po?.supplier || (lines[0] ? supplierOf(ds, lines[0]) : "") || "SUPPLIER";
  const supName = locById.get(supId)?.name || supId;
  const buyerName = ds.settings?.company_name || "Buyer Company";

  let totalAmount = 0, unpriced = false;
  const lineXml = lines
    .map((r) => {
      const prod = prodById.get(r.product);
      const qtyVal = r.ordered_qty ?? r.qty;
      // an order without an agreed price goes out without one
      const lineExt = r.price == null ? null : round(qtyVal * r.price);
      if (lineExt === null) unpriced = true;
      else totalAmount = round(totalAmount + lineExt);
      return `  <cac:OrderLine>
    <cac:LineItem>
      <cbc:ID>${escXml(r.id)}</cbc:ID>
      <cbc:Quantity unitCode="${escXml(prod?.base_uom || "EA")}">${qtyVal}</cbc:Quantity>${lineExt === null ? "" : `
      <cbc:LineExtensionAmount currencyID="${escXml(cur)}">${lineExt.toFixed(digits)}</cbc:LineExtensionAmount>`}
      <cac:Delivery>
        <cac:RequestedDeliveryPeriod>
          <cbc:EndDate>${escXml(r.due_date)}</cbc:EndDate>
        </cac:RequestedDeliveryPeriod>
      </cac:Delivery>${r.price == null ? "" : `
      <cac:Price>
        <cbc:PriceAmount currencyID="${escXml(cur)}">${r.price}</cbc:PriceAmount>
      </cac:Price>`}
      <cac:Item>
        <cbc:Name>${escXml(prod?.name || r.product)}</cbc:Name>
        <cac:BuyersItemIdentification><cbc:ID>${escXml(r.product)}</cbc:ID></cac:BuyersItemIdentification>
      </cac:Item>
    </cac:LineItem>
  </cac:OrderLine>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<Order xmlns="urn:oasis:names:specification:ubl:schema:xsd:Order-2"
       xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
       xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>urn:fdc:peppol.eu:poacc:trns:order:3</cbc:CustomizationID>
  <cbc:ProfileID>urn:fdc:peppol.eu:poacc:bis:ordering:3</cbc:ProfileID>
  <cbc:ID>${escXml(poId)}</cbc:ID>
  <cbc:IssueDate>${escXml(issueDate)}</cbc:IssueDate>
  <cbc:DocumentCurrencyCode>${escXml(cur)}</cbc:DocumentCurrencyCode>
  <cac:BuyerCustomerParty>
    <cac:Party>
      <cac:PartyName><cbc:Name>${escXml(buyerName)}</cbc:Name></cac:PartyName>
    </cac:Party>
  </cac:BuyerCustomerParty>
  <cac:SellerSupplierParty>
    <cac:Party>
      <cac:PartyIdentification><cbc:ID>${escXml(supId)}</cbc:ID></cac:PartyIdentification>
      <cac:PartyName><cbc:Name>${escXml(supName)}</cbc:Name></cac:PartyName>
    </cac:Party>
  </cac:SellerSupplierParty>
${unpriced ? "" : `  <cac:AnticipatedMonetaryTotal>
    <cbc:PayableAmount currencyID="${escXml(cur)}">${totalAmount.toFixed(digits)}</cbc:PayableAmount>
  </cac:AnticipatedMonetaryTotal>
`}${lineXml}
</Order>
`;
}
