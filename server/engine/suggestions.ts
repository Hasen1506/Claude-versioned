/** What an order made from a suggestion of the plan keeps of it. The suggestion's number is only its place in that
 *  plan: the next plan gives the same number to something else. What stays the same is what is wanted, where and for
 *  which day, and which of several equal ones it was. `planned_for`: the day the need for its goods was found, which can be before the day it could be there. */
interface Planned { id: string; kind: string; location: string; product: string; due_date: string; made_for: string }

export function suggested(orders: Planned[]): (o: Planned) => { planned_as: string; planned_due: string; planned_nth: number; planned_for: string } {
  const nth = new Map<string, number>(), seen = new Map<string, number>();
  for (const o of orders) {
    const what = JSON.stringify([o.kind, o.location, o.product, o.due_date]), n = (seen.get(what) ?? 0) + 1;
    seen.set(what, n);
    nth.set(o.id, n);
  }
  return (o) => ({ planned_as: o.id, planned_due: o.due_date, planned_nth: nth.get(o.id) ?? 1, planned_for: o.made_for });
}
