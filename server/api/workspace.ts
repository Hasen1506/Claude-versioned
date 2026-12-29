/** Saved versions, what-if, the S&OP cycle and the control tower, each for the company or browser that is asking. */
import { Router, type Request } from "express";
import { Refused } from "../refused.ts";
import * as space from "../company/workspace.ts";
import { applyWhatIfChips } from "../engine/analytics.ts";
import type { computeCycleFigures } from "../engine/cycle.ts";
import { changeItem, ItemRefused } from "../engine/tower.ts";
import { storageTrouble, storesElsewhere } from "../files.ts";
import { answer, workedOut } from "./answer.ts";
import { notNow } from "./keeping.ts";
import zlib from "node:zlib";
import { guestKept } from "../company/guests.ts";
import { bodyOf, companyOf, datasetIn, ipOf, isObject, text } from "./request.ts";

/** The company named in `X-Company` (for its members), or what this browser keeps for itself. */
export function spaceOf(req: Request): space.Space {
  const s = maybeSpace(req);
  if (!s && isAway()) throw notNow();
  if (!s) throw new Refused("Open the app in a browser, or sign in, to use saved work.", 401);
  return s;
}
const isAway = () => storesElsewhere && !!storageTrouble();
function maybeSpace(req: Request): space.Space | null {
  if (isAway()) return null;
  const company = text(req.get("x-company"));
  if (!company) return space.browserSpace(text(req.get("x-browser-key")), ipOf(req));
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
    return answer(req, res, "/compare", { a: datasetIn(a.dataset, "drop"), b: datasetIn(b.dataset, "drop"), label_a: a.meta.name, label_b: b.meta.name });
  });

  // ---- what-if
  r.post("/whatif", (req, res) => {
    const b = bodyOf(req);
    const versions = (Array.isArray(b.scenarios) ? b.scenarios : []).filter(isObject).map((x) => (x.version ? space.datasetOf(spaceOf(req), text(x.version)) : null));
    return answer(req, res, "/whatif", b, { versions });
  });
  r.post("/whatif/keep", (req, res) => {
    const b = bodyOf(req), s = spaceOf(req);
    const base = datasetIn(b.base), chips = Array.isArray(b.chips) ? b.chips : [];
    const changed = applyWhatIfChips(base, chips);
    const parent = text(b.parent) ? null : space.saveBase(s, base, text(b.base_name) || "Base plan", "Saved from What-if");
    const n = `${chips.length} ${chips.length === 1 ? "change" : "changes"}`;
    // the plan it starts from is saved by now, so the scenario is too: half of it would be of no use
    const version = space.branch(parent ? { ...s, guest: undefined } : s, parent?.id ?? text(b.parent), text(b.label) || "What-if scenario", `Kept from What-if with ${n}`, changed);
    if (parent && s.guest !== undefined) guestKept(s.guest, Buffer.byteLength(zlib.gzipSync(JSON.stringify(changed))));
    res.json({ version, base: parent, notes: [`Saved "${version.name}" with ${n}.`] });
  });

  // ---- the monthly S&OP cycle
  r.get("/sop/cycles", (req, res) => { res.json(space.listCycles(spaceOf(req))); });
  r.post("/sop/cycles", (req, res) => { res.json(space.newCycle(spaceOf(req), text(bodyOf(req).month))); });
  r.get("/sop/cycles/:id", (req, res) => { res.json(space.getCycle(spaceOf(req), id(req))); });
  r.delete("/sop/cycles/:id", (req, res) => { res.json(space.dropCycle(spaceOf(req), id(req))); });
  r.put("/sop/cycles/:id/steps/:step/owner", (req, res) => { res.json(space.setStepOwner(spaceOf(req), id(req), id(req, "step"), text(bodyOf(req).owner))); });
  r.post("/sop/cycles/:id/steps/:step/sign", async (req, res) => {
    const ds = datasetIn(req.body), step = id(req, "step");
    spaceOf(req);
    const figures = await workedOut<ReturnType<typeof computeCycleFigures>>(req, "/sop/figures", { dataset: ds, step });
    // asked again: they may have left the company while the figures were worked out
    res.json(space.signStep(spaceOf(req), id(req), step, ds, figures, text(bodyOf(req).note)));
  });
  r.post("/sop/cycles/:id/steps/:step/reopen", (req, res) => { res.json(space.reopenStep(spaceOf(req), id(req), id(req, "step"), text(bodyOf(req).note))); });

  // ---- the control tower: a plan is still read by someone who keeps nothing here
  r.post("/tower", (req, res) => {
    const s = maybeSpace(req);
    if (!s) return answer(req, res, "/tower", bodyOf(req), isAway() ? { away: true } : undefined);
    const records = space.towerRecords(s);
    return answer(req, res, "/tower", bodyOf(req), { records, record: space.keepsMore(s), previous: previous(s) }, (seen) => { if (space.keepsMore(s)) space.mergeTowerRecords(s, records, seen); });
  });
  for (const path of ["/tower/fix", "/tower/compare"]) {
    r.post(path, (req, res) => { const s = maybeSpace(req); return answer(req, res, path, bodyOf(req), s ? { records: space.towerRecords(s) } : undefined); });
  }
  const itemOf = (req: Request) => {
    const s = spaceOf(req), records = space.towerRecords(s), record = records.get(id(req));
    if (!record) throw new Refused("This problem is not on your list. Refresh the page.", 404);
    return { s, records, record };
  };
  r.post("/tower/items/:id", (req, res) => {
    const { s, records, record } = itemOf(req);
    space.mayChangeItems(s);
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
