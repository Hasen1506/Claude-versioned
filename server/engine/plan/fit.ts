// The Schedule: fits the runs of the plan into the hours of the machines, once.
//
// Customers are served in turn: who wants the goods first, then who matters more. Each takes the newest goods that are there
// in time, so that what is there earlier stays for whoever needs it earlier; what is still to be made or sent for them is
// scheduled then, its parts first. A run starts on the day the plan gives it, or sooner when it would be late, and never
// before all the parts of a step are there. What serves no customer comes after them.
import { group, nodeLoc, nodeProd, type Data, type Node, type ProductionSource } from "./model.ts";
import { byDay, Crews, type Asks, type Days } from "./crews.ts";
import { Machines, type Slot } from "./hours.ts";
import { grAfter, grBefore, grDays, locationCalendar, runHours, schedule, scheduleMake, type Schedule } from "./leadtime.ts";
import type { SupplyOption } from "./network.ts";
import { entering } from "./structure.ts";
import { dayCapacity, NoWorkingTime, type Day, type WorkCalendar } from "./time.ts";
import { resourceCalendar } from "./leadtime.ts";

const EPS = 1e-9;
/** What keeps fewer days than this has its place first of the runs for one day. */
const SHORT_LIFE = 7;
/** The hour a planning day begins at: that of the first shift, where a night shift finishes what the day before began. */
export function dayTurns(ds: Data): number {
  let turn = 24, night = false;
  for (const r of ds.resources) for (let d = 0; d < 14; d++) for (const [a, b] of dayCapacity(r, resourceCalendar(ds, r.id), ds.settings.planning_start + d, ds.day_start_hour).windows) {
    if (a < 24) turn = Math.min(turn, a); // after midnight a night shift comes back from its break: no shift begins there
    night ||= b > 24 + EPS;
  }
  return night ? turn % 24 : 0;
}

export interface Peg { kind: "on_hand" | "receipt" | "co_product" | "order" | "follow_up"; supply: string; qty: number; last?: Day }
/** What somebody needs: `held` from supplies that are for nobody else, the rest from what the place has. */
/** Whose turn it is before anybody's day counts: what an order was promised, then the other orders, then what is only forecast, then
 *  what only fills up a store. */
export type Claim = 0 | 1 | 2 | 3;
export interface Want { id: string; node: Node; date: Day; qty: number; held: Peg[]; seq?: number | null; until?: Day; own?: boolean } // until: how long its goods have to be good; own: only from supplies that are for nobody else
/** A customer's part of a want. */
export interface Turn { want: Want; qty: number; on: Day; priority: number; claim: Claim }
export interface Job {
  id: string;
  kind: "make" | "transfer" | "buy" | "other"; // other: its dates are not ours to change
  firm: boolean;
  frozen: boolean;
  node: Node;
  qty: number;
  start: Day;
  hour?: number; // when a firm run begins: its day, and its hour where the Schedule or the plan gave one
  hours?: Map<number, { from: number; to: number; unit: number }>; // when each of its steps begins and ends, and on which unit of its machine, where the Schedule gave it its dates
  /** Comes in, as planned; more than one when it comes in parts. */
  comes: [Day, number, Day?][];
  gives: { node: Node; qty: number; free: boolean; kind: Peg["kind"] }[];
  keeps: number | null; // days its goods are good for, where that is followed
  wants: Want[];
  /** Who the plan made it for: an order that uses it, or a day it has to be there. `on`: the day it was promised for. */
  serves: { order: string | null; day: Day; on: Day; priority: number; claim: Claim; qty: number }[];
  opt: SupplyOption | null;
  ps: ProductionSource | null;
  machines: Record<string, string>; // the ones a released run was given
  /** The smallest part of it that can be made on its own, and in what steps. Null: it is made in one go. */
  parts: { least: number; step: number } | null;
  half?: string; // the run it is the second part of
  of?: string; // the shipment it is a later part of
}
interface Lot { supply: string; kind: Peg["kind"]; hr: number; day: Day; out: Day; left: number; last?: Day }
/** Goods for somebody, there on `day`, `made` the day before that when they were finished in the course of it. */
export interface Draw { want: string; supply: string; kind: Peg["kind"]; qty: number; day: Day; last?: Day; made: Day }
export interface Step extends Slot { seq: number; hours: number; labor: string | null; labor_hours: number; tools: string[] }
export interface Done {
  start: Day; due: Day; ready: Day; out: Day;
  end: number; // the hour the work is done, or the lead time over
  moved: boolean; // not the dates of the plan
  steps: Step[];
  windows: Map<number, Day>; // the day each step begins
  lots: [Day, number, Day | undefined, Day][]; // the morning it is there, how much, how long it keeps, the day a customer can have it
  waits: { want: string; day: Day } | null; // the part it waited for longest
  missing: boolean; // a part of it never comes
  wanted?: Day; // a purchase: the day it is used, when that is later than planned
  runs?: Run[]; // a firm order that is worked in more than one go, because a part of it comes later
}
/** One go of a firm order: how much, and when. */
export interface Run { qty: number; start: Day; due: Day; ready: Day; out: Day; end: number; steps: Step[] }
interface Taker { run: boolean; hr: number; day: Day } // the run or load that takes something, and when it begins
interface Need { hr: number; day: Day; sale?: true } // sale: a customer has it the day it is made
interface Move { seq: number; on: string[]; setup: number; work: number; tools: string[]; labor: string | null; labor_hours: number; days: number | null; queue: number }

/** When a run has to be done, and its place among those of the same day: the one that matters more, then the one whose customer wants the goods first. */
interface Rank { j: Job | null; t?: Turn; claim: Claim; by: number; on: Day; day: number; urgent: number; wanted: Day; nth: number }
/** How a plan is made, where making it a second time in another way is better for the customers: long runs begin `sooner` working days before the
 *  days the company keeps in hand; `whole`: what was promised stays in one run or load with the rest of it; `inLine`: it has its turn by its day, not before everybody else's;
 *  `byHour`: looking back from the last day, what has to be done last gets its place first, whoever it is for; `asGiven`: firm runs go first, in the order of the days and hours they were given;
 *  `refilled`: the day from which a place keeps its reserve again, where it would take the parts of a customer who is late;
 *  `leaves`: a load that was promised has its turn by the day it has to leave, not by the day it is there;
 *  `gaps`: a run that is late in one go has the part of it that is in time go into the gap before it;
 *  `first`: a run whose goods go into another run makes what the parts that are there allow too, as one for a customer does; and what any run can make
 *    first is looked at once more when all that makes its parts has its place: they can come later than it seemed;
 *  `oneGo`: a firm run waits for the last of its parts;
 *  `apart`: runs that were made firm as they were cut then: pieces like those stay as they are, or all pieces do;
 *  `anew`: what is made for a later day and all needed then stays there, and one more is made for who needs it sooner. */
export type Way = { apart: { node: Node; source: string | null; qty: number; start: Day | null }[] | "all"; sooner: number; whole: boolean; inLine: boolean; byHour: boolean; asGiven: boolean; refilled: Map<Node, Day> | null; anew: boolean; oneGo: boolean; first: boolean; leaves: boolean; gaps: boolean };
/** Looking back from the last day, what goes off gets its place first of those for one day: the others can be made sooner, it can't. */
const fromLast = (a: Rank, b: Rank) => (a.claim - b.claim || a.day - b.day || Number(goesOff(a)) - Number(goesOff(b)) || inTurn(a, b));
const goesOff = (r: Rank) => r.j?.kind === "make" && r.j.keeps !== null && r.j.keeps < SHORT_LIFE;
const inTurn = (a: Rank, b: Rank) => a.claim - b.claim || a.day - b.day || a.urgent - b.urgent || a.by - b.by || a.wanted - b.wanted || firmOf(a) - firmOf(b) || hourOf(a) - hourOf(b) || a.nth - b.nth; // of one order's runs the firm one first: its parts are its own
const hour = (j: Job) => j.hour ?? 0;
const firmOf = (r: Rank) => (r.j?.firm ? 0 : 1);
const hourOf = (r: Rank) => r.j?.hour ?? 1e9;
/** The last in turn first. */
class Heap {
  private list: Rank[] = [];
  private byHour: boolean;
  constructor(byHour: boolean) {
    this.byHour = byHour;
  }
  private order = (a: Rank, b: Rank) => (this.byHour && a.by - b.by) || fromLast(a, b);
  push(r: Rank): void {
    const { list } = this;
    let i = list.push(r) - 1;
    for (let up = (i - 1) >> 1; i > 0 && this.order(list[up], list[i]) < 0; i = up, up = (i - 1) >> 1) [list[i], list[up]] = [list[up], list[i]];
  }
  pop(): Rank | undefined {
    const { list } = this, top = list[0], end = list.pop();
    if (!end || !list.length) return top;
    list[0] = end;
    for (let i = 0; ;) {
      let k = i;
      for (const c of [2 * i + 1, 2 * i + 2]) if (c < list.length && this.order(list[c], list[k]) > 0) k = c;
      if (k === i) return top;
      [list[i], list[k]] = [list[k], list[i]];
      i = k;
    }
  }
}

/** Good long enough for whoever takes it. */
const keeps = (lot: Lot, until?: Day) => lot.last === undefined || until === undefined || lot.last >= until;
/** What comes the morning after is not there on the day, though the day's last shift ends at that hour. */
const there = (lot: Lot, need: Need) => lot.hr <= need.hr + 1e-6 && lot.out <= need.day;

export class Fit {
  readonly done = new Map<string, Done>();
  draws: Draw[] = [];
  readonly machines: Machines;
  readonly turn: number;
  private shelves = new Map<Node, { lots: Lot[]; jobs: Job[] }>();
  private held = new Map<string, Lot[]>();
  private under = new Set<string>();
  private lastly: Job[] = [];
  private group: Map<string, string>;

  private ds: Data;
  private jobs: Map<string, Job>;
  private beyond: Day;
  private follows: Map<string, Want>;
  private divide: (j: Job, first: number, second?: number) => Job;
  private unite: (j: Job, rest: Job) => void;

  /** `divide` leaves `first` of a planned run and gives the rest back as a run of its own; `unite` makes the two one order again. */
  constructor(ds: Data, jobs: Map<string, Job>, stock: { node: Node; id: string; qty: number; last?: Day }[], beyond: Day, follows: Map<string, Want>, divide: (j: Job, first: number, second?: number) => Job, unite: (j: Job, rest: Job) => void, way: Way) {
    this.divide = divide;
    this.unite = unite;
    this.way = way;
    this.ds = ds;
    this.jobs = jobs;
    this.beyond = beyond;
    this.follows = follows;
    this.origin = ds.settings.planning_start;
    this.turn = dayTurns(ds);
    this.machines = new Machines(ds, this.origin, this.turn);
    this.group = new Map(ds.products.map((p) => [p.id, p.setup_group || p.family || p.id]));
    for (const s of stock) this.shelf(s.node).lots.push({ supply: s.id, kind: "on_hand", hr: -1, day: this.origin, out: this.origin, left: s.qty, last: s.last });
    for (const j of jobs.values()) for (const g of j.gives) if (g.free) this.shelf(g.node).jobs.push(j);
    for (const s of this.shelves.values()) s.jobs.sort((a, b) => this.last(a) - this.last(b));
  }
  private origin: Day;
  private way: Way;
  /** Whether a run or load was taken apart because only a part of it was promised. */
  cutForPromise = false;
  /** Whether a run is late that could have been in time in part, in a gap that is too short for all of it. */
  gapLeft = false;
  /** Whether a run waited for the last of its parts that could have made a part of it before: its goods go into another run, or its parts came later
   *  than it seemed when it was settled that it is made in one go. */
  firstLeft = false;
  private backed = new Map<string, number>(); // runs held back to their last moment, and how many hours sooner they could have begun
  private dueBy = new Map<string, { hr: number; day: Day }>(); // the hour a run has to be done by, and the day its goods have to be there
  /** By how many days a run is late that comes after one held back to its last moment, or waits for what that one makes. 0: none is, or next to none
   *  of the many that are late (under 1 in 100). */
  lateBehind = 0;
  private last = (j: Job) => j.comes.at(-1)![0];
  private shelf(node: Node) {
    return this.shelves.get(node) ?? this.shelves.set(node, { lots: [], jobs: [] }).get(node)!;
  }
  /** The first hour of a day, and the day an hour is on; `end`: the day something done by then was done on. */
  private morning = (d: Day) => (d - this.origin) * 24 + this.turn;
  private dayOf = (hr: number) => this.origin + Math.max(0, Math.floor((hr - this.turn + 1e-6) / 24));
  private dayDone = (hr: number) => this.origin + Math.max(0, Math.floor((hr - this.turn - 1e-6) / 24));

