/** What the price and promotion test (priceTest.ts) is asked and answers; the web screen reads the same types. */
export interface PriceTestAsk {
  /** Change of every price, % */
  price_change_pct?: number;
  promo_product?: string | null; promo_discount_pct?: number;
  /** Change of demand from something else (weather, a holiday), %. With a series: the change of that series. */
  other_change_pct?: number;
  other_name?: string;
  /** An outside index by date; its effect on sales is measured from the sales history. */
  series?: { date: string; value: number }[];
  /** Used for products whose sales history shows no price effect: % more sold when the price falls 1%. */
  assumed_response?: number;
}
export interface PriceTestRow {
  product: string; name: string; family: string;
  price: number | null; unit_cost: number | null;
  /** The open part of the forecast: orders already taken keep their price and quantity. */
  qty: number; new_qty: number;
  /** % change of sales for 1% change of price, and whether the sales history shows it or it is the assumption. */
  response: number; response_basis: "measured" | "assumed"; fit: number | null; points: number;
  /** What happened to this product in past promotions of the promoted one. */
  side: "promoted" | "measured" | "no_effect" | "not_measured" | "other_family"; side_rate: number;
  from_price: number; from_side: number; from_other: number;
  /** null: no selling price, or (margin) no cost */
  revenue_change: number | null; margin_change: number | null;
}
export interface PriceTestResult {
  ok: true; currency: string; promo_product: string;
  asked: Required<Omit<PriceTestAsk, "series" | "promo_product">>;
  totals: {
    qty: number; new_qty: number; revenue_change: number; margin_change: number;
    /** Units whose price response is measured, not assumed. */
    measured_qty: number; without_price: number; without_cost: number;
  };
  /** The outside series against total sales; null: no series given */
  other: { name: string; response: number; fit: number; points: number; significant: boolean } | null;
  other_effect_pct: number;
  /** How much more of the promoted product must sell at the lower price to earn the margin it earns now, %.
   *  null: no price or cost known, or the lower price does not cover the cost. */
  break_even_pct: number | null;
  rows: PriceTestRow[];
}
