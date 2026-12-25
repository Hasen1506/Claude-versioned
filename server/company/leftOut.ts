/** The orders a merge left out, because somebody else had ordered the same goods first: how they read, and how they are
 *  put in after all when they are wanted as well. The page uses this too. */
import type { Dataset } from "../types.ts";

type Rec = Record<string, unknown>;
type Doc = Record<string, unknown>;
const rows = (doc: Doc | Rec, name: string) => (Array.isArray(doc[name]) ? doc[name] : []) as Rec[];

/** One line of an order that was left out, because `theirs` had the goods on order already; `line` and `head` bring it back. */
export interface LeftOrder { kind: string; product: string; location: string; order: string; qty: number; due: string; theirs: { order: string; qty: number; due: string }[]; line: Rec; head: Rec | null }

/** How a left-out order reads. */
export const leftWords = (l: LeftOrder) => `${l.product}, ${l.theirs.map((t) => `${t.qty} due ${t.due} on ${t.order}`).join(", ")}; yours was ${l.qty} due ${l.due}`;

export function nextFree(old: string, taken: Set<string>): string {
  const m = /^(.*?)(\d+)$/.exec(old);
  if (!m) {
    let n = 2;
    while (taken.has(`${old}-${n}`)) n++;
    return `${old}-${n}`;
  }
  let top = Number(m[2]);
  for (const t of taken) {
    const x = /^(.*?)(\d+)$/.exec(t);
    if (x && x[1] === m[1]) top = Math.max(top, Number(x[2]));
  }
  return m[1] + String(top + 1).padStart(m[2].length, "0");
}

/** The company with orders that were left out put in after all, each under the next free number. */
export function orderAfterAll(ds: Dataset, left: LeftOrder[]): Dataset {
  const doc = ds as unknown as Doc, receipts = [...rows(doc, "receipts")], heads = [...rows(doc, "purchase_orders")], closed = rows(doc, "closed_orders"), given = new Map<string, string>();
  const lines = new Set([...receipts, ...closed, ...heads.flatMap((p) => rows(p, "cancelled_lines"))].map((r) => String(r.id))), numbers = new Set([...heads.map((p) => String(p.id)), ...[...receipts, ...closed].map((r) => String(r.po ?? ""))]);
  for (const l of left) {
    const { planned_due: _due, planned_nth: _nth, planned_for: _for, ...line } = l.line;
    let id = String(line.id), po = line.po;
    if (l.head) {
      const old = String(l.head.id), agreed = heads.findIndex((p) => p.id === old && l.head!.kind !== "standard" && p.supplier === l.head!.supplier && p.location === l.head!.location);
      if (agreed >= 0) {   // called off a scheduling agreement: under it, to be sent again
        heads[agreed] = { ...heads[agreed], sent_on: null, ...(heads[agreed].sent_on ? { sent_before: l.head.sent_before ?? null } : {}) };
        po = old;
      } else {
        if (!given.has(old)) { const to = numbers.has(old) ? nextFree(old, numbers) : old; given.set(old, to); numbers.add(to); heads.push({ ...l.head, id: to }); }
        po = given.get(old);
      }
      id = `${String(po)}${id.startsWith(`${old}-`) ? id.slice(old.length) : "-10"}`;
      while (lines.has(id)) id = `${String(po)}-${Number(id.slice(String(po).length + 1)) + 10}`;
    } else if (lines.has(id)) id = nextFree(id, lines);
    lines.add(id);
    receipts.push({ ...line, id, ...(po ? { po } : {}), planned_as: null });
  }
  return { ...ds, receipts, ...(heads.length ? { purchase_orders: heads } : {}) } as unknown as Dataset;
}
