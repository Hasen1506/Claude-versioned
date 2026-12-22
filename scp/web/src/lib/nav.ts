// The app's navigation, organised around what a person wants to know rather than around the engine's
// modules. The rail, the tabs inside a section, Home's links and the page titles all read this one list.
// Routes are unchanged from the stage pages, so old links keep working.
import type { RunKey } from "../state/store";

export interface NavPage {
  id: string;          // route
  label: string;       // what the rail and the tabs call it
  question: string;    // the question the page answers, in plain words
  run?: RunKey;        // the result the page shows (for its freshness dot)
  optional?: boolean;  // a deeper tool most people can skip
}

export interface NavItem extends NavPage {
  /** Pages shown as tabs inside this item; the first is the item itself. */
  tabs?: NavPage[];
}

export interface NavGroup {
  label: string | null;
  items: NavItem[];
}

const supply: NavPage = { id: "plan", label: "Supply plan", question: "What do we make, buy and move, and when?", run: "plan" };
const orders: NavPage = { id: "selling", label: "Customer orders", question: "What have customers ordered, what has shipped, and what is still unpaid?", run: "sales" };
const actuals: NavPage = { id: "execution", label: "Stock and actuals", question: "What actually happened: goods received, used and shipped, and the stock on hand?", run: "actuals" };
const buying: NavPage = { id: "buying", label: "Buying", question: "What should we order, from whom, and where are our purchase orders?", run: "purchasing" };
const money: NavPage = { id: "finance", label: "Money", question: "What does the plan cost and earn?", run: "finance" };
const setup: NavPage = { id: "setup", label: "Set up", question: "What is my company made of, and what's still missing?" };

// Nine places to go, one per job: plan, serve customers, buy, run the stock, see the results, set up. A job with
// several pages shows them as tabs across the top of the section, so the rail stays short. A label here is also the
// heading of its page.
export const NAV: NavGroup[] = [
  { label: null, items: [{ id: "home", label: "Home", question: "How are we doing, and what should I do now?" }] },
  { label: "Plan", items: [
    { id: "demand", label: "Demand forecast", question: "What will customers order, week by week?", run: "forecast" },
    { ...supply, tabs: [
      { id: "policy", label: "Stock policy", question: "What rule and service target does each product's stock follow?" },
      { id: "inventory", label: "Buffer stock", question: "Where should safety stock sit across the network, and how much?", run: "inventory", optional: true },
      { id: "sop", label: "Capacity plan", question: "Where is there not enough capacity in the months ahead, and what can be done?", run: "sop", optional: true },
      supply,
      { id: "capacity", label: "Load levelling", question: "On which days is a machine or crew asked for more hours than it has?", run: "plan", optional: true },
      { id: "schedule", label: "Shop-floor schedule", question: "In what order does each machine run its jobs, and which finish late?", run: "schedule", optional: true },
    ] },
    { id: "cycle", label: "S&OP cycle", question: "Is this month's plan agreed: the data, the demand review, the supply review, pre-S&OP and the executive meeting, each signed off by its owner?" },
    {
      id: "whatif",
      label: "What-if scenarios",
      question: "What happens to cost and service if demand, supply or capacity change?",
      tabs: [
        { id: "whatif", label: "What-if scenarios", question: "Compare up to four scenarios side by side." },
        { id: "versions", label: "Versions", question: "Save the plan's data, try a change, compare, and make it live." },
      ],
    },
  ] },
  { label: "Run the business", items: [
    { ...orders, tabs: [
      orders,
      { id: "promise", label: "Promise dates", question: "What can we promise each customer, and when?", run: "promise" },
      { id: "variants", label: "Product variants", question: "What does a made-to-order variant cost, and when can we ship it?", optional: true },
    ] },
    { ...buying, tabs: [
      buying,
      { id: "outside", label: "Job work and drop-ship", question: "What do suppliers make or ship for us outside our walls, and what is at job workers?", optional: true },
    ] },
    { ...actuals, tabs: [
      actuals,
      { id: "quality", label: "Quality", question: "Which incoming or shop-floor lots await inspection, and what passed, was reworked, or was scrapped?", optional: true },
      { id: "warehouse", label: "Warehouse", question: "In which bin is each product, what goes where, and what do we pick?", optional: true },
      { id: "transport", label: "Transport", question: "Which vehicle carries what, with which carrier, and what does it cost?", optional: true },
    ] },
  ] },
  { label: "Results", items: [
    { ...money, tabs: [
      money,
      { id: "accounts", label: "Accounts", question: "What do the books say: every posting, each account's balance, and the file for Tally?", optional: true },
      { id: "group", label: "Group companies", question: "What do the group's companies sell each other, at what price, and what profit is still in stock between them?", optional: true },
    ] },
    { id: "tower", label: "Performance", question: "Are we hitting our targets, and what needs following up?", run: "tower" },
    { id: "verticals", label: "Industry views", question: "Sales channels, working capital, shelf life, spares, carbon and supplier scores." },
  ] },
  { label: "Setup", items: [
    { ...setup, tabs: [
      setup,
      { id: "material", label: "Products at places", question: "How is each product planned at each site, and what are its stock and needs?" },
      { id: "machines", label: "Machines and shifts", question: "When does each machine or crew work, and how much?" },
      { id: "network", label: "Map", question: "What does the network look like?" },
      { id: "readiness", label: "Data check", question: "Is the data complete enough to plan?" },
      { id: "data", label: "Master data", question: "Locations, products, suppliers, demand and every other input, with field definitions." },
    ] },
  ] },
];

/** Every page the navigation knows, with the rail item it belongs to. */
export const PAGES: (NavPage & { parent: NavItem })[] = NAV.flatMap((g) => g.items.flatMap((it) =>
  (it.tabs ?? [it]).map((p) => ({ ...p, parent: it }))));

/** The rail item a route belongs to ("settings" is part of master data). */
export function navItemFor(page: string): NavItem | undefined {
  if (page === "settings") page = "data";
  if (page === "scan") page = "warehouse";
  return PAGES.find((p) => p.id === page)?.parent;
}
