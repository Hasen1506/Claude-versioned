// The supply plan's exceptions, grouped into situations a person can act on: what is happening, why, and what
// can be done, in plain words and one date style. The engine's own messages stay available for analysts.
import type { Dataset, PlanException, PlanResult } from "../api/types";
import { addDays, firmCandidates } from "./firm";
import { dayName, plural, qty, wholeParts } from "./format";
import { href } from "./router";

export interface SituationItem { label: string; detail?: string; to?: string }
export interface Situation {
  code: string;
  severity: "error" | "warning" | "info";
  title: string;
  why: string;
  items: SituationItem[];
  actions: { label: string; to: string }[];
}

const KIND: Record<string, [string, string]> = {
  make: ["production run", "production runs"], buy: ["purchase", "purchases"], transfer: ["shipment", "shipments"],
};
const iso = (m: string, re: RegExp) => m.match(re)?.[1] ?? null;
const n = (v: number | null | undefined) => qty(Math.round(v ?? 0));

/** The earliest date anything started today could reach demand, from the engine's DEMAND_AT_RISK message. */
export const earliestArrival = (e: PlanException) => iso(e.message, /available (\d{4}-\d{2}-\d{2}) at the earliest/);

export function situations(plan: PlanResult, ds: Dataset): Situation[] {
  const year = new Date(ds.settings.planning_start + "T00:00:00").getFullYear();
  const d = (x: string | null | undefined) => dayName(x, year);
  const loc = Object.fromEntries((ds.locations ?? []).map((l) => [l.id, l.name])) as Record<string, string>;
  const prod = Object.fromEntries((ds.products ?? []).map((p) => [p.id, p.name])) as Record<string, string>;
  const res = Object.fromEntries((ds.resources ?? []).map((r) => [r.id, r.name || r.id])) as Record<string, string>;
  const where = (e: PlanException) => `${prod[e.product ?? ""] ?? e.product ?? ""} at ${loc[e.location ?? ""] ?? e.location ?? ""}`;
  const node = (e: PlanException) => (e.location && e.product ? href("plan", "node", e.location, e.product) : undefined);
  const orders = new Map(plan.orders.map((o) => [o.id, o]));
  const by = new Map<string, PlanException[]>();
  plan.exceptions.forEach((e) => by.set(e.code, [...(by.get(e.code) ?? []), e]));
  const out: Situation[] = [];
  const sum = (l: PlanException[]) => l.reduce((a, e) => a + (e.qty ?? 0), 0);
  const first = (l: PlanException[]) => l.map((e) => e.date).filter((x): x is string => !!x).sort()[0];

  for (const [code, list] of by) {
    const sev = list.some((e) => e.severity === "error") ? "error" : list.some((e) => e.severity === "warning") ? "warning" : "info";
    const l = [...list].sort((a, b) => (b.qty ?? 0) - (a.qty ?? 0));
    let s: Omit<Situation, "code" | "severity"> | null = null;
    switch (code) {
      case "DEMAND_AT_RISK": {
        const early = l.map(earliestArrival).filter((x): x is string => !!x).sort()[0];
        const whole = wholeParts(l.map((e) => e.qty ?? 0), sum(l));
        s = {
          title: `${n(sum(l))} units of demand will arrive late or short, from ${d(first(l))}`,
          why: early
            ? `Nothing started today can reach these customers before ${d(early)}, so demand due earlier needs stock that is already there or on its way.`
            : "Supply can't be planned in time for this demand with the current sources, lead times and capacity.",
          items: l.map((e, i) => ({ label: `${qty(whole[i])} ${where(e)}`, detail: e.date !== first(l) ? `from ${d(e.date)}` : undefined, to: node(e) })),
          actions: [{ label: "See what's promised to customers", to: href("promise") }],
        };
        break;
      }
      case "START_IN_PAST": {
        s = {
          title: `${plural(l.length, "order")} should already have started`,
          why: "To be there in time they would have had to start before today. The plan starts each as soon as it can, and it lands as late as shown.",
          items: l.map((e) => {
            const o = e.order_id ? orders.get(e.order_id) : undefined;
            const late = e.message.match(/\((\d+) d after need\)/)?.[1];
            return { label: `${e.order_id}: ${o ? KIND[o.kind]?.[0] ?? o.kind : ""} of ${n(o?.qty ?? e.qty)} ${prod[e.product ?? ""] ?? e.product} to ${loc[e.location ?? ""] ?? e.location}`,
              detail: late ? `${plural(+late, "day")} late` : undefined, to: e.order_id ? href("plan", "orders", e.order_id) : undefined };
          }),
          actions: [{ label: "Show all orders", to: href("plan", "orders") }],
        };
        break;
      }
      case "FENCE_SHIFT":
        s = {
          title: `${plural(l.length, "order")} moved out of the freeze window`,
          why: `Inside the planning time fence the plan doesn't add orders, so the shop floor keeps a stable plan. These were moved to the fence's end${iso(l[0].message, /fence end (\d{4}-\d{2}-\d{2})/) ? `, ${d(iso(l[0].message, /fence end (\d{4}-\d{2}-\d{2})/))}` : ""}.`,
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)}`, detail: `needed ${d(e.date)}`, to: e.order_id ? href("plan", "orders", e.order_id) : undefined })),
          actions: [{ label: "Change the time fence (planning policies)", to: href("data", "location_products") }],
        };
        break;
      case "FENCE_SHORTAGE":
        s = {
          title: `${plural(l.length, "product")} short inside the freeze window`,
          why: "Their firming type says the plan adds no orders inside the planning time fence, so the shortage stays until the fence ends. Firm an order by hand, or bring a firm order in, if it can't wait.",
          items: l.map((e) => ({ label: `${n(e.qty)} ${where(e)}`, detail: `short from ${d(e.date)}`, to: node(e) })),
          actions: [{ label: "Change the firming type (planning policies)", to: href("data", "location_products") }],
        };
        break;
      case "ORDER_STOCK_LEFT":
        s = {
          title: `${plural(l.length, "product")} held for an order that no longer needs it`,
          why: "Stock or a firm order was made or bought for one sales order, and that order now needs less (or nothing). No other order may use it while it is held: move it to free stock, or change or cancel the firm order it came on.",
          items: l.map((e) => ({ label: `${n(e.qty)} ${where(e)}`, detail: e.message.split(":")[0], to: node(e) })),
          actions: [{ label: "See the stock (Stock & actuals)", to: href("execution") }],
        };
        break;
      case "BUFFER_RED":
        s = {
          title: `${plural(l.length, "buffer")} in the red`,
          why: "Stock on hand plus what is on order, less what is due now and the big orders coming within the lead time, is down in the red zone: the buffer's safety. The plan orders back up to the top of green today; release that order now and ask the suppliers already delivering to hurry.",
          items: l.map((e) => ({ label: `${where(e)}`, detail: `order ${n(e.qty)} today${e.order_id ? ` (${e.order_id})` : ""}`, to: node(e) })),
          actions: [{ label: "See the buffers (Supply → Buffers → DDMRP buffers)", to: href("inventory", "ddmrp") }],
        };
        break;
      case "BUFFER_YELLOW":
        s = {
          title: `${plural(l.length, "buffer")} to reorder today`,
          why: "Stock on hand plus what is on order, less what is due now, has come down into the yellow zone, so the buffer is reordered today, back up to the top of green. This is the normal order signal, not a shortage.",
          items: l.map((e) => ({ label: `${where(e)}`, detail: `order ${n(e.qty)} today${e.order_id ? ` (${e.order_id})` : ""}`, to: node(e) })),
          actions: [{ label: "See the buffers (Supply → Buffers → DDMRP buffers)", to: href("inventory", "ddmrp") }],
        };
        break;
      case "RESCHEDULE_IN":
        s = {
          title: `${plural(l.length, "incoming order")} should arrive sooner`,
          why: "Each is due after the date it's needed. The plan counts on it there instead of ordering again, because a new order couldn't arrive any earlier or the order is due within the rescheduling horizon. Ask the supplier or carrier to expedite.",
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)}`, detail: `needed ${d(e.date)}`, to: node(e) })),
          actions: [{ label: "See incoming orders", to: href("data", "receipts") }],
        };
        break;
      case "RESCHEDULE_OUT":
        s = {
          title: `${plural(l.length, "incoming order")} could arrive later`,
          why: "Each arrives well before anything needs it, so the stock just waits. Ask the supplier or carrier to deliver later, or move the production order back.",
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)}`, detail: `first needed ${d(e.date)}`, to: node(e) })),
          actions: [{ label: "See incoming orders", to: href("data", "receipts") }],
        };
        break;
      case "RECEIPT_NOT_NEEDED":
        s = {
          title: `${plural(l.length, "incoming order")} not needed in the horizon`,
          why: "Nothing in the plan needs them before the planning horizon ends. Cancel or push them out; if a new order covers the same need sooner, ask for this one sooner instead, or give the product a rescheduling horizon so the plan counts on it first.",
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)}`, detail: `arrives ${d(e.date)}`, to: node(e) })),
          actions: [{ label: "See incoming orders", to: href("data", "receipts") }],
        };
        break;
      case "FIRM_PARTS_LATE":
        s = {
          title: `${plural(l.length, "firm order")} whose parts come too late`,
          why: "What these runs and transfers need is not there in time for their dates. A run makes what the parts that are there allow on its day when somebody waits for it, and the rest when the others have come. The plan shows them, and what depends on them, as late as they will be. Bring the parts in sooner, or give the order a later date.",
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)}`, detail: e.message.slice(`${e.order_id}: `.length).replace(/\. It is (?:planned for|not planned to be done).*$/, ""), to: node(e) })),
          actions: [{ label: "See incoming orders", to: href("data", "receipts") }],
        };
        break;
      case "PARTS_LATE":
        s = {
          title: `${plural(l.length, "planned order")} whose parts come too late`,
          why: "They start when the last of their parts is there, and are late by that. Bring the part named in sooner, find another supplier for it, or give the customer the later date.",
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)}`, detail: e.message.slice(`${e.order_id}: `.length), to: e.order_id ? href("plan", "orders", e.order_id) : node(e) })),
          actions: [{ label: "See the planned orders", to: href("plan", "orders") }],
        };
        break;
      case "SCHEDULE_LATE":
        s = {
          title: `${plural(l.length, "production order")} the shop floor schedule finishes late`,
          why: "These orders carry the schedule's dates. The schedule already puts them as early as the machines and parts allow, so the plan counts them where they're needed and shows the delay instead of adding another order.",
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)}`, detail: `needed ${d(e.date)}${iso(e.message, /for (\d{4}-\d{2}-\d{2})/) ? `, ready ${d(iso(e.message, /for (\d{4}-\d{2}-\d{2})/))}` : ""}`, to: node(e) })),
          actions: [{ label: "Open the shop floor schedule", to: href("schedule", "orders") }],
        };
        break;
      case "CAPACITY_EARLIER":
        s = {
          title: `${plural(l.length, "production run")} start earlier to fit the machines`,
          why: "Their machines are full on the days they'd normally run, so they start earlier and the goods wait in stock.",
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)}`, detail: `needed ${d(e.date)}`, to: e.order_id ? href("plan", "orders", e.order_id) : undefined })),
          actions: [{ label: "See the load day by day", to: href("capacity") }],
        };
        break;
      case "CAPACITY_LATE":
        s = {
          title: `${plural(l.length, "production run")} only fit the machines later`,
          why: "The machines have no room early enough, even starting today, so these finish later than they're needed. Add a shift or overtime, use another machine, or promise the later date.",
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)}`, detail: `needed ${d(e.date)}`, to: e.order_id ? href("plan", "orders", e.order_id) : undefined })),
          actions: [{ label: "See the load day by day", to: href("capacity") }],
        };
        break;
      case "ALTERNATIVE_MACHINE":
        s = {
          title: `${plural(l.length, "step")} moved to an alternative machine`,
          why: "Their own machine is full on those days, and the routing allows another one.",
          items: l.map((e) => ({ label: `${e.order_id}: ${where(e)}`, detail: `on ${res[e.resource ?? ""] ?? e.resource}`, to: e.order_id ? href("plan", "orders", e.order_id) : undefined })),
          actions: [{ label: "See the load day by day", to: href("capacity") }],
        };
        break;
      case "NO_VALID_SOURCE":
        s = {
          title: `${plural(l.length, "product and place", "products and places")} can't be supplied at all`,
          why: "No production source, purchasing source or transport lane is valid on the date it's needed. Add one, or extend an existing one's dates.",
          items: l.map((e) => ({ label: `${n(e.qty)} ${where(e)}`, detail: `from ${d(e.date)}`, to: node(e) })),
          actions: [{ label: "Open the data check", to: href("readiness") }],
        };
        break;
      case "STOCKOUT": {
        const parts = l.filter((e) => (ds.products ?? []).find((p) => p.id === e.product)?.type !== "FG");
        s = {
          title: `Stock runs out at ${plural(l.length, "product and place", "products and places")}`,
          why: `More is needed than is on hand or can arrive in time, so projected stock goes below zero.${parts.length
            ? " For a part, production that needs it can't start as planned until it arrives." : ""}`,
          items: l.map((e) => ({ label: where(e), detail: `from ${d(e.date)}, up to ${n(e.qty)} short`, to: node(e) })),
          actions: [],
        };
        break;
      }
      case "BELOW_SAFETY_STOCK":
        s = {
          title: `Stock drops below safety stock at ${plural(l.length, "place")}`,
          why: "Safety stock is the cushion against surprises. The plan couldn't keep it here, usually because supply can't arrive any sooner.",
          items: l.map((e) => ({ label: where(e), detail: `from ${d(e.date)}, up to ${n(e.qty)} short`, to: node(e) })),
          actions: [],
        };
        break;
      case "EXCESS_STOCK":
        s = {
          title: `Stock goes above its maximum at ${plural(l.length, "place")}`,
          why: "Lot sizes or minimum order quantities bring in more than the maximum stock set for these items.",
          items: l.map((e) => ({ label: where(e), detail: `from ${d(e.date)}, up to ${n(e.qty)} over`, to: node(e) })),
          actions: [{ label: "Planning policies", to: href("data", "location_products") }],
        };
        break;
      case "SHELF_LIFE_RISK":
        s = {
          title: `${plural(l.length, "item")} may expire before they're used`,
          why: "At times the stock would last longer than the product's shelf life.",
          items: l.map((e) => ({ label: where(e), detail: e.message.replace(/^Up to /, "up to "), to: node(e) })),
          actions: [],
        };
        break;
      case "CAPACITY_OVERLOAD":
        s = {
          title: `${plural(l.length, "machine or line", "machines or lines")} asked for more hours than ${l.length === 1 ? "it has" : "they have"}`,
          why: sev === "error" ? "The runs do not all fit in the weeks they are wanted. What doesn't fit is done earlier or later, and the plan's dates already say so." : "This machine is not limited by its hours, so nothing is moved; in practice the work would slip.",
          items: l.map((e) => ({ label: res[e.resource ?? ""] ?? e.resource ?? "", detail: `from ${d(e.date)}, up to ${qty(e.qty)} h too many`, to: e.resource ? href("capacity", e.resource) : undefined })),
          actions: [{ label: "See the weekly load", to: href("capacity") }, { label: "Balance capacity month by month", to: href("sop") }],
        };
        break;
      case "CAPACITY_OVERTIME":
        s = {
          title: `${plural(l.length, "machine or line", "machines or lines")} ${l.length === 1 ? "needs" : "need"} overtime`,
          why: "The shifts aren't enough for what is wanted, but the overtime you allow covers it.",
          items: l.map((e) => ({ label: res[e.resource ?? ""] ?? e.resource ?? "", detail: `from ${d(e.date)}`, to: e.resource ? href("capacity", e.resource) : undefined })),
          actions: [],
        };
        break;
      case "SUPPLIER_CAPACITY":
        s = {
          title: `Suppliers asked for more than they can deliver, ${plural(l.length, "time")}`,
          why: "The plan orders more in a week than the supplier's weekly capacity.",
          items: l.map((e) => ({ label: `${where(e)}`, detail: `week of ${d(e.date)}, ${n(e.qty)} over`, to: node(e) })),
          actions: [{ label: "Purchasing sources", to: href("data", "purchasing_sources") }],
        };
        break;
      case "LANE_CAPACITY":
        s = {
          title: `Transport lanes over capacity, ${plural(l.length, "time")}`,
          why: "More is shipped in a week than the lane can carry.",
          items: l.map((e) => ({ label: e.message.split(":")[0], detail: `week of ${d(e.date)}, ${n(e.qty)} over` })),
          actions: [{ label: "Transport lanes", to: href("data", "lanes") }],
        };
        break;
      case "OVERTIME_PLANNED":
        s = {
          title: `${plural(l.length, "production run")} kept on their day with overtime`,
          why: "These runs would be late in the shift hours, even on an alternative machine, so they use the machines' overtime, at its cost.",
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)}`, detail: e.message.split(" fits with ")[1], to: e.order_id ? href("plan", "orders", e.order_id) : undefined })),
          actions: [{ label: "See the load day by day", to: href("capacity") }],
        };
        break;
      case "SUPPLY_SPLIT":
        s = {
          title: `${plural(l.length, "need")} split over suppliers, lanes or weeks to stay within weekly limits`,
          why: "More was needed in a week than the supplier can make or the lane can carry; the rest goes to another source, else arrives a week or more early.",
          items: l.map((e) => ({ label: `${n(e.qty)} ${where(e)}`, detail: e.message.split(": split into ")[1], to: node(e) })),
          actions: [{ label: "Purchasing sources", to: href("data", "purchasing_sources") }],
        };
        break;
      case "FOLLOW_UP":
        s = {
          title: `${plural(l.length, "discontinued item")} handing over to a follow-up`,
          why: "Once the discontinued item's stock is used up, what is still needed is planned on its follow-up product.",
          items: l.map((e) => ({ label: where(e), detail: e.message.split(": ")[1], to: node(e) })),
          actions: [],
        };
        break;
      case "EOQ_FALLBACK":
        s = {
          title: `${plural(l.length, "item")} order exactly what's needed instead of an economic lot`,
          why: "An economic order quantity needs an ordering cost, a unit value and demand; one of them is missing, so the plan orders lot for lot.",
          items: l.map((e) => ({ label: where(e), to: node(e) })),
          actions: [{ label: "Planning policies", to: href("data", "location_products") }],
        };
        break;
      case "PO_CONFIRMED_LATE": {
        s = {
          title: `${plural(l.length, "purchase order line")} confirmed later than asked`,
          why: "The supplier confirmed a delivery date after the one on the order. The plan now expects the goods on the confirmed date, so anything that needs them sooner may be late.",
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)}`,
            detail: `now ${d(iso(e.message, /confirmed (\d{4}-\d{2}-\d{2})/))}, asked ${d(iso(e.message, /requested (\d{4}-\d{2}-\d{2})/))}`, to: node(e) })),
          actions: [{ label: "Open the purchase orders", to: href("buying", "orders") }],
        };
        break;
      }
      case "PO_CONFIRMED_SHORT": {
        s = {
          title: `${plural(l.length, "purchase order line")} confirmed for less than ordered`,
          why: "The supplier can deliver only part of the order. The plan counts what they confirmed and buys the rest again; order it elsewhere, or reduce the line so it matches.",
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)} not confirmed`, to: node(e) })),
          actions: [{ label: "Open the purchase orders", to: href("buying", "orders") }, { label: "See what to order", to: href("buying") }],
        };
        break;
      }
      case "PO_NOT_CONFIRMED": {
        s = {
          title: `${plural(l.length, "purchase order line")} not confirmed by the supplier`,
          why: "These suppliers confirm their orders and haven't answered in the time they usually take. The plan still expects the goods as ordered; chase the supplier for a date.",
          items: l.map((e) => ({ label: `${e.order_id}: ${n(e.qty)} ${where(e)}`, detail: `due ${d(e.date)}`, to: node(e) })),
          actions: [{ label: "Open the purchase orders", to: href("buying", "orders") }],
        };
        break;
      }
      default:
        s = { title: `${codeLabel(code)} (${list.length})`, why: "", items: l.map((e) => ({ label: e.message, to: node(e) })), actions: [] };
    }
    out.push({ code, severity: sev, ...s });
  }
  // Work that is due even when nothing is wrong: the purchases to place this week (the same rule as Buying: an order
  // date within 7 days of the plan's start) and the orders close enough to confirm.
  const week = addDays(ds.settings.planning_start, 7);
  const buys = plan.orders.filter((o) => o.kind === "buy" && o.start_date < week);
  if (buys.length) {
    const past = buys.filter((o) => o.start_in_past).length;
    out.push({ code: "BUY_THIS_WEEK", severity: "warning", title: `${plural(buys.length, "purchase")} to order this week`,
      why: past ? `${past === buys.length ? "All" : past} of them should already have been ordered, so they will arrive late.` : "Ordered this week, they arrive in time.",
      items: buys.map((o) => ({ label: `${n(o.qty)} ${prod[o.product] ?? o.product} at ${loc[o.location] ?? o.location}`, detail: `order by ${d(o.wanted_start ?? o.start_date)}`, to: href("plan", "orders", o.id) })),
      actions: [{ label: "Create the purchase orders", to: href("buying") }] });
  }
  const firm = firmCandidates(ds, plan.orders);
  if (firm.length) out.push({ code: "CONFIRM_ORDERS", severity: "info", title: `${plural(firm.length, "planned order")} close enough to confirm`,
    why: "A confirmed order keeps its quantity and date when the plan is calculated again.", items: [],
    actions: [{ label: "Review and confirm them", to: href("plan", "firm") }] });
  const rank = { error: 0, warning: 1, info: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

/** A short plain name for an exception code from any page (the code itself stays visible for analysts). */
const CODE_LABEL: Record<string, string> = {
  DEMAND_AT_RISK: "Demand late or short", START_IN_PAST: "Should already have started", FENCE_SHIFT: "Moved out of the freeze window", FENCE_SHORTAGE: "Short inside the freeze window",
  ORDER_STOCK_LEFT: "Held for an order that no longer needs it", BUFFER_RED: "Buffer in the red", BUFFER_YELLOW: "Buffer to reorder today",
  RESCHEDULE_IN: "Incoming order needed sooner", RESCHEDULE_OUT: "Incoming order could come later", RECEIPT_NOT_NEEDED: "Incoming order not needed", NO_VALID_SOURCE: "No way to supply", BELOW_SAFETY_STOCK: "Below safety stock",
  EXCESS_STOCK: "Above maximum stock", SHELF_LIFE_RISK: "May expire", CAPACITY_OVERLOAD: "Too few machine hours",
  CAPACITY_OVERTIME: "Overtime needed", SUPPLIER_CAPACITY: "Supplier over capacity", LANE_CAPACITY: "Lane over capacity",
  EOQ_FALLBACK: "No economic lot size", STOCKOUT: "Stock runs out", SCHEDULE_LATE: "Scheduled to finish late", FIRM_PARTS_LATE: "Parts come too late", PARTS_LATE: "Waits for its parts",
  CAPACITY_EARLIER: "Started earlier to fit", CAPACITY_LATE: "Only fits later", ALTERNATIVE_MACHINE: "On an alternative machine",
  PO_CONFIRMED_LATE: "Supplier confirmed late", PO_CONFIRMED_SHORT: "Supplier confirmed less", PO_NOT_CONFIRMED: "Not confirmed by the supplier",
  RECEIPT_OVERDUE: "Order overdue", STOCK_EXPIRES: "Stock expires unused", LOT_EXPIRES: "Lot larger than its shelf life",
  OVERTIME_PLANNED: "Kept on its day with overtime", SUPPLY_SPLIT: "Split to stay within weekly limits", FOLLOW_UP: "Follow-up takes over",
  DEMAND_TIME_FENCE: "Only orders count this close", REVIEW_LATE: "First review too late", ROUNDING_NOT_KEPT: "Rounded to the pack, not to your step",
};
export function codeLabel(code: string): string {
  if (CODE_LABEL[code]) return CODE_LABEL[code];
  const w = code.toLowerCase().replace(/_/g, " ");
  return w.charAt(0).toUpperCase() + w.slice(1);
}
