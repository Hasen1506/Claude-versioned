// Planning, promises and Schedule: one case for each fault the last check found (numbers 87 and 108 to 114). Every expected value is worked
// out by hand in the comment above it. A machine runs 8 h a day from 06:00; Monday to Friday unless the comment says otherwise.
import test from "node:test";
import assert from "node:assert/strict";
import { applySchedule, runSchedule } from "../../server/engine/planning.ts";
import { commit, runEntry } from "../../server/engine/promise/run.ts";
import { base, buy, dem, lp, T } from "./fixtures.ts";
import { answers, promises, saved } from "./cases.ts";

/** What the Schedule shows: product, quantity, day it is started and day it is done (1 is the first day of the plan). */
const shown = (ds: any) => runSchedule(ds).ops.map((o) => [o.product, o.qty, Math.floor(o.run_start / 24) + 1, Math.floor((o.end - 1e-6) / 24) + 1]);

// ---- 108: today is Mon 4 Jan, a motor bought today comes on Sat 9 Jan. The recipe takes 0 days, so the 100 fans wanted on Wed 6 Jan are there
// when the motors are: on the 9th, all late. On the line they are 100 x 0.05 = 5 h, on that Saturday (every day is a working day here): day 6.
T("FINAL-108 a recipe of 0 days whose part comes late is planned", { "SO-1": [0, "2027-01-09"] }, () => answers(saved("days-to-make-0")));
T("FINAL-108-PROMISE promised", { "SO-1": [["2027-01-09", 100]] }, () => promises(saved("days-to-make-0")));
T("FINAL-108-SCHEDULE and scheduled", [["FAN", 100, 6, 6]], () => shown(saved("days-to-make-0")));

// ---- 109: 0.2 h a fan is 40 a day, and the line stands still on Mon 4 and Tue 5 Jan. By Fri 8 Jan it makes 3 x 40 = 120 of the 160 SO-1
// wants, priority 1. The last 40 are made on Mon 11 Jan. No later order (priority 5) may have them first.
T("FINAL-109-WAITS an urgent order's last goods don't wait behind later orders", [120, "2027-01-11"], () => answers(saved("urgent-waits"))["SO-1"]);
T("FINAL-109-WAITS-PROMISE nor on Promise dates", [["2027-01-08", 120], ["2027-01-11", 40]], () => promises(saved("urgent-waits"))["SO-1"]);
// The parts for both come on Fri 22 Jan (18 days). F, priority 1 and a week late, is 100 x 0.08 = 8 h: that Friday. G, 56 h, has the 7 days from
// Mon 25 Jan to Tue 2 Feb, when it is wanted. So F goes first and nobody else is late.
T("FINAL-109-LAST a late urgent order goes before a later one that can wait", { SO1: [0, "2027-01-22"], SO2: [700, "2027-02-02"] }, () => answers(saved("urgent-last")));

// ---- 110: R comes on Fri 22 Jan, day 19. S for the 100 F takes 4 h that day, F 8 h: 4 on Friday, 4 on Mon 25 Jan, day 22. The other 150 F
// are for 12 Feb and their S is made after that.
T("FINAL-110 Schedule makes a late order as soon as its parts are there", [["S", 100, 19, 19], ["F", 100, 19, 22]], () => shown(saved("schedule-waits")).slice(0, 2));

// ---- 111: RED is 10 h: Mon 8, Tue 2. BLUE is 80 h: 6 on Tue 5 Jan, then 8 a day from the 6th to Mon 18 Jan is 72, and 2 on Tue 19 Jan. Both on time.
// Sent to the plan, those are the dates of the plan.
T("FINAL-111 what the Schedule shows is what is sent to the plan", [[["RED", 10, 1, 2], ["BLUE", 80, 2, 16]], [["RED", 10, 1, 2], ["BLUE", 80, 2, 16]], { "SO-1": [10, "2027-01-08"], "SO-2": [80, "2027-01-19"] }], () => {
  const ds = saved("send-dates"), s = runSchedule(ds), sent = applySchedule(ds, { asRun: s.as_run }).dataset;
  return [shown(ds), shown(sent), answers(sent)];
});

// ---- 112: today is Mon 25 Jan, 35 are wanted on Sat 30 Jan. 20 are at the depot, a day away. The firm 30 come to the depot on the 30th, a day too
// late, but the plant has 50, two days from the depot: 15 sent today to Wed 27 Jan are at the depot in time to leave on Fri 29 Jan.
T("FINAL-112 a firm transfer that comes a day late doesn't make the promise late", { "SO-1": [["2027-01-30", 35]] }, () => promises(saved("firm-transfer-a-day-late")));
T("FINAL-112-SAVED and once saved, the plan and Promise dates both say so", [{ "SO-1": [35, "2027-01-30"] }, { "SO-1": [["2027-01-30", 35]] }, ["on_time"]], () => {
  const ds = commit(saved("firm-transfer-a-day-late"))[0];
  return [answers(ds), promises(ds), runEntry(ds).orders.map((o) => o.status)];
});

// ---- 113: 200 for Sat 23 Jan with one working day to make them, so they are made on Friday and are there on Saturday. Parts for 142 are here: those
// are. 58 parts come on Mon 25 Jan: made that day, there on Tuesday.
T("FINAL-113 what is made on Friday is there on Saturday, though the rest waits for parts", { SO1: [142, "2027-01-26"] }, () => answers(saved("saturday")));

// ---- 87: 40 in the factory. A firm transfer of 30 leaves today, Mon 4 Jan, for FC3. That leaves 10 for SO1 on 8 Jan. The other 20 take 5 working
// days, Mon to Fri, are there on Sat 9 Jan and with the customer, a day away, on the 10th.
T("FINAL-87 what a firm transfer takes is not there for another order", { SO1: [10, "2027-01-10"], FC3: [30, "2027-01-07"] }, () => answers(saved("two-orders-firm")));
T("FINAL-87-PROMISE nor on Promise dates", [["2027-01-08", 10], ["2027-01-10", 20]], () => promises(saved("two-orders-firm")).SO1);

// ---- Not on the list, found by comparing the examples with main: goods that go off. They keep 3 days and at least 160 are bought, there a day after
// they are ordered, on a working day. For the 80 of Sun 10 Jan they are ordered on Fri 8 Jan and come on Sat 9 Jan: good until Tue 12 Jan. So the 80
// left are no use to SO-2, who wants 50 on Wed 13 Jan, and 160 new ones come that day. The plan counted the three days from the 10th, gave SO-2 what
// had gone off the day before, and said it would never come.
T("FINAL-FRESH goods go off counted from the day they come", { "SO-1": [80, "2027-01-10"], "SO-2": [50, "2027-01-13"] }, () => answers(base({
  products: [{ id: "FG", type: "FG", price: 100, shelf_life_days: 3 }], purchasing_sources: [buy({ lead_time_days: 1, moq: 160 })], location_products: [lp()],
  demand: [dem(80, "2027-01-10", { id: "SO-1" }), dem(50, "2027-01-13", { id: "SO-2" })] })));

// ---- 114: 20 orders for 7 products took 10 to 12 seconds of computer time, and now about one. Counted in time of this process alone.

test("FINAL-114 the Schedule of a small workshop doesn't take ten seconds", () => {
  const cpu = (f: () => unknown) => { const t = process.cpuUsage(); f(); return process.cpuUsage(t).user / 1000; };
  const ds = saved("slow"), example = saved("urgent-waits");
  cpu(() => runSchedule(example));
  const ms = cpu(() => runSchedule(ds));
  assert.ok(ms < 5000, `${Math.round(ms)} ms`);
});
