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

const supply: NavPage = { id: "plan", label: "Supply plan (MRP)", question: "Run MRP / DRP: what do we make, buy and move, and when?", run: "plan" };
const promise: NavPage = { id: "promise", label: "Promise dates (ATP/BOP)", question: "Check ATP & run Backorder Processing: what can we promise each customer, and when?", run: "promise" };
const actuals: NavPage = { id: "execution", label: "Stock & actuals", question: "What actually happened: goods received, used and shipped, and the stock on hand?", run: "actuals" };
const buying: NavPage = { id: "buying", label: "Buying & POs", question: "What should we order, from whom, and where are our purchase orders?", run: "purchasing" };
const money: NavPage = { id: "finance", label: "Money", question: "What does the plan cost and earn?", run: "finance" };
const setup: NavPage = { id: "setup", label: "Guided setup", question: "What is my company made of, and what's still missing?" };

// Nine places to go, one per job: plan, serve customers, buy, run the stock, see the results, set up. A job with
// several pages shows them as tabs across the top of the section, so the rail stays short.
export const NAV: NavGroup[] = [
  { label: null, items: [{ id: "home", label: "Home", question: "How are we doing, and what should I do now?" }] },
  { label: "Plan", items: [
    { id: "demand", label: "Demand management", question: "Forecast demand, model promotions/NPI, override consensus, and release PIRs.", run: "forecast" },
    { ...supply, label: "Supply & MRP", tabs: [
      { id: "policy", label: "1. Inventory policy", question: "Size safety stock (Static, Dynamic z-score, Critical Ratio) & reorder points from Consensus Demand + forecast error." },
      { id: "inventory", label: "2. Buffer placement (MEIO)", question: "Multi-echelon inventory optimization: position safety stock across plants, DCs & components before supply planning.", run: "inventory", optional: true },
      { id: "sop", label: "3. Capacity plan (pMRP / S&OP)", question: "Rough-cut pMRP & HiGHS MILP Supply Optimizer: resolve capacity bottlenecks and release Feasible PIRs to MRP.", run: "sop", optional: true },
      { ...supply, label: "4. Supply plan (MRP Live)" },
      { id: "capacity", label: "5. Capacity levelling", question: "Rough-cut daily capacity overload checks and levelling after infinite-capacity MRP.", run: "plan", optional: true },
      { id: "schedule", label: "6. Detailed scheduling (PP/DS)", question: "Finite-capacity shop-floor PP/DS Gantt, Resource Load Histogram, DS Heuristics & DS Optimizer.", run: "schedule", optional: true },
    ] },
    { id: "cycle", label: "S&OP cycle", question: "Is this month's plan agreed: the data, the demand review, the supply review, pre-S&OP and the executive meeting, each signed off by its owner?" },
    {
      id: "whatif",
      label: "Scenarios & What-if",
      question: "Compare what-if shocks side by side, run Monte Carlo risk twins, and branch/promote plan versions.",
      tabs: [
        { id: "whatif", label: "What if… side by side", question: "Compare up to four scenarios side by side, sweep levers, and run Monte Carlo risk twins." },
        { id: "versions", label: "Versions & branches", question: "Save named plan snapshots, branch what-if scenarios, diff changes, and promote approved plans live." },
      ],
    },
  ] },
  { label: "Run the business", items: [
    { ...promise, label: "Order capture & ATP", tabs: [
      { id: "selling", label: "1. Order capture & billing", question: "Capture customer sales orders, ship deliveries, generate GST/VAT invoices, and track receivables.", run: "sales" },
      { ...promise, label: "2. Promise dates (ATP/BOP)" },
      { id: "variants", label: "3. Variants (ATO/CTO)", question: "Configure custom product builds with live Super-BOM explosion, component ATP, and MTO booking.", optional: true },
    ] },
    { ...buying, tabs: [
      buying,
      { id: "outside", label: "Job work & drop-ship", question: "What do suppliers make or ship for us outside our walls, and what is at job workers?", optional: true },
    ] },
    { ...actuals, tabs: [
      actuals,
      { id: "quality", label: "Quality (QM)", question: "Which incoming or shop-floor lots await inspection, and what passed, reworked, or was scrapped?", optional: true },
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
    { id: "verticals", label: "Verticals Hub", question: "Industry intelligence: D2C omnichannel, cash-to-cash working capital, FEFO expiry, MRO spares, lot recall & carbon, and supplier ESG." },
  ] },
  { label: "Setup", items: [
    { ...setup, label: "Set up", tabs: [
      setup,
      { id: "material", label: "Products at places (MRP 1–4)", question: "Material master MRP 1–4 settings & MD04 stock/requirements list for every product at every site." },
      { id: "machines", label: "Machines & shifts", question: "When does each machine or crew work, and how much?" },
      { id: "network", label: "Map", question: "What does the network look like?" },
      { id: "readiness", label: "Data check", question: "Is the data complete enough to plan?" },
      { id: "data", label: "Master data", question: "Locations, products, suppliers, demand and every other input — with full field definitions." },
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
