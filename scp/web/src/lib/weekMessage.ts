/** The week's figures (server/engine/weekBrief.ts) as a message people read on a phone. Plain text: it is sent from the
 *  planner's own WhatsApp or e-mail. */
import type { WeekBrief } from "../../../../server/engine/weekBrief.ts";
import type { Dataset } from "../../../../server/types.ts";
import { dayName, money, pct, qty } from "./format.ts";

/** A link that opens WhatsApp or the mail program breaks off somewhere past 2,000 characters in some of them. */
const LINK_MAX = 1900;
const plain = (s: string) => s.replace(/[\s*_~`]+/g, " ").trim();
const many = (n: number, one: string, more = `${one}s`) => `${qty(n)} ${n === 1 ? one : more}`;

export interface WeekMessage { subject: string; text: string; /** Lines left out to keep it short. */ left_out: number }

function written(b: WeekBrief, ds: Dataset, lines: number): WeekMessage {
  const year = Number(b.as_of.slice(0, 4)), day = (d: string) => dayName(d, year);
  const places = new Map((ds.locations ?? []).map((l) => [l.id, plain(l.name || l.id)])), goods = new Map((ds.products ?? []).map((p) => [p.id, p]));
  const at = (id: string) => places.get(id) ?? plain(id), item = (id: string) => plain(goods.get(id)?.name || id);
  const amount = (n: number, id: string) => { const u = goods.get(id)?.base_uom; return u && u !== "EA" ? `${qty(n)} ${u}` : qty(n); };
  const out: string[] = [], fine: string[] = [];
  let left_out = 0;
  const part = (title: string, rows: string[], one: string, more = `${one}s`) => {
    const shown = rows.slice(0, lines), rest = rows.length - shown.length;
    left_out += rest;
    out.push("", `*${title}*`, ...shown.map((r) => `• ${r}`), ...(rest ? [`and ${qty(rest)} more ${rest === 1 ? one : more}`] : []));
  };

  const { buy } = b;
  if (buy.orders) part(`Buy now: ${many(buy.orders, "order")}${buy.value > 0 ? `, ${money(buy.value, b.currency)}` : ""}${buy.unpriced && buy.value > 0 ? ` plus ${qty(buy.unpriced)} without a price` : ""}`,
    buy.rows.map((r) => `${amount(r.qty, r.product)} ${item(r.product)}${r.supplier ? ` from ${at(r.supplier)}` : ""}${r.orders > 1 ? ` in ${qty(r.orders)} orders` : ""}, ${r.late ? "already late, order today" : `${r.orders > 1 ? "the first" : "order"} by ${day(r.order_by)}`}`), "item");
  else fine.push("nothing to buy");

  if (b.suppliers_late.length) part(`Late from suppliers: ${qty(b.suppliers_late.length)}`,
    b.suppliers_late.map((r) => `${amount(r.qty, r.product)} ${item(r.product)}${r.supplier ? ` from ${at(r.supplier)}` : ""} (${r.order}), due ${day(r.due)}, ${r.now ? `now ${day(r.now)}` : "no new date"}`), "delivery", "deliveries");
  else fine.push("no supplier is late");

  if (b.customers_late.length) part(`Customer orders that will be late: ${qty(b.customers_late.length)} of ${qty(b.customer_orders)}`,
    b.customers_late.map((r) => `${r.order}: ${amount(r.qty, r.product)} ${item(r.product)} for ${at(r.customer)}, wanted ${day(r.wanted)}, ${r.now === null ? "no date yet" : `${r.unconfirmed > 0 ? "part of it" : "complete"} ${day(r.now)}${r.unconfirmed > 0 ? ", the rest has no date yet" : ""}`}`), "order");
  else if (b.customer_orders) fine.push("every customer order can be on time");

  const late = Math.round(b.demand.late);
  if (late >= 1) out.push("", `*Demand that may come late or short*: ${qty(late)} of ${qty(b.demand.qty)} units, orders and forecast together`);

  if (b.running_out.length) part(`Runs out before more comes: ${qty(b.running_out.length)}`,
    b.running_out.map((r) => `${item(r.product)} at ${at(r.location)}: ${r.stock <= 0 ? "none left" : r.days_left === 0 ? "less than a day left" : `gone on ${day(r.runs_out_on)}`}, ${r.next_in === null ? "nothing on order yet" : r.next_in.late ? `next delivery was due ${day(r.next_in.date)}` : `next ${qty(r.next_in.qty)} on ${day(r.next_in.date)}`}`), "product");

  if (b.sold) {
    const s = b.sold, off = s.forecast ? s.qty / s.forecast - 1 : null, big = (l: { product: string; change: number }[]) => l.slice(0, 2).map((r) => `${item(r.product)} ${r.change > 0 ? "+" : "-"}${pct(Math.abs(r.change), 0)}`).join(", ");
    out.push("", `*Sold ${s.week_over ? "last week" : "this week so far"}* (${day(s.from)} to ${day(s.to)})`,
      `${qty(s.qty)} units${off === null ? "" : `, ${Math.abs(off) < 0.005 ? "as forecast" : `${pct(Math.abs(off), 0)} ${off > 0 ? "more" : "less"} than forecast`}`}`,
      ...(s.faster.length ? [`Selling faster: ${big(s.faster)}`] : []), ...(s.slower.length ? [`Selling slower: ${big(s.slower)}`] : []));
  }
  if (b.overdue.invoices) out.push("", `*To collect*: ${money(b.overdue.amount, b.currency)} overdue on ${many(b.overdue.invoices, "invoice")}`);

  const name = plain(b.company) || "Our company", title = `${name}: week of ${day(b.as_of)}`;
  if (fine.length) { const s = fine.join(", "); out.push("", `${s[0].toUpperCase()}${s.slice(1)}.`); }
  return { subject: title, text: [`*${title}*`, ...out].join("\n"), left_out };
}

/** As many lines of each part as fit in a link, five at most. */
export function weekMessage(b: WeekBrief, ds: Dataset): WeekMessage {
  for (let lines = 5; ; lines--) {
    const m = written(b, ds, lines);
    if (lines === 1 || (whatsappLink(m.text).length < LINK_MAX && mailLink(m.subject, m.text).length < LINK_MAX)) return m;
  }
}

/** E-mail shows WhatsApp's stars as stars, so they are left out there. */
export const forMail = (text: string) => text.replace(/^\*(.+?)\*/gm, "$1");
export const whatsappLink = (text: string) => `https://wa.me/?text=${encodeURIComponent(text)}`;
export const mailLink = (subject: string, text: string) => `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(forMail(text).replace(/\n/g, "\r\n"))}`;
