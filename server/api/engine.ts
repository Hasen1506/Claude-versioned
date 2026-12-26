/** The fixed lists (examples, rules, scenarios), and every calculation, which a thread of its own works out. */
import { Router } from "express";
import { CASES, datedNow, FORECAST_MODELS, getExample, getJsonSchema, listExamples, SCENARIO_EXAMPLES, SCENARIOS, SCHEDULE_CATALOGUE } from "../examples.ts";
import { RULES } from "../engine/validate/ruleTable.ts";
import { Refused } from "../refused.ts";
import { answer } from "./answer.ts";
import { CALLS } from "./calls.ts";
import { dayIn } from "../engine/stocklots.ts";
import { bodyOf, datasetIn, isObject, text } from "./request.ts";

export function engineRoutes(): Router {
  const r = Router();
  r.get("/examples", (_req, res) => { res.json(listExamples()); });
  r.get("/cases", (_req, res) => { res.json(Object.values(CASES)); });
  r.get("/examples/:name", (req, res) => {
    const ds = getExample(req.params.name);
    if (!ds) throw new Refused(`No example '${req.params.name}'`, 404);
    res.json(datedNow(ds, dayIn(text(req.get("x-time-zone")).slice(0, 64)) ?? undefined));
  });
  r.get("/rules", (_req, res) => { res.json(RULES); });
  r.get("/schema", (_req, res) => { res.json(getJsonSchema()); });
  r.get("/forecast/models", (_req, res) => { res.json(FORECAST_MODELS); });
  r.get("/schedule/catalogue", (_req, res) => { res.json(SCHEDULE_CATALOGUE); });
  r.get("/scenarios", (_req, res) => { res.json(SCENARIOS); });
  r.get("/scenarios/:id/dataset", (req, res) => {
    const ds = getExample(SCENARIO_EXAMPLES[req.params.id] || "single_product_plant");
    if (!ds) throw new Refused("Scenario not found", 404);
    res.json(ds);
  });
  // the control tower and what-if are asked with what the server keeps for this person: `workspace.ts` answers those first
  for (const path of Object.keys(CALLS)) {
    r.post(path, (req, res) => {
      if (!isObject(req.body) && !path.includes(":")) datasetIn(req.body);   // not a company's data: says what is wrong
      return answer(req, res, path, bodyOf(req));
    });
  }
  return r;
}