  run(turns: Turn[]): this {
    // what is fixed keeps the days it has, and the turn: of two that begin on one day the one with the earlier hour goes first, then the one that is done first
    this.keepPlaces();
    for (const j of [...this.jobs.values()].filter((x) => x.frozen && x.kind === "make").sort((a, b) => a.start - b.start || hour(a) - hour(b) || this.last(a) - this.last(b))) this.settle(j, null); // (one that makes parts of another has its place by then)
    this.settleRests();
    for (const j of this.jobs.values()) if (j.frozen) this.settle(j, null); // a load that leaves today; any other has its turn by the day the customer wants its goods
    this.lookBack();
    if (this.way.asGiven) for (const j of [...this.jobs.values()].filter((x) => x.firm && x.kind === "make").sort((a, b) => hour(a) - hour(b))) this.settle(j, null);
    this.settleRests();
    this.rests = null;
    // the run that has to be done first goes first, of two for one day the one for whom it matters more
    // and so with the customers: who wants it first, then who matters more
    turns.forEach((t, i) => this.ranks.push({ j: null, t, claim: t.claim, by: this.morning(t.on + 1), on: t.on, day: t.on + 1 - this.origin, urgent: t.priority, wanted: t.on, nth: this.jobs.size + i }));
    this.ranks.sort(inTurn);
    for (const { j } of [...this.ranks]) if (j) (this.promisedFirst(j), this.reserveLast(j));
    for (let i = 0; i < this.ranks.length; i++) {
      const { j, t, by, on, claim } = this.ranks[(this.at = i)];
      if (!j) { this.serve(t!); continue; }
      if (j.kind === "transfer") this.inTurns(j, this.ranks[i], i);
      if (claim > 0 && j.kind === "make") this.makeWay(j, { hr: by, day: on });
      this.settle(j, { hr: by, day: on });
      const d = claim === 0 && j.kind === "make" && !j.firm && j.keeps === null && j.gives.length === 1 && j.gives[0].free && this.margins(j).lead === null ? this.done.get(j.id) : undefined;
      if (d?.steps.length && !d.missing) this.promisedRuns.unshift(j); // the one promised for the last day makes way first
    }
    // what no customer waits for: each when the plan has it
    const rest = [...this.jobs.values()].filter((j) => !this.done.has(j.id)).sort((a, b) => a.start - b.start || this.last(a) - this.last(b));
    for (const j of rest) this.settle(j, null);
    this.together();
    this.handOut();
    this.fresh();
    this.lateBehind = this.behindHeld();
    for (const j of this.lastly) this.book(j, this.moves(j), this.morning(j.start), null, this.moves(j).map(() => -Infinity));
    this.oneRun();
    this.oneOrder();
    // the plan is made: what is tried on the machines after this (`roomLater`) moves no changeover of it
    for (const d of this.done.values()) for (const x of [d, ...(d.runs ?? [])]) x.steps = x.steps.map((s) => ({ ...s }));
    return this;
  }
  /** While what is fixed gets its place: what is left of a run whose last parts come later. It goes where the others leave room. */
  private rests: Job[] | null = [];
  private settleRests(): void {
    for (let j = this.rests!.shift(); j; j = this.rests!.shift()) this.settle(j, null);
  }
  private behindHeld(): number {
    const held = new Map<string, { start: number; end: number; by: number }[]>(); // by machine
    let late = 0, all = 0, behind = 0, forParts = 0, from: Map<string, Draw[]> | null = null;
    const known = new Map<string, number>();
    /** By how many hours a run was held back, or one before it on its machine, or the one that makes what it waited for. */
    const heldBy = (id: string): number => {
      const d = this.done.get(id), before = (d?.steps ?? []).flatMap((s) => (held.get(s.resource) ?? []).filter((h) => h.start < s.start).map((h) => h.by));
      return Math.max(this.backed.get(id) ?? -Infinity, ...before, madeLate(d?.waits?.want ?? ""));
    };
    /** The same for the runs that make the part that came last. */
    const madeLate = (want: string): number => {
      if (known.has(want)) return known.get(want)!;
      known.set(want, -Infinity);
      const got = (from ??= group(this.draws, (g) => g.want)).get(want) ?? [], day = Math.max(...got.map((g) => g.day));
      const by = Math.max(-Infinity, ...got.filter((g) => g.day === day).map((g) => heldBy(g.supply)));
      known.set(want, by);
      return by;
    };
    for (const [id, by] of this.backed) for (const s of this.done.get(id)?.steps ?? []) (held.get(s.resource) ?? held.set(s.resource, []).get(s.resource)!).push({ start: s.start, end: s.end, by });
    for (const [id, due] of held.size ? this.dueBy : []) {
      const d = this.done.get(id);
      if (!d || d.missing || !d.steps.length) continue;
      const { cal, lead } = this.margins(this.jobs.get(id)!), over = Math.max(d.end - due.hr, lead === null ? 0 : (d.out - due.day) * 24); // (with a lead time in days it is late too when those run on)
      if (over <= 1e-6) continue;
      all++;
      const days = Math.ceil(over / 24 - 1e-6), waited = (from: Day) => d.steps[0].start - this.morning(from) < over;
      // (what one was held back makes up for the delay, or would have made room for this one before its day; else it would be late without that too)
      if (!(d.waits && waited(d.waits.day)) && d.steps.some((s) => held.get(s.resource)?.some((h) => h.start < s.start && (h.by >= over - 1e-6 || h.by + due.hr - h.end >= s.end - s.start)))) (behind++, late = Math.max(late, days));
      // (late for its parts: they come by the day, and a weekend can lie between)
      else if (d.waits && waited(cal.nextWorkday(d.waits.day)) && madeLate(d.waits.want) + 72 >= over) (behind++, forParts = Math.max(forParts, days));
    }
    return behind * 100 < all ? 0 : late || forParts;
  }
  /** The hour each run has to be done by for the runs after it to be in time too: from the last day back to today, each run just before the
   *  next one on its machine. Before a peak that is sooner than its own date, else the machine would stand still now and be short then. */
  private lookBack(): void {
    const { starts, claims, wanted } = this, waiting = new Map<string, number>(), makes = new Map<string, string[]>(), on = new Map<string, { at: number; product: string }[]>(), queue = new Heap(this.way.byHour), crews = new Crews(this.machines.crews.shifts);
    for (const j of this.jobs.values()) {
      waiting.set(j.id, j.serves.filter((s) => s.order && this.jobs.has(s.order)).length);
      for (const s of j.serves) if (s.order && this.jobs.has(s.order)) (makes.get(s.order) ?? makes.set(s.order, []).get(s.order)!).push(j.id);
    }
    const nth = new Map([...this.jobs.values()].map((j, i) => [j, i])), add = (j: Job) => {
      const r = this.rankOf(j, nth.get(j)!);
      claims.set(j.id, r.claim);
      this.urgent.set(j.id, r.urgent);
      wanted.set(j.id, r.wanted);
      queue.push(r);
    };
    for (const j of this.jobs.values()) if (!waiting.get(j.id)) add(j);
    for (let next = queue.pop(); next; next = queue.pop()) {
      const { by } = next, j = next.j!, day = this.dayOf(by);
      this.ranks.push(next);
      if (j.kind === "make") this.begins.set(j.id, this.backTo(j, by, next.on, on, crews));
      starts.set(j.id, j.kind === "make" ? this.begins.get(j.id)! : by < 0 || day >= this.last(j) || j.kind === "other" || j.firm ? this.morning(j.start) : this.morning(schedule(this.ds, j.opt!, j.qty, { available: day }).start_date));
      for (const id of makes.get(j.id) ?? []) {
        waiting.set(id, waiting.get(id)! - 1);
        if (!waiting.get(id)) add(this.jobs.get(id)!);
      }
    }
  }
  private rankOf(j: Job, nth: number): Rank {
    const same = j.kind === "make" && !this.idle(j) ? 1 : 0, from = (s: Job["serves"][number]) => this.from(j, s);
    const claim = Math.min(3, ...j.serves.map((s) => this.whose(j, s))) as Claim, first = j.serves.filter((s) => this.whose(j, s) === claim); // a run for several has the place of the one that goes first
    const by = Math.min(this.morning(this.last(j) + same), ...j.serves.map(from)), asked = first.length ? Math.min(...first.map((s) => from(s) + this.promisedLater(s))) : by;
    const reserve = !j.firm && claim < 3 && j.serves.reduce((q, s) => q + s.qty, 0) < j.qty - EPS; // the rest of it only fills a store: that gives it no earlier turn
    const turn = reserve || (claim === 0 && first.length < j.serves.length) || first.some((s) => this.promisedLater(s) > 0) ? asked : by;
    this.behind.set(j.id, Math.max(0, turn - by));
    const on = Math.min(this.last(j), ...j.serves.map((s) => (s.order ? this.dayOf(from(s)) : s.day))); // the day its goods are to be there: work done during the day a customer comes is in time, what still has to be received or takes its days is not
    const leaves = this.way.leaves && claim === 0 && j.kind === "transfer" && j.opt ? schedule(this.ds, j.opt, j.qty, { available: this.dayOf(turn) }).start_date - this.origin : null;
    return { j, claim, by, on, day: leaves ?? Math.ceil((turn - this.turn) / 24 - 1e-6), urgent: Math.min(9, ...first.map((s) => (s.order ? this.urgent.get(s.order) : undefined) ?? s.priority)),
      wanted: Math.min(...first.map((s) => (s.order ? this.wanted.get(s.order) : undefined) ?? s.day)), nth };
  }
  /** The second part of a run has a turn of its own: what it is for may matter less than what the first part is for. False: it is its turn now. */
  private waitsItsTurn(rest: Job): boolean {
    const now = this.ranks[this.at], r = now && this.rankOf(rest, now.nth);
    if (!r || inTurn(r, now) <= 0) return false;
    let k = this.at + 1;
    while (k < this.ranks.length && inTurn(this.ranks[k], r) < 0) k++;
    this.ranks.splice(k, 0, r);
    return true;
  }
  /** A run in two: the first `go` of it for those whose turn is first. */
  private split(j: Job, go: number): Job {
    const all = j.serves.map((s) => ({ ...s, turn: this.whose(j, s), from: this.from(j, s) })).sort((a, b) => a.turn - b.turn || a.from - b.from || a.priority - b.priority), rest = this.divide(j, go);
    let left = go;
    [j.serves, rest.serves] = [[], []];
    for (const { turn: _turn, from: _from, ...s } of all) {
      const n = Math.min(left, s.qty);
      left -= n;
      if (n > EPS) j.serves.push({ ...s, qty: n });
      if (s.qty - n > EPS) rest.serves.push({ ...s, qty: s.qty - n });
    }
    this.begins.set(rest.id, this.begins.get(j.id) ?? 0);
    this.latest.set(rest.id, this.latest.get(j.id) ?? Infinity);
    this.jobs.set(rest.id, rest);
    for (const g of rest.gives) if (g.free) this.shelf(g.node).jobs.splice(this.shelf(g.node).jobs.indexOf(j) + 1, 0, rest);
    return rest;
  }
  /** What was promised goes before what was not, in one run too: that part of it is a run of its own. */
  private promisedFirst(j: Job): void {
    if (j.kind !== "make" || j.firm || !j.parts || this.done.has(j.id) || j.serves.every((s) => this.whose(j, s) > 0) || j.serves.every((s) => this.whose(j, s) === 0)) return;
    const { least, step } = j.parts, q = j.serves.reduce((sum, s) => sum + (this.whose(j, s) === 0 ? s.qty : 0), 0), go = Math.max(least, Math.ceil(q / step - 1e-6) * step);
    if (go <= EPS || go > j.qty - Math.max(least, EPS)) return;
    const day = () => this.dayOf(Math.min(...j.serves.map((s) => this.from(j, s)))), was = day();
    this.apart(j, go);
    // its day is that of who was promised, not that of the first customer of the whole run: the days before are for the others
    const later = day() - was, at = this.ranks.findIndex((r) => r.j === j);
    if (later <= 0 || this.way.whole) return;
    this.cutForPromise = true;
    j.start += later;
    j.comes = j.comes.map(([d, q, last]) => [d + later, q, last]);
    const [{ nth }] = this.ranks.splice(at, 1), own = this.rankOf(j, nth);
    const begin = this.backTo(j, own.by, own.on, new Map(), new Crews(this.machines.crews.shifts));
    this.begins.set(j.id, begin);
    j.start = Math.max(j.start, this.dayOf(this.inHand(this.margins(j).cal, begin)));
    this.ranks.splice(this.placeOf(own, 0), 0, own);
  }
  /** Where that turn comes among those from `k` on. */
  private placeOf(r: Rank, k: number): number {
    while (k < this.ranks.length && inTurn(this.ranks[k], r) < 0) k++;
    return k;
  }
  /** What a run makes for the reserve doesn't hold up a customer who comes later and needs its machine: that part waits for its turn, after the customers. */
  private reserveLast(j: Job): void {
    if (j.kind !== "make" || j.firm || !j.parts || this.done.has(j.id) || !j.serves.length) return;
    const { least, step } = j.parts, q = j.serves.reduce((sum, s) => sum + s.qty, 0), go = Math.max(least, Math.ceil(q / step - 1e-6) * step);
    if (go > j.qty - Math.max(least, EPS)) return;
    const steps = this.moves(j), on = new Set(steps.flatMap((s) => s.on)), end = this.forward(j, steps, Math.max(this.morning(this.origin), this.begins.get(j.id) ?? 0))?.end ?? Infinity, at = this.ranks.findIndex((r) => r.j === j);
    if (this.ranks.some(({ j: x, claim }, i) => i > at && claim < 3 && x?.kind === "make" && (this.begins.get(x.id) ?? Infinity) < end && this.moves(x).some((s) => s.on.some((id) => on.has(id))))) this.apart(j, go);
  }
  /** A run in two, each with its turn. */
  private apart(j: Job, go: number): void {
    const at = this.ranks.findIndex((r) => r.j === j), rest = this.rankOf(this.split(j, go), this.ranks[at].nth);
    let k = at + 1;
    while (k < this.ranks.length && inTurn(this.ranks[k], rest) < 0) k++;
    this.ranks.splice(k, 0, rest);
  }
  private from = (j: Job, s: Job["serves"][number]) => (s.order ? this.starts.get(s.order) : undefined) ?? this.morning(s.day + (s.order || j.kind !== "make" || this.idle(j) ? 0 : 1)); // work done on the day itself is in time for a customer
  /** By how many hours its turn is behind its date, because the customer was promised a later day. */
  private promisedLater = (s: Job["serves"][number]) => (s.order ? this.behind.get(s.order) ?? 0 : (s.on - s.day) * 24);
  private behind = new Map<string, number>();
  private whose = (j: Job, s: Job["serves"][number]): Claim => {
    const c = s.order ? this.claims.get(s.order) ?? 1 : s.claim;
    return c === 2 && j.kind !== "transfer" ? 1 : c; // orders go before the forecast in handing out what is made, not in making it
  };
  private starts = new Map<string, number>();
  private claims = new Map<string, Claim>();
  private wanted = new Map<string, Day>();
  private urgent = new Map<string, number>(); // what a run needs matters as much as the run
  private at = 0; // whose turn it is
  private ranks: Rank[] = [];
  private latest = new Map<string, number>();
  private begins = new Map<string, number>();
  private idle = (j: Job) => !this.moves(j).some((s) => s.days || (s.on.length && s.setup + s.work > EPS)); // only a lead time in days, or none
  private backTo(j: Job, by: number, day: Day, on: Map<string, { at: number; product: string }[]>, crews: Crews): number {
    const { cal, lead } = this.margins(j), { product } = j.ps!;
    // a lead time in days: each step begins by the day it has in there, however few hours it takes
    const dated = lead === null || by <= 0 ? null : this.dated(j, { available: day });
    let at = by <= 0 ? by : this.doneBy(j, { hr: by, day });
    let done = at, rests = this.margins(j).queue;
    for (const s of this.moves(j).reverse()) {
      if (s.queue && at > 0) at = this.morning(cal.addWorkdays(cal.prevWorkday(this.dayOf(at)), -s.queue)); // (wanted on a day off, it is there the working day before)
      if (s.days && at > 0) at = this.morning(cal.addWorkdays(cal.prevWorkday(this.dayOf(at) - 1), 1 - s.days));
      if (s.days !== null || s.setup + s.work <= EPS) continue;
      const begin = dated?.ops.has(s.seq) ? this.morning(dated.ops.get(s.seq)!) : Infinity;
      let best: { unit: { at: number; product: string }; start: number; end: number; worked: number; crew?: [Asks, Days] } | null = null;
      for (const id of s.on) {
        const units = on.get(id) ?? on.set(id, this.machines.unitsOf(id).map(() => ({ at: Infinity, product: "" }))).get(id)!;
        for (const [n, unit] of units.entries()) {
          const hours = this.machines.hours(id, n), setup = unit.product === product ? 0 : s.setup;
          let end = this.machines.limited(id) ? Math.min(at, unit.at) : at;
          const asks = end <= 0 ? null : this.machines.crews.shifts.asks(id, s.labor, s.labor_hours, s.work, s.tools), back = () => {
            const run = asks && end > 0 ? crews.before(hours, end, s.work, asks) : null;
            return { run, start: end <= 0 ? end - s.work : (asks ? run && hours.back(run.start, setup) : hours.back(end, s.work + setup)) ?? -s.work };
          };
          let { run, start } = back();
          if (start > begin + 1e-6) {
            if (asks) while (start > begin + 1e-6) (end -= 24, { run, start } = back());
            else [start, end] = [begin, begin <= 0 ? begin + s.work + setup : hours.done(begin, s.work + setup) ?? end];
          }
          if (!best || start > best.start) best = { unit, start, end, worked: rests && end > 0 ? hours.back(end, 1e-3) ?? end : end, crew: asks && run ? [asks, run.days] : undefined };
        }
      }
      if (!best) continue;
      // (the days it waits after its last step are working days: back over a weekend they are not as many hours)
      done = rests && at > best.end && best.end > 0 ? Math.min(done, this.later(cal, best.worked, rests)) : done - (at - best.end);
      rests = 0;
      if (best.crew) crews.take(...best.crew);
      Object.assign(best.unit, { at: best.start, product });
      at = best.start;
    }
    this.latest.set(j.id, done);
    return dated ? Math.min(at, this.morning(dated.start)) : at;
  }
  private serve(turn: Turn): void {
    const held = turn.want.held.length > 0, got = this.obtain(turn.want, turn.qty, { hr: this.morning(turn.on + 1), day: turn.on, sale: true });
    if (turn.claim === 0 && !((this.promised.get(turn.want.id)?.on ?? Infinity) <= turn.on)) this.promised.set(turn.want.id, turn);
    if (!held) (this.sold.get(turn.want.node) ?? this.sold.set(turn.want.node, []).get(turn.want.node)!).push({ turn, got });
  }
  private sold = new Map<Node, { turn: Turn; got: Draw[] }[]>();
  /** Now that every run has its day, what the customers of a place get is handed out once more in the same turn: a small run made in a gap
   *  can be there before the one made for somebody whose turn is sooner. When one of them gets his too late, what nobody has yet is handed out too. */
  private handOut(): void {
    const gone = new Set<Draw>();
    for (const [node, list] of this.sold) {
      const late = list.some(({ turn, got }) => got.some((g) => g.made > turn.on)), over = late ? this.shelf(node).lots.filter((l) => l.left > EPS && l.out < this.beyond) : [];
      if (list.length < 2 && !over.length) continue;
      const lots = [...over.map((l) => ({ ...l })), ...list.flatMap(({ got }) => got.map((g): Lot => ({ supply: g.supply, kind: g.kind, hr: this.hours.get(g)!, day: g.day, out: g.made, left: g.qty, last: g.last })))].sort((a, b) => a.hr - b.hr || a.out - b.out);
      const now: Draw[] = [], when: number[] = [];
      for (const [at, { turn, got }] of list.entries()) for (let q = got.reduce((sum, g) => sum + g.qty, 0); q > EPS;) {
        const need: Need = { hr: this.morning(turn.on + 1), day: turn.on, sale: true }, old = this.goesFirst(lots, need, turn.want.until, (day) => list.reduce((sum, x, i) => sum + (i > at && x.turn.on <= day ? x.turn.qty : 0), 0));
        const lot = old?.lot ?? this.pick(lots, need, turn.want.until);
        if (!lot) { now.length = 0; break; }
        const n = Math.min(q, old?.spare ?? lot.left), had = now.at(-1);
        lot.left -= n;
        q -= n;
        if (had && had.want === turn.want.id && had.supply === lot.supply && had.made === lot.out && had.last === lot.last) had.qty += n;
        else (now.push({ want: turn.want.id, supply: lot.supply, kind: lot.kind, qty: n, day: lot.out, last: lot.last, made: lot.out }), when.push(lot.hr));
      }
      if (Math.abs(now.reduce((sum, g) => sum + g.qty, 0) - list.reduce((sum, x) => sum + x.got.reduce((t, g) => t + g.qty, 0), 0)) > 1e-6) continue; // goods that go off: it stays as it was
      for (const { got } of list) for (const g of got) gone.add(g);
      now.forEach((g, i) => { this.draws.push(g); this.hours.set(g, when[i]); });
    }
    if (gone.size) this.draws = this.draws.filter((g) => !gone.has(g));
  }
  /** A shipment short of goods takes them for the first day it is for; what it carries for later days has its turn then, so that
   *  one place doesn't get two weeks' goods while another has none today. */
  private inTurns(j: Job, rank: Rank, at: number): void {
    const w = j.wants[0], told = j.serves.some((s) => this.whose(j, s) === 0), its = j.serves.filter((s) => !told || this.whose(j, s) === 0), day = Math.min(...its.map((s) => s.day)); // what was promised first
    const now = its.filter((s) => s.day === day), first = now.reduce((sum, s) => sum + s.qty, 0);
    if (j.firm || this.done.has(j.id) || w.held.length || !j.gives[0].free || first <= EPS || first >= j.qty - EPS) return;
    const share = first / j.qty, left = j.serves.filter((s) => !now.includes(s)), next = left.length ? Math.min(...left.map((s) => s.day)) : day + 7, of = j.of ?? j.id;
    // (what nobody was promised never goes in front with what was: that part has its own turn)
    const mixed = told && left.some((s) => this.whose(j, s) > 0);
    if (mixed) this.cutForPromise = true;
    if (!(mixed && !this.way.whole) && this.soonest(w, this.morning(j.start)) <= this.morning(j.start) && !this.shortOf(w, this.morning(j.start), at, rank, rank.day + next - day)) return;
    const cut = (x: Job, part: number, extra: Partial<Job>): Job => Object.assign(x, { qty: x.qty * part, comes: x.comes.map(([d, q, last]) => [d, q * part, last]), gives: x.gives.map((g) => ({ ...g, qty: g.qty * part })) }, extra);
    const rest = cut({ ...j }, 1 - share, { id: `${of}#${this.parts.length}`, of, serves: left, wants: [{ ...w, qty: w.qty * (1 - share) }] });
    cut(j, share, { wants: [{ ...w, qty: w.qty * share }] });
    this.parts.push(rest);
    this.jobs.set(rest.id, rest);
    const shelf = this.shelf(j.gives[0].node).jobs;
    shelf.splice(shelf.indexOf(j) + 1, 0, rest);
    const r: Rank = { ...rank, j: rest, by: rank.by + 24 * (next - day), day: rank.day + next - day, claim: Math.min(2, ...left.map((s) => this.whose(j, s))) as Claim, urgent: Math.min(9, ...left.map((s) => s.priority)) };
    let k = at + 1;
    while (k < this.ranks.length && inTurn(this.ranks[k], r) < 0) k++;
    this.ranks.splice(k, 0, r);
  }
  /** Whether taking all of `w` now leaves too little for those whose turn comes before `day`: what it carries for later can wait then. */
  private shortOf(w: Want, by: number, at: number, rank: Rank, day: number): boolean {
    let left = (this.shelves.get(w.node)?.lots ?? []).reduce((sum, l) => sum + (l.hr <= by && keeps(l, w.until) ? l.left : 0), 0) - w.qty;
    for (let k = at + 1; k < this.ranks.length && this.ranks[k].claim === rank.claim && this.ranks[k].day < day; k++) {
      const { j, t } = this.ranks[k];
      if (t ? t.want.node === w.node : j!.wants.length > 0 && !this.done.has(j!.id)) left -= t ? t.qty : j!.wants.reduce((sum, x) => sum + (x.node === w.node ? x.qty : 0), 0);
      if (left < -EPS) return true;
    }
    return false;
  }
  private parts: Job[] = [];
  /** The parts of a shipment are one again. */
  private together(): void {
    for (const p of this.parts) {
      const d = this.done.get(p.id)!, all = this.done.get(p.of!)!, later = d.ready > all.ready, j = this.jobs.get(p.of!)!;
      this.done.set(p.of!, { ...(later ? d : all), start: Math.min(d.start, all.start), moved: d.moved || all.moved, waits: later ? d.waits ?? all.waits : all.waits ?? d.waits,
        missing: d.missing || all.missing, windows: d.start < all.start ? d.windows : all.windows, lots: [...all.lots, ...d.lots].sort((a, b) => a[0] - b[0]) });
      j.qty += p.qty;
      this.jobs.delete(p.id);
      this.done.delete(p.id);
    }
  }
  /** A firm order stays one order, however many times its machine is set up for it: its goods come as each run of it is done. */
  private oneOrder(): void {
    const runs = group([...this.jobs.values()].filter((j) => j.kind === "make" && j.firm), (j) => j.half ?? j.id), name = new Map<string, string>(), wants = new Map<string, string>();
    for (const [id, list] of runs) {
      if (list.length < 2) continue;
      const j = this.jobs.get(id)!, all = list.map((x) => ({ x, d: this.done.get(x.id)! })).sort((a, b) => (a.d.steps[0]?.start ?? this.morning(a.d.start)) - (b.d.steps[0]?.start ?? this.morning(b.d.start)));
      const max = (f: (d: Done) => number) => Math.max(...all.map(({ d }) => f(d))), last = all.reduce((a, b) => (b.d.ready >= a.d.ready ? b : a)), waits = last.d.waits ?? [...all].reverse().find(({ d }) => d.waits)?.d.waits ?? null, windows = new Map<number, Day>();
      for (const { d } of all) for (const [seq, on] of d.windows) windows.set(seq, Math.min(on, windows.get(seq) ?? Infinity));
      for (const { x } of all) if (x !== j) {
        name.set(x.id, id);
        x.wants.forEach((w, i) => { wants.set(w.id, j.wants[i].id); j.wants[i].qty += w.qty; });
        j.qty += x.qty;
        j.gives = j.gives.map((g, i) => ({ ...g, qty: g.qty + x.gives[i].qty }));
        j.serves.push(...x.serves);
        j.comes.push(...x.comes);
        this.jobs.delete(x.id);
        this.done.delete(x.id);
      }
      this.done.set(id, { start: Math.min(...all.map(({ d }) => d.start)), due: max((d) => d.due), ready: max((d) => d.ready), out: max((d) => d.out), end: max((d) => d.end), moved: true, missing: all.some(({ d }) => d.missing),
        steps: all.flatMap(({ d }) => d.steps).sort((a, b) => a.start - b.start), windows, lots: all.flatMap(({ d }) => d.lots).sort((a, b) => a[0] - b[0]), waits: waits && { ...waits, want: wants.get(waits.want) ?? waits.want },
        runs: all.map(({ x, d: { start, due, ready, out, end, steps } }) => ({ qty: x === j ? 0 : x.qty, start, due, ready, out, end, steps })) });
      const d = this.done.get(id)!;
      d.runs![all.findIndex(({ x }) => x === j)].qty = j.qty - d.runs!.reduce((sum, x) => sum + x.qty, 0);
    }
    if (!name.size) return;
    for (const g of this.draws) (g.supply = name.get(g.supply) ?? g.supply, g.want = wants.get(g.want) ?? g.want);
    this.byWant = null;
  }

