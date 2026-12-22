/** Saved versions, what-if, the S&OP cycle and the control tower, each for the company or browser that is asking. */
import { Router, type Request } from "express";
import { Refused } from "../refused.ts";
import * as space from "../company/workspace.ts";
import { applyWhatIfChips, runCompare, runTower, runTowerFix, runWhatIf, runWhatIfSweep } from "../engine/analytics.ts";
import { computeCycleFigures } from "../engine/cycle.ts";
import { changeItem, compareFixes, ItemRefused } from "../engine/tower.ts";
import { bodyOf, companyOf, datasetIn, isObject, text } from "./request.ts";

/** The company named in `X-Company` (for its members), or what this browser keeps for itself. */
export function spaceOf(req: Request): space.Space {
  const s = maybeSpace(req);
  if (!s) throw new Refused("Open the app in a browser, or sign in, to use saved work.", 401);
  return s;
}
function maybeSpace(req: Request): space.Space | null {
  const company = text(req.get("x-company"));
  if (!company) return space.browserSpace(text(req.get("x-browser-key")));
  const { c, actor } = companyOf(req, "viewer", company);
  return space.companySpace(c, actor);
}
/** The state of the scenario the person had open: `If-Match: "<sha256>"`. */
const seen = (req: Request) => /^"([0-9a-f]{64})"$/.exec(text(req.get("if-match")))?.[1] ?? null;
const id = (req: Request, name = "id") => text(req.params[name]);

