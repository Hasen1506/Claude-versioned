// The figures on the landing page: what the app itself answers for the example company the page opens.
// `node scripts/landing-figures.ts` writes them; tests/landing.test.ts calculates them again and compares.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { CASES, getExample } from "../server/examples.ts";
import { runWhatIf } from "../server/engine/analytics.ts";
import { runPurchasing } from "../server/engine/planning.ts";

export const FILE = fileURLToPath(new URL("../scp/web/src/lib/landingFigures.json", import.meta.url));

export function landingFigures() {
  const ds = getExample("chennai_port_pumps")!;
  const { scenarios } = runWhatIf(ds, CASES.chennai_port_pumps.scenarios);
  const buy = runPurchasing(ds).requisitions.find((r) => r.why?.lot_rule?.kind === "period" && r.why.for_need > 0)!;
  const why = buy.why!;
  return {
    currency: ds.settings.currency,
    scenarios: scenarios.map((s) => ({
      label: s.label, on_time: Math.round((s.service ?? 0) * 1000) / 10, late_units: Math.round(s.late_units ?? 0), late_value: Math.round(s.late_revenue ?? 0),
    })),
    order: {
      product: ds.products.find((p) => p.id === buy.product)!.name, qty: buy.qty, stock: why.stock, need: why.for_need, safety: why.for_buffer,
      together: why.for_lot_size, weeks: why.lot_rule!.qty, demands: why.serves_count, serves: ds.products.find((p) => p.id === why.serves[0].product)!.name,
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) fs.writeFileSync(FILE, `${JSON.stringify(landingFigures(), null, 2)}\n`);