  // ---------------------------------------------------------------- one run again
  /** A run is cut where a part of it can be made before the last of its parts are there. Often they are all there by the time its machine is free: then
   *  the pieces stand one behind the other, for nothing. Those are one run again, wherever nobody gets anything later for it. */
  private oneRun(): void {
    const families = [...group([...this.jobs.values()].filter((j) => j.kind === "make" && (j.firm || this.way.apart !== "all")), (j) => j.half ?? j.id).values()].filter((l) => l.length > 1);
    if (!families.length) return;
    const from = group(this.draws, (g) => g.supply), to = group(this.draws, (g) => g.want), takes = new Map<string, Taker>(); // by want
    const begins = (d: Done) => d.steps[0]?.start ?? this.morning(d.start), apart = this.way.apart === "all" ? [] : [...this.way.apart];
    const isFirm = (j: Job) => {
      if (j.firm) return false; // its own runs, not orders that were made of a planned run
      const d = this.done.get(j.id)!, first = d.steps.length ? this.dayOf(Math.min(...d.steps.map((x) => x.start))) : d.start; // the Schedule shows the day its changeover begins
      const k = apart.findIndex((r) => r.node === j.node && r.source === j.ps!.id && (r.start === d.start || r.start === first) && Math.abs(r.qty - j.qty) <= 1e-6);
      return k >= 0 && apart.splice(k, 1).length > 0;
    };
    for (const j of this.jobs.values()) for (const w of j.wants) if (this.done.has(j.id)) takes.set(w.id, { run: j.kind === "make", hr: begins(this.done.get(j.id)!), day: this.done.get(j.id)!.start });
    for (const list of families) {
      const pieces = list.filter((j) => this.done.has(j.id) && !this.done.get(j.id)!.missing && !isFirm(j)).sort((a, b) => begins(this.done.get(a.id)!) - begins(this.done.get(b.id)!));
      const on = (j: Job) => this.done.get(j.id)!.steps.map((x) => `${x.resource}#${x.unit}`).join(), runs = new Map<string, Job>(); // the last one on each machine
      for (const next of pieces) {
        const at = on(next), run = runs.get(at), both = run && this.joined(run, next, from, to, takes), one = both || next;
        if (both) runs.delete(at); // whichever of the two names it has now, and wherever it is
        runs.set(on(one), one);
      }
    }
    this.byWant = null;
  }
  /** Two pieces of a run in one go, from the first hour of the first of them. Null: not without somebody getting his goods later. */
  private joined(a: Job, b: Job, from: Map<string, Draw[]>, to: Map<string, Draw[]>, takes: Map<string, Taker>): Job | null {
    const was = [this.done.get(a.id)!, this.done.get(b.id)!], had = was.flatMap((d) => d.steps), both: Job = { ...a, qty: a.qty + b.qty };
    const steps = this.moves(both).map((s) => ({ ...s, on: s.on.filter((id) => had.some((x) => x.seq === s.seq && x.resource === id)) }));
    if (a.wants.length !== b.wants.length || steps.some((s) => s.setup + s.work > EPS && s.days === null && !s.on.length)) return null;
    const back = this.machines.keep();
    for (const s of [...had].reverse()) this.machines.unbook(s, s.tools);
    const wants = a.wants.map((w, i) => [w, b.wants[i]]), here = steps.map(() => -Infinity);
    let begin = Math.max(this.morning(this.origin), was[0].steps[0]?.start ?? this.morning(was[0].start));
    for (const pair of wants) {
      const k = steps.findIndex((s) => s.seq === pair[0].seq), hr = Math.max(-Infinity, ...pair.flatMap((w) => (to.get(w.id) ?? []).map((g) => this.hours.get(g)!)));
      if (k >= 0) here[k] = Math.max(here[k], hr); else begin = Math.max(begin, hr);
    }
    const sum = (f: (s: Step) => number, list: Step[]) => list.reduce((t, s) => t + f(s), 0), waits = was[1].waits ? { ...was[1].waits, want: wants.find(([, w]) => w.id === was[1].waits!.want)?.[0].id ?? was[1].waits.want } : was[0].waits;
    let now: Omit<Done, "lots"> | null = null, put: [Draw, Omit<Lot, "supply" | "kind">, number][] | null = null, lots: Omit<Lot, "supply" | "kind">[] = [];
    this.book(both, steps, begin, waits, here, 1, Math.max(0, ...had.map((s) => s.until)), (_j, d, made) => {
      (now = d, lots = made);
      if (d.start === was[0].start && d.steps.length === was[0].steps.length && sum((s) => s.ot, d.steps) <= sum((s) => s.ot, had) + 1e-6 && this.noLater(both, was, d, lots)) put = this.sameFor([...(from.get(a.id) ?? []), ...(from.get(b.id) ?? [])], lots, takes);
    });
    const done = now as Omit<Done, "lots"> | null;
    if (!put || !done) {
      for (const s of done?.steps ?? []) this.machines.unbook(s, s.tools);
      for (const s of had) this.machines.book(s, this.moves(a).find((x) => x.seq === s.seq)!.setup, a.ps!.product, this.group.get(a.ps!.product)!, was[0].steps.includes(s) ? a.id : b.id, s.tools);
      back();
      return null;
    }
    // it keeps the name of the run that was cut, where that is one of the two
    const [j, rest] = b.half ? [a, b] : [b, a], gets: Draw[] = [], begins = done.steps[0]?.start ?? this.morning(done.start);
    const days = new Map((put as [Draw, unknown, number][]).map(([g]) => [g, g.day])), given = new Set<Draw>();
    for (const [g, l, qty] of put as [Draw, Omit<Lot, "supply" | "kind">, number][]) {
      const x: Draw = given.has(g) ? { ...g } : g;
      if (given.has(g)) this.draws.push(x); else given.add(g);
      Object.assign(x, { supply: j.id, qty, day: takes.has(g.want) ? Math.max(l.out, Math.min(days.get(g)!, l.day)) : l.out, made: l.out }, l.last === undefined ? {} : { last: l.last });
      this.hours.set(x, l.hr);
      gets.push(x);
      if (x !== g) to.get(g.want)!.push(x);
    }
    from.set(j.id, gets);
    for (const [i, w] of j.wants.entries()) {
      const other = rest.wants[i], uses = [...(to.get(w.id) ?? []), ...(to.get(other.id) ?? [])], day = done.windows.get(w.seq ?? [...done.windows.keys()][0]) ?? done.start;
      for (const g of uses) Object.assign(g, { want: w.id, day: Math.min(g.day, Math.max(g.made, day)) });
      if (done.waits?.want === other.id) done.waits.want = w.id;
      to.set(w.id, uses);
      takes.set(w.id, { run: true, hr: begins, day: done.start });
      w.qty += other.qty;
      w.held.push(...other.held);
    }
    j.qty = both.qty;
    j.start = Math.min(a.start, b.start);
    j.comes = [...a.comes, ...b.comes].sort((x, y) => x[0] - y[0]);
    j.gives = j.gives.map((g, i) => ({ ...g, qty: g.qty + rest.gives[i].qty }));
    j.serves = [...a.serves, ...b.serves];
    for (const s of done.steps) (s as Step & { order?: string }).order = j.id;
    this.jobs.delete(rest.id);
    this.done.delete(rest.id);
    this.done.set(j.id, { ...done, lots: lots.map((l) => [l.day, l.left, l.last, l.out]) });
    this.unite(j, rest);
    return j;
  }
  /** Whether as much is there on every day as with the pieces one by one; of what goes off neither more nor less, or it would be made too soon. */
  private noLater(j: Job, was: Done[], d: Omit<Done, "lots">, lots: Omit<Lot, "supply" | "kind">[]): boolean {
    if (j.gives.length > 1 && was.some((x) => d.ready > x.ready || d.out > x.out)) return false; // a by-product comes with the last of it
    const old = was.flatMap((x) => x.lots.map(([day, left, , out]) => ({ day, left, out })));
    for (const on of ["day", "out"] as const) for (const day of new Set([...old, ...lots].map((l) => l[on]))) {
      const by = (list: { day: Day; out: Day; left: number }[]) => list.reduce((q, l) => q + (l[on] <= day ? l.left : 0), 0), more = by(lots) - by(old);
      if (more < -1e-6 || (j.keeps !== null && more > 1e-6)) return false;
    }
    return true;
  }
  /** What everybody had of the pieces, out of the one run. Null: a customer or a load would have some on a later day, or a run after it has begun. */
  private sameFor(draws: Draw[], lots: Omit<Lot, "supply" | "kind">[], takes: Map<string, Taker>): [Draw, Omit<Lot, "supply" | "kind">, number][] | null {
    const byHour = (g: Draw) => (takes.get(g.want)?.run ? Math.max(this.hours.get(g)!, takes.get(g.want)!.hr) : null), byDay = (g: Draw) => (takes.has(g.want) ? Math.max(g.day, takes.get(g.want)!.day) : g.made);
    const until = (g: Draw) => byHour(g) ?? this.morning(byDay(g) + (takes.has(g.want) ? 0 : 1)), left = lots.map((l) => l.left), out: [Draw, Omit<Lot, "supply" | "kind">, number][] = [];
    let k = 0;
    for (const g of [...draws].sort((x, y) => until(x) - until(y))) {
      const ok = (l: Omit<Lot, "supply" | "kind">) => (byHour(g) !== null ? l.hr <= byHour(g)! + 1e-6 : (takes.has(g.want) ? l.day : l.out) <= byDay(g)) && (g.last === undefined || l.last === undefined || l.last >= g.last);
      if (g.kind === "co_product") { if (!ok(lots.at(-1)!)) return null; out.push([g, lots.at(-1)!, g.qty]); continue; }
      for (let q = g.qty; q > EPS;) {
        while (k < lots.length - 1 && left[k] <= EPS) k++;
        const n = k < lots.length - 1 ? Math.min(q, left[k]) : q;
        if (!ok(lots[k])) return null;
        out.push([g, lots[k], n]);
        left[k] -= n;
        q -= n;
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- goods
  /** Give `want` that much: what is set aside for it, else the newest there in time, else the first to come. */
  private obtain(want: Want, qty: number, need: Need): Draw[] {
    const got: Draw[] = [], left = () => qty - got.reduce((s, g) => s + g.qty, 0);
    const take = (lot: Lot, q: number, last = lot.last, list: Lot[] | null = null, p: Peg | null = null) => {
      lot.left -= q;
      const g: Draw = { want: want.id, supply: lot.supply, kind: lot.kind, qty: q, day: need.sale ? lot.out : there(lot, need) ? Math.min(lot.day, Math.max(lot.out, need.day)) : lot.day, last, made: lot.out };
      got.push(g);
      this.draws.push(g);
      this.hours.set(g, lot.hr);
      this.taken?.push({ g, lot, list, p });
    };
    for (const p of want.held) {
      let q = Math.min(left(), p.qty);
      if (q <= EPS) continue;
      p.qty -= q;
      if (p.kind === "on_hand") { take({ supply: p.supply, kind: p.kind, hr: -1, day: this.origin, out: this.origin, left: q }, q, p.last, null, p); continue; }
      if (p.kind === "follow_up") {
        const of = this.follows.get(p.supply), from = of ? this.obtain(of, q, need) : [];
        for (const g of from) take({ supply: p.supply, kind: p.kind, hr: this.hours.get(g)!, day: g.day, out: g.day, left: g.qty }, g.qty, g.last);
        continue;
      }
      const j = this.jobs.get(p.supply);
      if (j) this.settle(j, need);
      const lots = this.held.get(`${p.supply}|${want.node}`) ?? [];
      while (q > EPS) {
        const lot = this.pick(lots, need);
        if (!lot) break;
        const n = Math.min(q, lot.left);
        take(lot, n, p.last ?? lot.last, lots, p);
        q -= n;
      }
    }
    const shelf = this.shelves.get(want.node);
    for (let q = left(); shelf && q > EPS;) {
      const old = need.sale && this.goesFirst(shelf.lots, need, want.until, (day) => this.ranks.reduce((sum, { j, t }, i) => {
        if (i <= this.at || t?.want.node !== want.node && !j?.wants.some((w) => w.node === want.node)) return sum;
        return t ? sum + (t.on <= day ? t.qty : 0) : sum + (!this.done.has(j!.id) && j!.start <= day ? j!.wants.reduce((s, w) => s + (w.node === want.node ? w.qty : 0), 0) : 0);
      }, 0));
      if (old) {
        const n = Math.min(q, old.spare);
        take(old.lot, n, old.lot.last, shelf.lots);
        if (old.lot.left <= EPS) shelf.lots.splice(shelf.lots.indexOf(old.lot), 1);
        q -= n;
        continue;
      }
      const lot = this.pick(shelf.lots, need, want.until), inTime = !!lot && there(lot, need);
      // still to be made: what the plan has later than that, but in time; else whatever it has before the first that is there
      let k = -1;
      for (let i = shelf.jobs.length - 1; i >= 0; i--) {
        const j = shelf.jobs[i], on = this.last(j);
        if (this.under.has(j.id)) continue;
        if (on <= need.day) { if (k < 0 || this.last(shelf.jobs[k]) > need.day) k = i; break; }
        k = i;
      }
      // (what has its day already and comes too late doesn't stand in the way of what the plan has sooner; a planned run or load waits for its
      // turn: pulled forward it would take hours or goods of somebody whose turn is before)
      if (k >= 0 && (!lot || (!inTime && (shelf.jobs[k].firm || shelf.jobs[k].kind === "buy") && this.last(shelf.jobs[k]) < lot.day))) { this.settle(shelf.jobs[k], need); continue; }
      if (!lot) break;
      if (!inTime && this.rebuy(lot, shelf.lots, need)) continue;
      const n = Math.min(q, lot.left);
      take(lot, n, lot.last, shelf.lots);
      if (lot.left <= EPS) shelf.lots.splice(shelf.lots.indexOf(lot), 1);
      q -= n;
    }
    return got;
  }
  private hours = new Map<Draw, number>();
  private places = new Map<string, (Step | null)[]>(); // by run that was sent and hasn't had its turn: the place of each of its steps
  /** What `obtain` takes, while a run may still be made in another way. */
  private taken: { g: Draw; lot: Lot; list: Lot[] | null; p: Peg | null }[] | null = null;
  /** What was taken goes back to where it was. */
  private giveBack(all: { g: Draw; lot: Lot; list: Lot[] | null; p: Peg | null }[]): void {
    for (const { g, lot, list, p } of [...all].reverse()) {
      lot.left += g.qty;
      if (p) p.qty += g.qty;
      if (list && !list.includes(lot)) { let i = list.length; while (i > 0 && list[i - 1].hr > lot.hr) i--; list.splice(i, 0, lot); }
      this.hours.delete(g);
      this.draws.splice(this.draws.lastIndexOf(g), 1); // (it is among the last)
    }
  }
  /** When a planned purchase would be there if it were ordered today. */
  private bought(id: string): number {
    const j = this.jobs.get(id);
    if (j?.kind !== "buy") return Infinity;
    return this.today.get(id) ?? this.today.set(id, this.morning(schedule(this.ds, j.opt!, j.qty, { start: this.origin }).available_date)).get(id)!;
  }
  private today = new Map<string, number>();
  /** When how much of it can be there, as things stand. */
  private coming(w: Want): [number, number][] {
    let left = w.qty;
    const out: [number, number][] = [];
    for (const p of w.held) {
      const d = this.done.get(p.supply), j = this.jobs.get(p.supply);
      if (p.qty <= EPS) continue;
      left -= p.qty;
      out.push([p.kind === "on_hand" || (!d && !j) ? -Infinity : this.morning(d ? d.ready : this.last(j!)), p.qty]);
    }
    const shelf = this.shelves.get(w.node);
    if (!shelf || left <= EPS) return out.sort((a, b) => a[0] - b[0]);
    const put = (at: number, q: number) => (out.push([at, Math.min(left, q)]), (left -= q));
    if (shelf.jobs.some((j) => j.kind === "buy") || shelf.lots.some((l) => l.hr >= 0 && this.jobs.get(l.supply)?.kind === "buy")) {
      // a purchase could be ordered sooner than it is planned
      const on = [...shelf.lots.filter((l) => l.left > EPS && keeps(l, w.until)).map((l) => [Math.min(l.hr, l.kind === "order" ? this.bought(l.supply) : Infinity), l.left]), ...shelf.jobs.map((j) => [Math.min(this.morning(this.last(j)), this.bought(j.id)), j.gives.find((g) => g.node === w.node)!.qty])];
      for (const [at, q] of on.sort((a, b) => a[0] - b[0])) if (left > EPS) put(at, q);
    } else for (let a = 0, b = 0; left > EPS && (a < shelf.lots.length || b < shelf.jobs.length);) {
      const lot = shelf.lots[a], j = shelf.jobs[b], at = j ? this.morning(this.last(j)) : Infinity;
      if (lot && (!j || lot.hr <= at)) {
        if (lot.left > EPS && keeps(lot, w.until)) put(lot.hr, lot.left);
        a++;
      } else (put(at, j.gives.find((g) => g.node === w.node)!.qty), b++);
    }
    if (left > EPS) out.push([Infinity, left]);
    return out.sort((a, b) => a[0] - b[0]);
  }
  /** The hour the last of it is there; what is there by `by` anyway is not looked at closer. */
  private soonest(w: Want, by: number): number {
    let left = w.held.length ? Infinity : w.qty;
    for (const l of this.shelves.get(w.node)?.lots ?? []) {
      if (l.hr > by || left <= EPS) break;
      if (keeps(l, w.until)) left -= l.left;
    }
    return left <= EPS ? -Infinity : this.coming(w).at(-1)?.[0] ?? -Infinity;
  }
  /** What a planned run can make while the last of its parts are still to come, when a customer would wait for them a day or more: the amount that
   *  saves the most waiting. 0: it is made in one go. `real`: when the parts it was given are there, by what it wants. */
  private firstGo(j: Job, steps: Move[], at: { starts: number[]; end: number } | null, due: number, leads: (from: number) => boolean, real: Map<string, [number, number][]> | null = null): number {
    if (!j.parts || !at || due === Infinity || !j.wants.length) return 0;
    const inner = !this.way.first && !this.shared(j) && !j.serves.some((x) => !x.order || this.jobs.get(x.order)?.kind === "transfer");
    if (inner && this.firstLeft) return 0;
    const from = at.starts[0] ?? this.morning(j.start);
    const comes = j.wants.map((w) => {
      const k = Math.max(0, steps.findIndex((x) => x.seq === w.seq)), later = (at.starts[k] ?? from) - from;
      const also = j.firm ? 0 : this.after(j, w), of = w.qty + also;
      if (real) return { of: w.qty, list: real.get(w.id)!.map(([hr, q]): [number, number] => [Math.max(from, hr - later), q]).sort((a, b) => a[0] - b[0]) };
      return { of, list: this.coming(also > EPS ? { ...w, qty: of } : w).map(([hr, q]): [number, number] => [Math.max(from, hr - later), q]) };
    });
    const end = Math.min(this.morning(this.beyond), Math.max(...comes.map((c) => c.list.at(-1)![0])));
    const all = end <= from + 1e-6 ? null : this.forward(j, steps, end);
    if (end <= from + 1e-6 || (all && all.end <= due + 1e-6 && !leads(all.starts[0] ?? end))) return 0; // waiting for all of it, it is still in time
    let best = 0, saves = 0;
    for (const t of new Set(comes.flatMap((c) => c.list.map((x) => x[0])))) {
      if (t >= end) continue;
      const share = Math.min(...comes.map((c) => c.list.reduce((sum, [hr, q]) => sum + (hr <= t ? q : 0), 0) / c.of));
      const q = Math.min(Math.floor((share * j.qty) / j.parts.step + 1e-6) * j.parts.step, j.qty - j.parts.least);
      if (q < j.parts.least - EPS || q <= EPS || q >= j.qty - EPS || q * (end - t) <= saves) continue;
      (best = q, saves = q * (end - t));
    }
    if (inner) (this.firstLeft = best > 0, best = 0); // (it was false until now)
    return best;
  }
  /** How much of a planned run that is late in one go can still be in time. 0: none of it, or it is made in one go. */
  private inGap(j: Job, steps: Move[], floor: number, due: number, at: { starts: number[]; end: number }, ot: number): number {
    if (!j.parts || j.keeps !== null || due === Infinity || this.margins(j).lead !== null || steps.some((s) => s.days !== null) || j.ps!.operations.some((o) => o.batch_qty)) return 0;
    const { least, step } = j.parts, unit = Math.max(step, 1e-6);
    const from = Math.max(floor, ...j.wants.map((w) => this.soonest(w, floor))), all = this.forward(j, steps, Math.max(from, at.starts[0] ?? from), ot);
    if (!all || all.end <= due + 1e-6 || from >= due) return 0;
    const fits = (q: number) => (this.forward(j, this.moves({ ...j, qty: q }), from, ot)?.end ?? Infinity) <= due + 1e-6;
    let lo = Math.ceil(least / unit - 1e-6), hi = Math.floor((j.qty - Math.max(least, unit)) / unit + 1e-6);
    if (lo < 1) lo = 1;
    if (hi < lo || !fits(lo * unit)) return 0;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (fits(mid * unit)) lo = mid; else hi = mid - 1; }
    return lo * unit * 10 < j.qty ? 0 : lo * unit;
  }
  /** How much of what a run takes the run after it needs too: taking it all would leave that one nothing to put it in. */
  private after(j: Job, w: Want): number {
    let q = 0;
    for (const s of j.serves) {
      const next = s.order && !this.done.has(s.order) ? this.jobs.get(s.order) : undefined, own = next?.kind === "make" ? next.wants.find((x) => x.node === w.node) : undefined, of = own && next!.wants.find((x) => x.node === j.node);
      if (of && of.qty > EPS) q += own!.qty * Math.min(1, s.qty / of.qty);
    }
    return q;
  }
  private shared = (j: Job) => j.wants.some((w) => this.after(j, w) > EPS);
  /** Goods that go off before those whose turn comes later can use them all go first, or they are thrown away while others are made. */
  private goesFirst(lots: Lot[], need: Need, until: Day | undefined, asked: (by: Day) => number): { lot: Lot; spare: number } | null {
    const other = this.pick(lots, need, until), good = lots.filter((l) => l.left > EPS && l.last !== undefined && l.last < (other?.last ?? Infinity) && there(l, need) && keeps(l, until)).sort((a, b) => a.last! - b.last!);
    let sum = 0;
    for (const lot of good) {
      const spare = Math.min(lot.left, (sum += lot.left) - asked(lot.last!));
      if (spare > EPS) return { lot, spare };
    }
    return null;
  }
  /** The newest goods that are there in time, else the first to come. */
  private pick(lots: Lot[], need: Need, until?: Day): Lot | null {
    let i = lots.length - 1;
    while (i >= 0 && (lots[i].left <= EPS || !there(lots[i], need) || !keeps(lots[i], until))) i--;
    if (i >= 0) {
      while (i > 0 && lots[i - 1].hr === lots[i].hr && lots[i - 1].left > EPS && keeps(lots[i - 1], until)) i--;
      return lots[i];
    }
    return lots.find((l) => l.left > EPS && keeps(l, until)) ?? null;
  }
  private bring(j: Job, share: number, lots: Omit<Lot, "supply" | "kind">[]): void {
    for (const g of j.gives) {
      const own = `${j.half ?? j.id}|${g.node}`, list = g.free ? this.shelf(g.node).lots : this.held.get(own) ?? this.held.set(own, []).get(own)!;
      if (g.free) this.shelf(g.node).jobs.splice(this.shelf(g.node).jobs.indexOf(j), 1);
      const main = g.node === j.node && g.kind !== "co_product";
      const parts = main ? lots : [{ ...lots.at(-1)!, left: g.qty * share }, ...(share < 1 - EPS ? [{ hr: Infinity, day: this.beyond, out: this.beyond, left: g.qty * (1 - share) }] : [])];
      for (const l of parts) {
        if (l.left <= EPS) continue;
        let i = list.length;
        while (i > 0 && list[i - 1].hr > l.hr) i--;
        list.splice(i, 0, { ...l, supply: j.of ?? j.id, kind: g.kind });
      }
    }
  }

  // ---------------------------------------------------------------- orders
  /** Date an order, for somebody who needs its goods by then or for stock. */
  private settle(j: Job, need: Need | null): void {
    if (this.done.has(j.id) || this.under.has(j.id)) return;
    this.under.add(j.id);
    if (j.kind === "make") this.make(j, need);
    else if (j.kind === "transfer") this.move(j, need);
    else if (j.kind === "buy") this.buy(j, need);
    else this.other(j);
    this.under.delete(j.id);
  }
  private finish(j: Job, d: Omit<Done, "lots">, lots: Omit<Lot, "supply" | "kind">[], share = 1): void {
    this.done.set(j.id, { ...d, lots: lots.filter((l) => l.day < this.beyond).map((l) => [l.day, l.left, l.last, l.out]) });
    this.bring(j, share, lots);
  }
  private lots = (parts: [Day, number, Day?][]) => parts.map(([day, left, last]) => ({ hr: day >= this.beyond ? Infinity : this.morning(day), day, out: day, left, last }));

  /** Dates that are set from outside; goods made of parts that come later come as much later. */
  private other(j: Job): void {
    let late = 0, waits: Done["waits"] = null;
    for (const w of j.wants) for (const g of this.obtain(w, w.qty, { hr: this.morning(w.date), day: w.date })) {
      const by = Math.min(g.day, this.beyond) - w.date;
      if (by > late) (late = by, waits = { want: w.id, day: g.day });
    }
    let left = j.wants.length === 1 && nodeProd(j.wants[0].node) === nodeProd(j.node) ? j.qty - j.wants[0].qty : 0; // of a load, what has left the other place keeps its day
    const comes = j.comes.flatMap(([d, q, last]): [Day, number, Day?][] => {
      const n = Math.min(q, Math.max(0, left));
      left -= n;
      return [[d, n, last], [Math.min(this.beyond, d + late), q - n, last]].filter((c) => c[1]! > EPS) as [Day, number, Day?][];
    }).sort((x, y) => x[0] - y[0]);
    this.finish(j, { start: Math.min(this.beyond, j.start + late), end: this.morning(comes.at(-1)![0]), due: comes.at(-1)![0], ready: comes.at(-1)![0], out: comes.at(-1)![0], moved: late > 0, steps: [], windows: new Map(), waits, missing: comes.at(-1)![0] >= this.beyond }, this.lots(comes));
  }

  /** A purchase that is only planned comes when it is wanted, or as soon after as it can when it is ordered today. */
  private buy(j: Job, need: Need | null): void {
    let start = j.start, due = 0, day = this.last(j);
    const sch = need && day > need.day ? this.orderedFor(j, need) : null;
    if (sch && sch.available_date < day) (start = sch.start_date, due = sch.due_date, day = sch.available_date);
    this.finish(j, { start, end: this.morning(day), due, ready: day, out: day, moved: start < j.start, steps: [], windows: new Map(), waits: null, missing: false }, this.lots([[day, j.qty]]));
  }

  private orderedFor(j: Job, need: Need): Schedule {
    const sch = schedule(this.ds, j.opt!, j.qty, { available: need.day });
    return sch.start_date < this.origin ? schedule(this.ds, j.opt!, j.qty, { start: this.origin }) : sch;
  }
  /** A purchase to be there on a day, or as shortly before it as the place takes goods in. An order can be placed on a working day only: placed
   *  before the weekend it is for a day after it. */
  delivered(j: Job, on: Day): Schedule {
    const sch = schedule(this.ds, j.opt!, j.qty, { available: on }), [at, product] = [nodeLoc(j.node), nodeProd(j.node)], due = locationCalendar(this.ds, at).prevWorkday(grBefore(this.ds, at, product, on)), there = grAfter(this.ds, at, product, due);
    return there > sch.available_date && there <= on ? { ...sch, due_date: due, available_date: there } : sch;
  }
  /** A run that waits for its machine can wait longer than its parts keep. So what goes off first is given to whoever takes it first, and what
   *  is only planned to be bought comes later: as late as the last of it needs to still be good, never after the first of it is used, and
   *  in two when it is used over more days than it keeps. */
  private fresh(): void {
    const buys = [...this.jobs.values()].filter((j) => j.kind === "buy" && !j.firm && j.keeps !== null && this.done.has(j.id));
    if (!buys.length) return;
    const used = new Map<string, Day>(), at = new Map(buys.map((j) => [j.node, [] as Draw[]])), own = new Set<string>();
    for (const j of this.jobs.values()) for (const w of j.wants) {
      const d = this.done.get(j.id), list = at.get(w.node);
      if (w.own) own.add(w.id);
      if (d && list) (used.set(w.id, d.windows.get(w.seq ?? [...d.windows.keys()][0]) ?? d.start), list.push(...this.of(w.id)));
    }
    const on = (g: Draw) => used.get(g.want)!, planned = new Set(buys.map((j) => j.id));
    for (const list of at.values()) for (const g of [...list]) {
      if (g.last === undefined || planned.has(g.supply) || own.has(g.want)) continue;
      for (const h of list) {
        if (on(g) <= g.last || g.qty <= EPS) break;
        if (!planned.has(h.supply) || own.has(h.want) || on(h) > g.last || on(h) < g.made || h.qty <= EPS) continue;
        const qty = Math.min(g.qty, h.qty), swap = (to: Draw, from: Draw): void => {
          const x: Draw = { ...from, want: to.want, qty, day: Math.max(from.made, Math.min(from.day, on(to))) };
          (this.hours.set(x, this.hours.get(from)!), this.draws.push(x), list.push(x));
        };
        (swap(g, h), swap(h, g));
        g.qty -= qty;
        h.qty -= qty;
      }
    }
    const from = new Map<string, Draw[]>();
    for (const list of at.values()) for (const g of list) if (g.qty > EPS) (from.get(g.supply) ?? from.set(g.supply, []).get(g.supply)!).push(g);
    for (let j = buys.shift(); j; j = buys.shift()) {
      const d = this.done.get(j.id)!, k = j.keeps!, list = from.get(j.id) ?? [], first = Math.min(...list.map(on)), last = Math.max(...list.map(on));
      if (!list.length || d.ready >= this.beyond || last <= d.ready + k) continue;
      const by = (available: Day) => this.delivered(j, available), soon = by(Math.min(first, last - k)), sch = soon.available_date + k < last ? by(first) : soon;
      const day = Math.max(d.ready, sch.available_date), late = list.filter((g) => on(g) > day + k);
      if (late.length && late.length < list.length && j.parts) {
        const { least, step } = j.parts, up = (q: number) => Math.max(least, Math.ceil(q / step - 1e-6) * step), need = late.reduce((t, g) => t + g.qty, 0), go = up(list.reduce((t, g) => t + g.qty, 0) - need);
        const rest = this.divide(j, go, Math.max(j.qty - go, up(need)));
        this.jobs.set(rest.id, rest);
        this.done.set(rest.id, { ...d, lots: [[d.ready, rest.qty, d.ready + k, d.out]] });
        d.lots = [[d.ready, j.qty, d.ready + k, d.out]];
        from.set(rest.id, late);
        from.set(j.id, list.filter((g) => !late.includes(g)));
        for (const g of late) g.supply = rest.id;
        buys.unshift(j, rest);
        continue;
      }
      if (day <= d.ready || sch.start_date < this.origin) continue;
      this.comes(j, sch, list);
    }
  }
  /** A planned purchase comes on another day. */
  comes(j: Job, sch: Schedule, list: Draw[]): void {
    const day = sch.available_date, last = j.keeps === null ? undefined : day + j.keeps;
    for (const g of list) (Object.assign(g, { day, made: day }, last === undefined ? {} : { last }), this.hours.set(g, this.morning(day)));
    Object.assign(this.done.get(j.id)!, { start: sch.start_date, end: this.morning(day), due: sch.due_date, ready: day, out: day, moved: true, wanted: day, lots: [[day, j.qty, last, day]] });
  }
  private of(want: string): Draw[] {
    this.byWant ??= group(this.draws, (g) => g.want);
    return this.byWant.get(want) ?? [];
  }
  private byWant: Map<string, Draw[]> | null = null;
  /** Order a planned purchase still sooner, for another run that needs of it before the first one did. */
  private rebuy(lot: Lot, lots: Lot[], need: Need): boolean {
    const j = this.jobs.get(lot.supply), sch = j?.kind === "buy" ? this.orderedFor(j, need) : null;
    if (!sch || sch.available_date >= lot.day) return false;
    const day = sch.available_date, at = { hr: this.morning(day), day, out: day };
    Object.assign(lot, at);
    lots.sort((a, b) => a.hr - b.hr);
    Object.assign(this.done.get(j!.id)!, { start: sch.start_date, end: at.hr, due: sch.due_date, ready: day, out: day, moved: true, lots: [[day, j!.qty]] });
    return true;
  }

  /** What was promised goes first, but not at the cost of somebody who wants his sooner: when `j` would be late, the promised runs that stand in
   *  its way go after it, if it is in time then, they still keep their promise, and what is made and shipped with their goods keeps its hours. */
  private makeWay(j: Job, need: Need): void {
    if (this.done.has(j.id) || j.firm || this.idle(j) || !this.promisedRuns.length) return;
    const steps = this.moves(j), due = this.doneBy(j, need), on = new Set(steps.flatMap((s) => s.on)), from = Math.max(Math.min(this.morning(j.start), this.morning(this.origin)), ...j.wants.map((w) => this.soonest(w, this.morning(j.start))));
    const inTime = () => (this.forward(j, steps, from)?.end ?? Infinity) <= due + 1e-6, off: Job[] = [], back: { l: Job; had: Step[]; now: Step[] }[] = [];
    if (from >= due || inTime()) return;
    const start = new Map<string, number>();
    for (const l of this.promisedRuns) {
      const { steps: had } = this.done.get(l.id)!;
      if (!had.some((s) => on.has(s.resource) && s.start < due)) continue;
      for (const s of had) this.machines.unbook(s, s.tools);
      off.unshift(l);
      if (inTime()) break;
    }
    const commit: (() => void)[] = [], mine: Step[] = [];
    let ok = inTime();
    if (ok) this.book(j, steps, from, null, steps.map(() => -Infinity), 1, 0, (_j, d) => { mine.push(...d.steps); });
    for (const l of off) {
      const d = this.done.get(l.id)!, own = this.moves(l), entry = { l, had: d.steps, now: [] as Step[] };
      back.push(entry);
      if (!ok) continue;
      const drawn = l.wants.flatMap((w) => this.draws.filter((g) => g.want === w.id).map((g) => this.hours.get(g)!)), draws = this.draws.filter((g) => g.supply === l.id);
      for (const w of [...this.jobs.values()].flatMap((x) => (this.done.has(x.id) ? x.wants.map((w) => [w.id, x.id]) : []))) if (draws.some((g) => g.want === w[0])) {
        const by = this.done.get(w[1])!;
        start.set(w[0], by.steps[0]?.start ?? this.morning(by.start));
      }
      const until = (g: Draw) => {
        const t = this.promised.get(g.want);
        return t ? this.morning(t.on + 1) : Math.max(this.hours.get(g)!, start.get(g.want) ?? 0);
      };
      ok = false;
      this.book(l, own, Math.max(this.morning(l.start), ...drawn), d.waits, own.map(() => -Infinity), 1, 0, (_j, next, lots) => {
        entry.now = next.steps;
        const put = this.instead(l, draws, next, lots, until);
        if (put) (ok = true, commit.push(put));
      });
    }
    for (const s of mine) this.machines.unbook(s, s.tools);
    if (ok) for (const put of commit) put();
    else {
      for (const { now } of back) for (const s of now) this.machines.unbook(s, s.tools);
      for (const { l, had } of back) for (const s of had) this.machines.book(s, this.moves(l).find((x) => x.seq === s.seq)!.setup, l.ps!.product, this.group.get(l.ps!.product)!, l.id, s.tools);
    }
  }
  private promisedRuns: Job[] = [];
  private promised = new Map<string, Turn>(); // what a customer was promised, by what he wants
  /** Other goods of a run for those it had, whoever needs them first is served first. Null: somebody would have them after `until`. */
  private instead(j: Job, draws: Draw[], d: Omit<Done, "lots">, lots: Omit<Lot, "supply" | "kind">[], until: (g: Draw) => number): (() => void) | null {
    const left = lots.map((l) => ({ ...l })), put: [Draw, { l: Omit<Lot, "supply" | "kind">; q: number }[]][] = [];
    for (const g of [...draws].sort((a, b) => until(a) - until(b))) {
      const of: { l: Omit<Lot, "supply" | "kind">; q: number }[] = [];
      for (let q = g.qty; q > EPS && left.length;) {
        const n = Math.min(q, left[0].left);
        if (n > EPS) of.push({ l: left[0], q: n });
        q -= n;
        if ((left[0].left -= n) <= EPS) left.shift();
      }
      if (!of.length || of.some(({ l }) => l.hr > until(g) + 1e-6)) return null;
      put.push([g, of]);
    }
    // what nobody has yet is for those whose turn comes after this one: no more of them are short of it on their day than were
    const end = lots.at(-1)!.hr, shelf = this.shelf(j.node), over = shelf.lots.filter((l) => l.supply === j.id && l.left > EPS && l.hr < end);
    if (over.length) {
      const needs = [...[...this.jobs.values()].flatMap((x) => (this.done.has(x.id) ? [] : x.wants.filter((w) => w.node === j.node).map((w) => ({ hr: this.starts.get(x.id) ?? this.morning(x.start), qty: w.qty })))),
        ...this.ranks.slice(this.at + 1).flatMap(({ t }) => (t?.want.node === j.node ? [{ hr: this.morning(t.on + 1), qty: t.qty }] : []))];
      const comes = shelf.jobs.flatMap((x) => (this.done.has(x.id) ? [] : x.comes.map(([d, q]) => ({ hr: this.morning(d), left: q })))), sum = (list: { left: number }[]) => list.reduce((s, l) => s + l.left, 0);
      for (const { hr } of needs) {
        const asked = needs.reduce((s, n) => s + (n.hr <= hr ? n.qty : 0), 0), others = sum([...shelf.lots.filter((l) => !over.includes(l)), ...comes].filter((l) => l.hr <= hr + 1e-6)), had = sum(over.filter((l) => l.hr <= hr + 1e-6));
        if (had > EPS && end > hr + 1e-6 && asked > others + EPS) return null;
      }
    }
    return () => {
      for (const [g, of] of put) {
        const sold = this.promised.get(g.want) && [...this.sold.values()].flat().find((x) => x.got.includes(g)), was = g.day;
        of.forEach(({ l, q }, i) => {
          const x: Draw = i ? { ...g } : g;
          Object.assign(x, { qty: q, day: sold ? l.out : Math.max(l.out, Math.min(was, l.day)), last: l.last, made: l.out });
          this.hours.set(x, l.hr);
          if (i) (this.draws.push(x), sold?.got.push(x));
        });
      }
      this.done.set(j.id, { ...d, lots: lots.filter((l) => l.day < this.beyond).map((l) => [l.day, l.left, l.last, l.out]) });
      // what is still on the shelf of it is there with the last of it
      for (const l of this.shelf(j.node).lots) if (l.supply === j.id && l.hr < lots.at(-1)!.hr) Object.assign(l, { hr: lots.at(-1)!.hr, day: lots.at(-1)!.day, out: lots.at(-1)!.out });
      this.shelf(j.node).lots.sort((a, b) => a.hr - b.hr);
    };
  }
  /** A shipment leaves when its goods are there, what comes later after them. */
  private move(j: Job, need: Need | null): void {
    const by = (at: { start: Day } | { available: Day }): Schedule => schedule(this.ds, j.opt!, j.qty, at);
    let start = j.start, sch: Schedule | null = null;
    if (need && !j.firm && this.last(j) > need.day) {
      const sooner = Math.max(this.origin, by({ available: need.day }).start_date);
      if (sooner < start) (start = sooner, sch = by({ start }));
    }
    const w = j.wants[0], got = this.obtain(w, w.qty, { hr: this.morning(start), day: start }), short = w.qty - got.reduce((s, g) => s + g.qty, 0);
    let waits: Done["waits"] = null, due = 0, left = j.firm ? Math.max(0, j.qty - w.qty) : 0;
    const parts = new Map<string, [Day, number, Day?]>(), each = left > EPS ? 1 : j.qty / w.qty;
    const add = (day: Day, q: number, last?: Day) => {
      const had = parts.get(`${day}|${last}`);
      if (had) had[1] += q; else parts.set(`${day}|${last}`, [day, q, last]);
    };
    const planned = (sch ? [[sch.available_date, j.qty]] : j.comes).map((c) => [c[0], c[1]]);
    while (left > EPS && planned.length) { // what has left the other place keeps its day
      const n = Math.min(left, planned[0][1]);
      add(planned[0][0], n);
      planned[0][1] -= n;
      left -= n;
      if (planned.length > 1 && planned[0][1] <= EPS) planned.shift(); else break;
    }
    for (const g of [...got].sort((a, b) => a.day - b.day)) {
      if (g.day >= this.beyond) { add(this.beyond, g.qty * each); waits = { want: w.id, day: g.day }; continue; }
      const at = g.day > start ? by({ start: g.day }) : null;
      if (at) (waits = { want: w.id, day: g.day }, due = Math.max(due, at.due_date));
      for (let q = g.qty * each; q > EPS;) {
        while (planned.length > 1 && planned[0][1] <= EPS) planned.shift();
        const n = planned.length > 1 ? Math.min(q, planned[0][1]) : q;
        add(at ? Math.max(planned[0][0], at.available_date) : planned[0][0], n, g.last);
        planned[0][1] -= n;
        q -= n;
      }
    }
    const first = Math.min(...got.map((g) => g.day)); // the day it leaves, or the first part of it
    if (first < this.beyond) start = Math.max(start, first);
    if (short > 1e-6) (add(this.beyond, short * each), waits = { want: w.id, day: this.beyond });
    const out = [...parts.values()].sort((a, b) => a[0] - b[0]), ready = out.at(-1)?.[0] ?? this.last(j);
    this.finish(j, { start, end: this.morning(ready), due: due || (sch ?? { due_date: 0 }).due_date, ready, out: ready, moved: !!sch || ready > this.last(j), steps: [], windows: new Map([[0, start]]), waits, missing: ready >= this.beyond }, this.lots(out));
  }

  // ---------------------------------------------------------------- runs
  private moves(j: Job): Move[] {
    const enter = entering(j.ps!);
    return j.ps!.operations.map((op) => {
      const q = j.qty * enter.get(op.seq)!, own = j.machines[String(op.seq)];
      return { seq: op.seq, on: own && this.ds.resourceById.has(own) ? [own] : [...new Set([op.resource, ...op.alternatives])].filter((r): r is string => !!r && this.ds.resourceById.has(r)),
        setup: op.setup_hours, work: runHours(op, q), tools: op.tools.filter((t) => this.ds.resourceById.has(t)), labor: op.labor_resource, labor_hours: op.labor_hours_per_unit * q,
        days: op.subcontract ? Math.ceil(op.subcontract.workdays - EPS) : null, queue: op.queue_workdays };
    });
  }
  /** The first hour of the working day `days` working days after the one `hr` is on. */
  private later = (cal: WorkCalendar, hr: number, days: number) => this.morning(cal.addWorkdays(cal.nextWorkday(this.dayDone(hr) + 1), days));
  /** From `from` on, each step where it first fits. Null: a machine has no hours. */
  private forward(j: Job, steps: Move[], from: number, ot = 0, places?: (Step | null)[]): { starts: number[]; runs: number[]; end: number } | null {
    const crewed: Slot[] = [], { crews } = this.machines; // the hours a step takes of a crew are gone for the next one
    const at = this.eachStep(j, steps, from, ot, crewed, places);
    for (const s of crewed) crews.take(s.asks!, s.days!, -1);
    return at;
  }
  private eachStep(j: Job, steps: Move[], from: number, ot: number, crewed: Slot[], places?: (Step | null)[]): { starts: number[]; runs: number[]; end: number } | null {
    const { crews } = this.machines, cal = locationCalendar(this.ds, j.ps!.location), product = j.ps!.product, starts: number[] = [], runs: number[] = []; // (`runs`: when the work begins, after its changeover)
    let at = from;
    for (const [i, s] of steps.entries()) {
      if (s.days !== null) {
        starts.push((at = this.workday(cal, at)));
        if (s.days) at = this.morning(cal.addWorkdays(this.dayOf(at), s.days - 1) + 1);
      } else if (s.setup + s.work <= EPS || !s.on.length) starts.push((at = this.open(cal, at)));
      else {
        const slot = places?.[i] ?? this.machines.first(s, at, product, this.group.get(product)!, ot);
        if (!slot) return null;
        starts.push(slot.start);
        runs[starts.length - 1] = places ? this.machines.hours(slot.resource, slot.unit).open(slot.run, slot.until) ?? slot.run : slot.run;
        at = slot.end;
        if (!places && slot.asks && s !== steps.at(-1)) (crews.take(slot.asks, slot.days!), crewed.push(slot));
      }
      if (s.queue) at = this.later(cal, at, s.queue);
    }
    return { starts, runs: starts.map((hr, k) => runs[k] ?? hr), end: at };
  }
  /** That hour, or the start of the next working day of the place where it is closed then. */
  private open(cal: WorkCalendar, hr: number): number {
    const d = this.dayOf(hr), on = cal.nextWorkday(d);
    return on === d ? hr : this.morning(on);
  }
  /** The next hour that is on a working day of the place, at its start unless it is on one already. */
  private workday(cal: WorkCalendar, hr: number): number {
    const d = Math.abs(hr - this.morning(this.dayOf(hr))) < 1e-6 ? this.dayOf(hr) : this.dayDone(hr) + 1;
    return this.morning(cal.nextWorkday(d));
  }
  /** What comes after the last hour of a run before its goods can be used. */
  private margins(j: Job) {
    const { ps } = j, lp = this.ds.locationProductByKey.get(j.node), queue = ps!.operations.at(-1)?.queue_workdays ?? 0;
    return { cal: locationCalendar(this.ds, ps!.location), gr: grDays(lp), before: lp?.float_before_workdays ?? 0, after: lp?.float_after_workdays ?? 0, queue, lead: ps!.fixed_lead_time_workdays };
  }
  /** Done at `end` after beginning on day `first`: when the goods are there. `end` null: no work, only a lead time. */
  private ready(j: Job, first: Day, end: number | null): { hr: number; due: Day; day: Day; out: Day } {
    const { cal, gr, after, queue, lead } = this.margins(j), { location, product } = j.ps!, made = end === null ? first : this.dayDone(end);
    let raw = end === null ? first : queue ? this.dayOf(end) : made + 1; // (a queue is in `end` already)
    if (end !== null && lead === null && !gr && !after && !queue) return { hr: end, due: raw, day: raw, out: made };
    const least = lead === null ? first : lead > 0 ? cal.addWorkdays(cal.nextWorkday(first), lead) : first;
    raw = Math.max(raw, least);
    const due = after ? cal.addWorkdays(lead === null ? cal.nextWorkday(raw) : raw, after) : raw, day = Math.max(this.origin, grAfter(this.ds, location, product, due));
    const out = gr > 0 || after > 0 || queue || day <= least ? day : Math.max(least, made);
    return { hr: this.morning(out < day ? out + 1 : day), due, day, out };
  }
  /** The latest a run can be done for goods that are needed then. */
  private doneBy(j: Job, need: Need): number {
    const { cal, gr, after, queue, lead } = this.margins(j);
    if (!gr && !after && !queue && lead === null) return need.hr;
    let day = grBefore(this.ds, j.ps!.location, j.ps!.product, need.day);
    if (after) day = cal.addWorkdays(cal.prevWorkday(day), -after);
    return !gr && !after && !queue ? need.hr : this.morning(day);
  }

  /** Whether one of a firm run's machines has no hours at all on a working day between its dates, or before it would be done. */
  private standsStill(j: Job, steps: Move[], end: number): boolean {
    if (!j.firm || j.frozen) return false;
    const cal = locationCalendar(this.ds, j.ps!.location), all = steps.flatMap((s) => (s.days === null && s.setup + s.work > EPS && s.on.length ? [s.on] : []));
    const off = (id: string, d: Day) => !dayCapacity(this.ds.resourceById.get(id)!, resourceCalendar(this.ds, id), d, this.ds.day_start_hour).windows.length;
    for (let d = j.start; d <= Math.max(this.last(j), this.dayDone(end)); d++) if (cal.nextWorkday(d) === d && all.some((on) => on.every((id) => off(id, d)))) return true;
    return false;
  }
  private make(j: Job, need: Need | null, whole = false, real: Map<string, [number, number][]> | null = null): void {
    const { cal, before, lead } = this.margins(j), steps = this.moves(j), idle = this.idle(j);
    const today = this.morning(before ? cal.addWorkdays(cal.nextWorkday(this.origin), before) : this.origin), first = this.morning(j.start);
    let floor = j.firm ? first : Math.min(first, today);
    // a firm order has a day of its own, and the hour the first who takes of it needs it: that can be later
    const asked = j.firm && j.serves.length ? Math.min(...j.serves.map((s) => this.from(j, s))) : -Infinity, taken = asked > -Infinity ? this.doneBy(j, { hr: asked, day: this.dayDone(asked) }) : -Infinity, fixed = !need && !!this.rests;
    // (one that is fixed works overtime for that, or begins with the parts that are there)
    const itsDay = this.doneBy(j, { hr: this.morning(this.last(j) + 1), day: this.last(j) });
    const due = need ? this.doneBy(j, need) : !fixed ? Infinity : taken === -Infinity ? itsDay : j.frozen || !this.way.first ? taken : Math.min(taken, itsDay), by = Math.min(due, this.latest.get(j.id) ?? Infinity);
    this.dueBy.set(j.id, { hr: need ? due : Infinity, day: need?.day ?? Infinity });
    const leads = (from: number) => (lead === null || !need ? false : this.ready(j, this.dayOf(from), idle ? null : from).out > need.day);
    const places = this.places.get(j.id), kept = places ? this.forward(j, steps, first, 0, places) : null;
    let at = kept ?? this.forward(j, steps, first), ot = 0; // the hour until which overtime is worked
    if (need && !j.firm && lead === null && j.keeps === null && this.ds.settings.run_reserve_days > 1 && at && this.dayOf(at.starts[0] ?? first) < this.dayDone(at.end)) {
      // the plan gives a run of several days one day in hand; a company that asks for more has them here too
      const sooner = Math.max(floor, this.inHand(cal, this.begins.get(j.id) ?? first, 0));
      if (sooner < first) at = this.forward(j, steps, sooner) ?? at;
    }
    if (lead !== null && need && !j.firm && (leads(at?.starts[0] ?? first) || (at?.end ?? 0) > by + 1e-6)) {
      // a lead time in days: as much sooner as it takes
      const sooner = Math.max(floor, this.morning(this.dated(j, { available: need.day }).start));
      if (sooner < first) at = this.forward(j, steps, sooner) ?? at;
    }
    if (!kept && at && at.end > by + 1e-6 && this.standsStill(j, steps, at.end)) {
      // a firm run keeps its day, but not where its machine is being repaired: late after that, it goes just before, or begins today where it is too long for that
      floor = Math.min(first, today);
      for (let d = j.start - 1; this.morning(d) >= today - 1e-6; d--) if ((this.forward(j, steps, this.morning(d))?.end ?? Infinity) <= by + 1e-6) { floor = this.morning(d); break; }
    }
    if (!kept && at && at.end > by + 1e-6) {
      // as late as it is still in time: from its last moment back, in longer and longer steps, then day by day between the last two
      const tryDay = (d: Day) => { const x = this.forward(j, steps, Math.max(floor, this.morning(d))); return x && x.end <= by + 1e-6 ? x : null; };
      const last = Math.min(this.dayOf(first), this.dayOf(this.inHand(cal, this.begins.get(j.id) ?? floor))), least = this.dayOf(floor);
      let late = last + 1, just: ReturnType<Fit["forward"]> = null;
      for (let d = last, n = 1; !just && d >= least; n *= 2) {
        just = tryDay(d);
        if (!just && d === least) break;
        if (!just) (late = d, d = Math.max(least, d - n));
        else for (let lo = d + 1; lo < late;) { const mid = (lo + late) >> 1, x = tryDay(mid); if (x) (just = x, lo = mid + 1); else late = mid; }
      }
      if (just) {
        at = just;
        const soonest = this.forward(j, steps, floor)?.starts[0] ?? Infinity;
        if (soonest < (at.starts[0] ?? 0) - 1e-6) this.backed.set(j.id, at.starts[0] - soonest);
      }
      const soon = at.end > by + 1e-6 && floor < first ? this.forward(j, steps, floor) : null;
      if (soon && soon.end < at.end - 1e-6) at = soon;
      const over = this.ds.overtime && at.end > due + 1e-6 ? this.forward(j, steps, floor, Infinity) : null;
      if (over && over.end < at.end - 1e-6) {
        (at = over, ot = Infinity);
        // no more of it than it takes to be in time
        for (let lo = this.dayOf(floor), hi = this.dayOf(over.end); over.end <= due + 1e-6 && lo < hi;) {
          const mid = (lo + hi) >> 1, less = this.forward(j, steps, floor, this.morning(mid));
          if (less && less.end <= due + 1e-6) (hi = mid, at = less, ot = this.morning(mid)); else lo = mid + 1;
        }
      }
    }
    if (at && need && lead === null && !j.firm && steps.length && j.keeps !== null) at = this.asLate(j, steps, at, floor, by, due, need.day, ot);
    const from = at ? at.starts[0] ?? first : first;
    // its parts, by the hour the step that uses them would start
    const here = steps.map(() => -Infinity);
    let share = 1, waits: Done["waits"] = null, longest = 1e-6;
    // (a changeover the Schedule has on the evening before its parts come stays there: they are needed when it is over)
    const needed = kept ? kept.runs : at?.starts, inTime = kept ? (hr: number, k: number) => (hr <= kept.runs[k] + 1e-6 ? -Infinity : hr) : (hr: number) => hr;
    // all of them by the time the last one is there: no sooner, somebody else may need them until then
    const parts = j.wants.map((w) => ({ w, k: Math.max(0, steps.findIndex((s) => s.seq === w.seq)), comes: this.soonest(w, needed?.[Math.max(0, steps.findIndex((s) => s.seq === w.seq))] ?? from) })).sort((a, b) => b.comes - a.comes);
    const soon = (hr: number) => leads(hr) && !(j.firm && this.ready(j, this.dayOf(hr), idle ? null : hr).hr <= asked);
    const go = (need || fixed) && !whole && (parts.some((p) => inTime(p.comes, p.k) > from) || (!j.firm && this.shared(j)) || real) ? this.firstGo(j, steps, at, Math.max(due, need ? taken : 0, 0), soon, real) : 0;
    if (fixed && !this.firstLeft && !this.way.first && !j.frozen && go === 0 && !whole && !real && itsDay < taken && parts.some((p) => p.comes > from)) this.firstLeft = this.firstGo(j, steps, at, Math.max(itsDay, 0), soon, null) > 0;
    if (go > 0) {
      this.moveOn(j);
      const rest = this.split(j, go), shared = !j.firm && this.shared(rest);
      this.make(j, need, shared);
      if (!need) return void this.rests!.push(rest);
      if (!shared) return (!j.firm || j.gives[0].free) && this.waitsItsTurn(rest) ? undefined : this.settle(rest, need);
      // the run after this one takes its own share of the parts first; what is made of the next ones comes that much later
      const last = rest.wants.map((w, i) => this.coming({ ...w, qty: w.qty + this.after(rest, w) + this.after(j, j.wants[i]) }).at(-1)?.[0] ?? 0);
      const later = this.dayOf(Math.max(from, Math.min(this.morning(this.beyond), ...last.length ? [Math.max(...last)] : []))) - this.dayOf(from);
      rest.start += later;
      rest.comes = rest.comes.map(([d, q, last]) => [Math.min(this.beyond, d + later), q, last]);
      return;
    }
    // late in one go, because no gap before it is long enough: the part of it that is in time goes into the gap, the rest follows in its turn
    const some = need && !whole && at && !(this.gapLeft && !this.way.gaps) ? this.inGap(j, steps, floor, due, at, ot) : 0;
    if (some > 0) this.gapLeft = true;
    if (some > 0 && this.way.gaps) {
      const rest = this.split(j, some);
      this.make(j, need, true);
      return this.waitsItsTurn(rest) ? undefined : this.make(rest, need, true);
    }
    const can = !(this.firstLeft && !this.way.first) && (!!need || fixed) && !whole && !real && !!j.parts && !j.wants.some((w) => w.held.some((p) => p.kind === "follow_up")), look = can && this.way.first, comes = new Map<string, [number, number][]>(), mine: NonNullable<Fit["taken"]> = [];
    for (const { w, k } of parts) {
      const hr = Math.max(needed?.[k] ?? first, ...parts.filter((p) => p.k <= k && p.comes < this.morning(this.beyond)).map((p) => p.comes), ...here.slice(0, k + 1).filter((x) => x < Infinity));
      const was = this.taken;
      this.taken = look ? [] : null;
      const got = this.obtain(w, w.qty, { hr, day: this.dayOf(hr) }), there = got.filter((g) => g.day < this.beyond), own = new Set(got);
      if (can) {
        const left = w.qty - got.reduce((t, g) => t + g.qty, 0);
        comes.set(w.id, [...got.map((g): [number, number] => [this.hours.get(g)!, g.qty]), ...(left > EPS ? [[Infinity, left] as [number, number]] : [])]);
      }
      if (look) mine.push(...this.taken!.filter((x) => own.has(x.g)));
      this.taken = was;
      share = Math.min(share, there.reduce((s, g) => s + g.qty, 0) / w.qty + 1e-7);
      const on = Math.max(-Infinity, ...there.map((g) => this.hours.get(g)!).map((hr) => inTime(hr, k)));
      if (steps.length) here[k] = Math.max(here[k], on); else here[0] = Math.max(here[0] ?? -Infinity, on);
      if (on - (at?.starts[k] ?? from) > longest) (longest = on - (at?.starts[k] ?? from), waits = { want: w.id, day: Math.max(...there.map((g) => g.day)) });
    }
    if (can && longest > 1e-6) { // now that what makes its parts has its place, they may come later than it seemed
      const cut = this.firstGo(j, steps, at, Math.max(due, need ? taken : 0, 0), soon, comes);
      if (cut > 0) this.firstLeft = true;
      if (cut > 0 && look) {
        this.moveOn(j);
        this.giveBack(mine);
        return this.make(j, need, false, comes);
      }
    }
    if (this.ds.whole(j.ps!.product) && share < 1) share = Math.floor(share * j.qty + 1e-6) / j.qty;
    if (share >= 1 - 1e-6) share = 1;
    if (share <= EPS) {
      this.moveOn(j);
      waits = { want: j.wants.find((w) => !this.draws.some((g) => g.want === w.id && g.day < this.beyond))?.id ?? j.wants[0].id, day: this.beyond };
      const d = this.beyond;
      this.finish(j, { start: j.start, end: Infinity, due: d, ready: d, out: d, moved: false, steps: [], windows: new Map(), waits, missing: true }, this.lots([[d, j.qty]]), 0);
      if (!idle) this.lastly.push(j);
      return;
    }
    if (here.some((hr) => hr > -Infinity)) this.moveOn(j);
    this.book(j, steps, from, waits, here, share, ot);
    this.places.delete(j.id);
  }
  /** That hour, as many working days sooner as the company keeps in hand. */
  private inHand(cal: WorkCalendar, hr: number, more = this.way.sooner): number {
    const n = this.ds.settings.run_reserve_days + more;
    if (n === Infinity) return 0;
    return n > 0 && hr > 0 ? Math.max(0, hr - 24 * (this.dayOf(hr) - cal.addWorkdays(this.dayOf(hr), -n))) : hr;
  }
  /** What goes off is made as late as it allows, or it is gone when it is wanted: just before the runs after it, else just before it is due, else
   *  (it is late) as late as is no later still. */
  private asLate(j: Job, steps: Move[], at: { starts: number[]; runs: number[]; end: number }, floor: number, by: number, due: number, wanted: Day, ot: number): { starts: number[]; runs: number[]; end: number } {
    const good = (d: Day) => d + 1 + j.keeps! >= wanted; // what is made on that day is there the next morning
    for (const end of at.end <= due + 1e-6 && good(this.dayOf(at.starts[0])) ? [by] : [by, due, at.end]) {
      for (let d = this.dayOf(Math.min(end, this.morning(this.beyond))); this.morning(d) >= floor - 1e-6 && (end > due + 1e-6 || good(d)); d--) {
        const x = this.forward(j, steps, this.morning(d), ot);
        if (x && x.end <= end + 1e-6) return x;
      }
    }
    return at;
  }
  /** Whether the machines still have the hours for a run that begins `days` days later, so that it is there on day `by`, or done as many days
   *  later as it begins. It has them then: of several that could all come later, each finds the hours the others would take. */
  roomLater(id: string, days: number, by: Day): boolean {
    const j = this.jobs.get(id), was = this.done.get(id);
    if (j?.kind !== "make") return true;
    const on = new Map(was?.steps.map((x) => [x.seq, x.resource])), steps = this.moves(j).map((m) => (on.has(m.seq) ? { ...m, on: [on.get(m.seq)!] } : m)), start = (was?.start ?? j.start) + days, at = this.forward(j, steps, this.morning(start));
    const then = at && this.ready(j, steps.length ? this.dayOf(at.starts[0]) : this.dayOf(this.workday(this.margins(j).cal, at.end)), steps.length ? at.end : null);
    const room = !!then && (then.day <= by || (then.out <= by && !!was && then.out <= was.out + days));
    if (room && steps.length) this.book(j, steps, this.morning(start), null, steps.map(() => -Infinity), 1, 0, () => {});
    return room;
  }
  /** The hours of a step by day. */
  daily(s: Step): [Day, number][] {
    const hours = this.machines.hours(s.resource, s.unit), work: Days = s.days ? [...byDay(hours, s.start, s.run, s.until, this.turn), ...s.days] : byDay(hours, s.start, s.end, s.until, this.turn), out = new Map<Day, number>();
    for (const [d, h] of work) out.set(this.origin + d, (out.get(this.origin + d) ?? 0) + h);
    return [...out];
  }
  private dated(j: Job, at: { start: Day } | { available: Day }): { start: Day; ops: Map<number, Day> } {
    try {
      const s = scheduleMake(this.ds, j.ps!, j.qty, at);
      return { start: s.ops[0]?.start ?? s.start_date, ops: new Map(s.ops.map((o) => [o.seq, o.start])) };
    } catch (e) {
      if (!(e instanceof NoWorkingTime)) throw e;
      return { start: j.start, ops: new Map() };
    }
  }
  private put(j: Job, s: Move, slot: Slot): Step {
    const step: Step = Object.assign(slot, { seq: s.seq, hours: s.work, labor: s.labor, labor_hours: s.labor_hours, tools: s.tools }), { product } = j.ps!;
    this.machines.book(step, s.setup, product, this.group.get(product)!, j.id, s.tools);
    return step;
  }
  /** What has its dates from the Schedule has its place on the machines before anything else, each step at its hour, for the runs around it were given
   *  theirs beside those. One whose place isn't there any more finds another in its turn. So does what comes after one that had its hour before today and isn't done yet: that
   *  one goes first, and has no gap of the right length before the hours of the others. */
  private keepPlaces(): void {
    const now = this.morning(this.origin), behind = new Set<string>(); // the machines with a run that should have begun already
    const all = [...this.jobs.values()].filter((j) => j.kind === "make" && j.hours?.size).map((j) => ({ j, places: this.moves(j).map((s) => ({ s, place: null as Step | null })) }));
    const asks = (s: Move) => s.days === null && s.setup + s.work > EPS && s.on.length > 0;
    for (const x of all.flatMap(({ j, places }) => places.flatMap((p) => (asks(p.s) && j.hours!.has(p.s.seq) ? [{ j, p, ...j.hours!.get(p.s.seq)! }] : []))).sort((a, b) => a.from - b.from || a.to - b.to)) {
      if (x.from < now - 1e-3) for (const id of x.p.s.on) behind.add(id);
      if (x.p.s.on.some((id) => behind.has(id))) continue;
      const { from, to } = x, at = (ot: number) => { const slot = this.machines.first(x.p.s, from, x.j.ps!.product, this.group.get(x.j.ps!.product)!, ot, x.unit); return slot && slot.start <= from + 1e-3 ? slot : null; };
      let slot = at(0);
      // it was given overtime: as many days of it as it takes to be done then
      if (this.ds.overtime) for (let d = this.dayOf(from) + 1; slot && slot.end > to + 1e-3 && d <= this.dayOf(to) + 1; d++) slot = at(this.morning(d)) ?? slot;
      if (slot) x.p.place = this.put(x.j, x.p.s, slot);
    }
    for (const { j, places } of all) {
      this.places.set(j.id, places.map((p) => p.place));
      if (places.some((p) => asks(p.s) && !p.place)) this.moveOn(j);
    }
  }
  /** It can't stay in the place it had. */
  private moveOn(j: Job): void {
    for (const s of this.places.get(j.id) ?? []) if (s) this.machines.unbook(s, s.tools);
    this.places.delete(j.id);
  }
  /** Take the hours, each step after the one before and after its parts. */
  private book(j: Job, steps: Move[], from: number, waits: Done["waits"], here: number[], share = 0, ot = 0, finish = this.finish): void {
    const { cal, before, lead } = this.margins(j), product = j.ps!.product, group = this.group.get(product)!, places = this.places.get(j.id), out: Step[] = [], windows = new Map<number, Day>();
    let at = Math.max(from, here[0] ?? -Infinity), first: Day | null = null, begun: Map<number, Day> | null = null, end: number | null = null, run: { slot: Step; inOneGo: boolean } | null = null;
    if (!steps.length) first = this.dayOf(at = lead ? this.workday(cal, at) : this.morning(this.dayDone(at) + (at > this.morning(this.origin) ? 1 : 0)));
    steps.forEach((s, i) => {
      at = Math.max(at, here[i], begun?.has(s.seq) ? this.morning(begun.get(s.seq)!) : 0);
      run = null;
      if (s.days !== null) {
        at = this.workday(cal, at);
        windows.set(s.seq, this.dayOf(at));
        if (s.days) end = at = this.morning(cal.addWorkdays(this.dayOf(at), s.days - 1) + 1);
      } else if (s.setup + s.work <= EPS || !s.on.length) {
        const on = this.open(cal, at);
        if (on > at && end !== null) end = on;
        windows.set(s.seq, this.dayOf(at = on));
      } else {
        const slot = places?.[i] ?? this.machines.first(s, at, product, group, ot);
        if (!slot) { windows.set(s.seq, this.dayOf(at)); return; }
        const step = places ? slot as Step : this.put(j, s, slot);
        out.push(step);
        windows.set(s.seq, this.dayOf(slot.start));
        end = at = slot.end;
        run = { slot: step, inOneGo: j.ps!.operations[i].batch_qty !== null };
      }
      if (s.queue) end = at = this.later(cal, at, s.queue);
      if (first === null) {
        first = windows.get(s.seq)!;
        if (lead !== null) begun = this.dated(j, { start: before ? cal.addWorkdays(first, -before) : first }).ops; // its steps have days of their own
      }
    });
    if (share <= 0) { this.done.get(j.id)!.steps = out; return; } // it has a place on the machines, and no goods
    const day = first!, done = this.ready(j, day, end), good = share * j.qty, lots: Omit<Lot, "supply" | "kind">[] = [];
    const last = j.keeps === null ? undefined : j.keeps;
    let made = 0;
    const r = run as { slot: Step; inOneGo: boolean } | null;
    if (r && !r.inOneGo) {
      const hours = this.machines.hours(r.slot.resource, r.slot.unit), whole = this.ds.whole(product), days = r.slot.days ?? byDay(hours, r.slot.run, r.slot.end, ot, this.turn), all = days.reduce((sum, [, h]) => sum + h, 0);
      let worked = 0, k = 0;
      for (let d = this.dayOf(r.slot.run); this.morning(d + 1) < r.slot.end - 1e-6 && all > EPS; d++) {
        for (; k < days.length && this.origin + days[k][0] <= d; k++) worked += days[k][1];
        const x = good * Math.min(1, worked / all), q = (whole ? Math.floor(x + 1e-6) : x) - made;
        if (q <= EPS) continue;
        const on = this.ready(j, day, this.morning(d + 1)); // (a day's work is there the next morning)
        const queue = j.ps!.operations.at(-1)!.queue_workdays, due = queue ? this.ready(j, day, this.later(cal, this.morning(d + 1), queue)) : on;
        lots.push({ hr: due.hr, day: due.day, out: due.out, left: q, last: last === undefined ? undefined : due.day + last });
        made += q;
      }
    }
    if (good - made > EPS) lots.push({ hr: done.hr, day: done.day, out: done.out, left: good - made, last: last === undefined ? undefined : done.day + last });
    if (j.qty - good > EPS) lots.push({ hr: Infinity, day: this.beyond, out: this.beyond, left: j.qty - good });
    const start = before ? cal.addWorkdays(day, -before) : day, late = j.qty - good > EPS;
    finish.call(this, j, { start, end: Math.max(end ?? this.morning(done.due), lead === null ? 0 : this.morning(done.due)), due: done.due, ready: late ? this.beyond : done.day, out: late ? this.beyond : done.out, moved: true, steps: out, windows, waits, missing: late }, lots, share);
  }
}