export function workspaceRoutes(): Router {
  const r = Router();

  // ---- versions
  r.get("/versions", (req, res) => { res.json(space.listVersions(spaceOf(req))); });
  r.post("/versions", (req, res) => {
    const b = bodyOf(req);
    res.json(space.saveBase(spaceOf(req), datasetIn(b, "keep"), text(b.name), text(b.note)));
  });
  r.get("/versions/:id", (req, res) => { res.json(space.getVersion(spaceOf(req), id(req))); });
  r.put("/versions/:id", (req, res) => { res.json(space.updateScenario(spaceOf(req), id(req), datasetIn(req.body, "keep"), seen(req))); });
  r.post("/versions/:id/branch", (req, res) => { res.json(space.branch(spaceOf(req), id(req), text(bodyOf(req).name), text(bodyOf(req).note))); });
  r.post("/versions/:id/discard", (req, res) => { res.json(space.discard(spaceOf(req), id(req), seen(req))); });
  r.post("/versions/:id/promote", (req, res) => { res.json(space.promote(spaceOf(req), id(req), seen(req))); });
  r.get("/versions/:a/compare/:b", (req, res) => {
    const s = spaceOf(req), a = space.getVersion(s, id(req, "a")), b = space.getVersion(s, id(req, "b"));
    res.json(runCompare(datasetIn(a.dataset, "drop"), datasetIn(b.dataset, "drop"), a.meta.name, b.meta.name));
  });

  // ---- what-if
  r.post("/compare", (req, res) => {
    const b = bodyOf(req);
    res.json(runCompare(datasetIn(b.a), datasetIn(b.b), text(b.label_a) || "Plan A", text(b.label_b) || "Plan B"));
  });
  r.post("/whatif", (req, res) => {
    const b = bodyOf(req);
    const scenarios = (Array.isArray(b.scenarios) ? b.scenarios : []).filter(isObject).map((x) => ({
      label: text(x.label), chips: Array.isArray(x.chips) ? x.chips : [],
      dataset: x.version ? datasetIn(space.datasetOf(spaceOf(req), text(x.version)), "drop") : null,
    }));
    res.json(runWhatIf(datasetIn(b.base), scenarios));
  });
  r.post("/whatif/keep", (req, res) => {
    const b = bodyOf(req), s = spaceOf(req);
    const base = datasetIn(b.base), chips = Array.isArray(b.chips) ? b.chips : [];
    const changed = applyWhatIfChips(base, chips);
    const parent = text(b.parent) ? null : space.saveBase(s, base, text(b.base_name) || "Base plan", "Saved from What-if");
    const n = `${chips.length} ${chips.length === 1 ? "change" : "changes"}`;
    const version = space.branch(s, parent?.id ?? text(b.parent), text(b.label) || "What-if scenario", `Kept from What-if with ${n}`, changed);
    res.json({ version, base: parent, notes: [`Saved "${version.name}" with ${n}.`] });
  });
  r.post("/whatif/sweep", (req, res) => {
    const b = bodyOf(req);
    res.json(runWhatIfSweep(datasetIn(b.base), isObject(b.chip) ? b.chip : {}, (Array.isArray(b.values) ? b.values : []).map(Number).filter(Number.isFinite)));
  });

  // ---- the monthly S&OP cycle
  r.get("/sop/cycles", (req, res) => { res.json(space.listCycles(spaceOf(req))); });
  r.post("/sop/cycles", (req, res) => { res.json(space.newCycle(spaceOf(req), text(bodyOf(req).month))); });
  r.get("/sop/cycles/:id", (req, res) => { res.json(space.getCycle(spaceOf(req), id(req))); });
  r.delete("/sop/cycles/:id", (req, res) => { res.json(space.dropCycle(spaceOf(req), id(req))); });
  r.put("/sop/cycles/:id/steps/:step/owner", (req, res) => { res.json(space.setStepOwner(spaceOf(req), id(req), id(req, "step"), text(bodyOf(req).owner))); });
  r.post("/sop/cycles/:id/steps/:step/sign", (req, res) => {
    const ds = datasetIn(req.body), step = id(req, "step");
    res.json(space.signStep(spaceOf(req), id(req), step, ds, computeCycleFigures(ds, step), text(bodyOf(req).note)));
  });
  r.post("/sop/cycles/:id/steps/:step/reopen", (req, res) => { res.json(space.reopenStep(spaceOf(req), id(req), id(req, "step"), text(bodyOf(req).note))); });
  r.post("/sop/figures", (req, res) => { res.json(computeCycleFigures(datasetIn(req.body), text(bodyOf(req).step) || "data")); });

  // ---- the control tower: a plan is still read by someone who keeps nothing here
  r.post("/tower", (req, res) => {
    const s = maybeSpace(req), ds = datasetIn(req.body);
    if (!s) return res.json(runTower(ds));
    const records = space.towerRecords(s);
    const out = runTower(ds, { records, record: s.canWrite, previous: previous(s) });
    if (s.canWrite) space.saveTowerRecords(s, records);
    return res.json(out);
  });
  const recordsOf = (req: Request) => { const s = maybeSpace(req); return s ? space.towerRecords(s) : undefined; };
  r.post("/tower/fix", (req, res) => { res.json(runTowerFix(datasetIn(req.body), text(bodyOf(req).key), recordsOf(req))); });
  r.post("/tower/compare", (req, res) => { res.json(compareFixes(datasetIn(req.body), 4, recordsOf(req))); });
  const itemOf = (req: Request) => {
    const s = spaceOf(req), records = space.towerRecords(s), record = records.get(id(req));
    if (!record) throw new Refused("This problem is not on your list. Refresh the page.", 404);
    return { s, records, record };
  };
  r.post("/tower/items/:id", (req, res) => {
    const { s, records, record } = itemOf(req);
    if (!s.canWrite) throw new Refused("Only planners and owners can change the problem list.", 403);
    const b = bodyOf(req);
    const some = (k: string) => (b[k] === undefined ? undefined : text(b[k]));
    try {
      changeItem(record, { owner: some("owner"), status: some("status"), note: some("note") }, s.who);
    } catch (e) {
      throw e instanceof ItemRefused ? new Refused(e.message) : e;
    }
    space.saveTowerRecords(s, records);
    res.json({ id: record.id, status: record.status, note: record.note, resolved_on: record.resolved_on,
      ...(record.owner ? { owner: record.owner, owner_source: "manual" } : record.rule) });
  });
  r.get("/tower/items/:id/history", (req, res) => {
    res.json(itemOf(req).record.log.map((l) => ({ at: l.at, action: l.action, detail: [l.detail, l.by].filter(Boolean).join(" · ") })));
  });
  return r;
}

function previous(s: space.Space) {
  const p = space.previousBase(s);
  return p && { label: p.label, dataset: datasetIn(p.dataset, "drop") };
}
