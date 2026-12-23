/** Reading what was sent: used by the routes and by the workers that do the calculating. */
import { readDataset } from "../engine/validate.ts";
import { normalizeDataset } from "../examples.ts";
import type { Dataset } from "../types.ts";

export type Json = Record<string, unknown>;
export const isObject = (x: unknown): x is Json => x !== null && typeof x === "object" && !Array.isArray(x);
export const text = (x: unknown): string => (typeof x === "string" ? x : typeof x === "number" ? String(x) : "");

/** The company's data in a request body. "refuse": anything unfinished is a 422; "keep": as sent; "drop": unfinished
 *  records are left out. */
export function datasetIn(body: unknown, unfinished: "refuse" | "keep" | "drop" = "refuse"): Dataset {
  const raw = readDataset(body, unfinished);
  return unfinished === "keep" ? (raw as Dataset) : normalizeDataset(raw);
}
