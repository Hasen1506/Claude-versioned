// The figures on the landing page: what the app itself answers for the example company the page opens.
// `node scripts/landing-figures.ts` writes them; tests/landing.test.ts calculates them again and compares.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { getExample } from "../server/examples.ts";
import { applyWhatIfChips, runWhatIf } from "../server/engine/analytics.ts";
import { computePlanBundle } from "../server/engine/core.ts";
import { runPurchasing } from "../server/engine/planning.ts";

export const FILE = fileURLToPath(new URL("../scp/web/src/lib/landingFigures.json", import.meta.url));

/** The slider on the page: days every ship out of Chennai runs late. */
const DELAYS = [0, 2, 4, 6, 8, 10];

export function landingFigures() {
  const ds = getExample("chennai_port_pumps")!, start = Date.parse(ds.settings.planning_start);
  const cases = [false, true].flatMap((shift) => DELAYS.map((delay) => ({ delay, shift, chips: [
    ...(delay ? [{ kind: "lane_delay" as const, days: delay, location: "PORT-MAA" }] : []),
    ...(shift ? [{ kind: "add_shift" as const, resource: "ASM-LINE" }] : []),
  ] })));
  const { scenarios } = runWhatIf(ds, cases.map((c) => ({ label: `${c.delay} ${c.shift}`, chips: c.chips })));
  let demand = 0;   // what customers want, as the plan counts it: an order uses up the forecast it was expected in
  const plans = cases.map((c, i) => {
    const week: Record<string, { verb: string; product: string; qty: number; day: number }> = {};
    const { plan, requirements } = computePlanBundle(applyWhatIfChips(structuredClone(ds), c.chips));
    if (i === 0) for (const r of requirements) if (r.parent_order === null && (r.kind === "sales_order" || r.kind === "forecast")) demand += r.qty;
    for (const o of plan.orders) {
      const day = Math.round((Date.parse(o.start_date) - start) / 86_400_000);
      if (o.kind === "transfer" || day >= 7) continue;
      const row = (week[`${o.kind} ${o.product}`] ??= { verb: o.kind, product: o.product, qty: 0, day });
      row.qty += o.qty;
      row.day = Math.min(row.day, day);
    }
    return { delay: c.delay, shift: c.shift, late: Math.round(scenarios[i].late_units ?? 0),
      week: Object.values(week).sort((a, b) => b.verb.localeCompare(a.verb) || a.day - b.day || a.product.localeCompare(b.product)) };
  });
  // the motors on the board's first case, and the sum behind the number
  const buy = runPurchasing(ds).requisitions.find((r) => r.product === "MOTOR-10HP")!, why = buy.why!;
  return {
    demand: Math.round(demand),
    plans,
    order: { product: buy.product, qty: buy.qty, stock: why.stock, need: why.for_need, safety: why.for_buffer, together: why.for_lot_size, periods: why.lot_rule!.qty },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) fs.writeFileSync(FILE, `${JSON.stringify(landingFigures()).replaceAll('{"delay"', '\n{"delay"')}\n`);
