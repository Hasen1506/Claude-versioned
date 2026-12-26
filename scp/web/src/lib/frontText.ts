// The words of the first page that search engines and people without scripts read too: vite.config.ts writes them into
// index.html, and the page itself shows the same ones, so the two cannot differ.
import figures from "./landingFigures.json" with { type: "json" };

export const HEADLINE = "Know what to buy and make this week, and why.";
export const LEAD = "Supply chain planning for companies that make, buy and ship goods. Bring your sales, stock and suppliers in from Excel. It works out what to order, what to make, when to start, and which customers would get theirs late.";

export const QUESTIONS: [ask: string, answer: string][] = [
  ["What is supply chain planning?", "Deciding what to buy, make and ship, how much and when, so customers get their orders on time without too much stock. The app does that sum for every product and every day of the plan."],
  ["Do I need an ERP system such as SAP?", "No. It works from Excel and CSV files. Files exported from an ERP work too."],
  ["Do I need an account?", "No. You can open an example or your own files without one. An account keeps your company on the server, so you can use another computer and work with colleagues."],
  ["Can I check the numbers?", "Yes. Every order shows its sum, and the Proof page lists worked cases you can check by hand."],
  ["What does it not do?", "It does not replace your accounts or ERP, and does not write into them. It does not send orders to suppliers: you do. It plans in days, not minutes. If a stock figure or a lead time is wrong, it can point at it but not correct it."],
];

export const PLANS: [what: string, how: string][] = [
  ["Demand forecast", "What customers will order, week by week, from your past sales."],
  ["Material requirements planning (MRP)", "Every purchase, production run and shipment, with its start date."],
  ["Production schedule", "Which job runs on which machine, and which finish late."],
  ["Purchase orders", "What is due to order now, from which supplier, at what price."],
  ["Safety stock", "How much to keep, where, for the service you want to give."],
  ["Delivery dates", "What you can promise a customer today without breaking another promise."],
  ["What-if scenarios", "A late ship, a lost supplier or a big order, side by side with today."],
  ["Money", "What the plan costs and earns, and the stock it ties up."],
];

// ---- the board -----------------------------------------------------------------------------------------------------
export type WeekPlan = (typeof figures.plans)[number];
export const BOARD_WIDTH = 33;
/** What the board calls a product: 17 letters at most, in the order the rows keep. */
const NAMES: [verb: string, product: string, name: string][] = [
  ["make", "PUMP-10HP-EXP", "EXPORT PUMP 10 HP"], ["make", "PUMP-5HP", "FARM PUMP 5 HP"],
  ["buy", "MOTOR-10HP", "MOTOR 10 HP"], ["buy", "MOTOR-5HP", "MOTOR 5 HP"], ["buy", "SEAL-MECH", "MECHANICAL SEAL"],
  ["buy", "CASING", "PUMP CASING"], ["buy", "IMPELLER", "IMPELLER"], ["buy", "SHAFT-KIT", "SHAFT KIT"],
].filter(([verb, product]) => figures.plans.some((p) => p.week.some((w) => w.verb === verb && w.product === product))) as [string, string, string][];
export const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export const planFor = (delay: number, shift: boolean) => figures.plans.find((p) => p.delay === delay && p.shift === shift)!;

/** One line for every product in the week, always in the same place, and the late line under them. */
export function boardLines(plan: WeekPlan): string[] {
  const rows = NAMES.map(([verb, product, name]) => {
    const w = plan.week.find((x) => x.verb === verb && x.product === product);
    return w ? `${verb.toUpperCase().padEnd(5)}${String(w.qty).padStart(4)} ${name.padEnd(17)} ${DAYS[w.day].toUpperCase().padStart(5)}` : "";
  });
  return [...rows, `${String(plan.late).padStart(3)} PUMPS LATE OF ${figures.demand}`].map((l) => l.padEnd(BOARD_WIDTH));
}
