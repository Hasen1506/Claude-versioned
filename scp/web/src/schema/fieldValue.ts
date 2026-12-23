// What a form shows for a field, and what it writes. A record may hold a value under another name the engine also
// reads (an imported "moq" for "min_order_qty"): the form shows it, and writing the field takes the other name away,
// so the two can never disagree. A field nobody filled in shows the value the engine uses then.
import type { JsonSchemaNode } from "../api/client";

type Obj = Record<string, unknown>;
const held = (v: unknown) => v !== undefined && v !== null && v !== "";

export function shownValue(raw: JsonSchemaNode, record: Obj, key: string): unknown {
  const own = record[key];
  if (held(own) && own !== raw.default) return own;
  for (const name of raw["x-also"] ?? []) if (held(record[name])) return record[name];
  for (const name of raw["x-loss"] ?? []) if (typeof record[name] === "number") return +(1 - (record[name] as number)).toFixed(6);
  return own === undefined ? raw.default : own;
}

export function withValue(raw: JsonSchemaNode, record: Obj, key: string, value: unknown): Obj {
  const next = { ...record };
  for (const name of [...raw["x-also"] ?? [], ...raw["x-loss"] ?? []]) delete next[name];
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}
