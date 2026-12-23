// What the check of the forecast against open orders takes and gives back; shared with the client.
/** Marks a changed forecast number as made by this check. */
export const FROM_ORDERS = "From open orders";

export interface OrdersAheadConfig {
  /** How many forecast periods to look at, 1 to 8. */
  periods?: number;
  /** Per period, the share of its sales normally on order by now (0 to 1); null when not known. */
  on_order?: (number | null)[];
}
export interface AheadPeriod {
  start: string;
  end: string;
  on_order: number | null;
  forecast: number;
  orders: number;
  expected: number;
  /** The planner entered a number for this period: it stays. */
  kept: boolean;
}
export interface AheadRow {
  location: string;
  product: string;
  forecast: number;
  orders: number;
  expected: number;
  periods: AheadPeriod[];
}
export interface OrdersAheadResult {
  period: "week" | "month";
  totals: { forecast: number; orders: number; expected: number; raised: number; lowered: number; kept: number };
  /** Orders for products the forecast does not cover; the plan supplies them all the same. */
  not_in_forecast: number;
  weeks: Omit<AheadPeriod, "kept">[];
  rows: AheadRow[];
  /** What to write into the forecast. */
  changes: { location: string; product: string; date: string; qty: number; reason: string }[];
}
