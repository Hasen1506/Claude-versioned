/** What the risk test (risk.ts) is asked and answers; the web screen reads the same types. */
export interface RiskConfig {
  trials: number; seed: number;
  /** How far the forecast can be off (standard deviation ÷ forecast), and how much the products move together. */
  demand_cv: number; demand_correlation: number;
  /** The chance that a supplier delivers everything late, and by how many days. */
  supplier_late_prob: number; supplier_late_days: number;
  lane_late_prob: number; lane_late_days: number;
  /** The chance that a machine loses part of its hours over the whole horizon. */
  machine_loss_prob: number; machine_loss: number;
}
export interface RiskSpread { mean: number; p5: number; p10: number; p50: number; p90: number; p95: number }
export interface RiskProduct {
  location: string; product: string; demand: number;
  /** Units late in the plan as it stands. */
  late_now: number;
  /** The share of runs where more is late than in the plan as it stands. */
  worse_prob: number;
  late_units: number;
  /** null: the product has no selling price */
  late_value: number | null; late_value_p95: number | null;
}
export interface RiskCause {
  id: "demand" | "supplier" | "lane" | "machine"; label: string; note: string;
  /** With only this risk switched on: the average share of demand on time that it costs, and the value it makes late. */
  on_time_loss: number; late_value: number; runs: number;
}
export interface RiskResult {
  ok: true; currency: string; config: RiskConfig;
  /** Runs done; fewer than asked when the time limit stopped them. */
  trials: number; elapsed_ms: number;
  /** false: the company does not limit its plan to machine hours, so a machine problem changes nothing here */
  machines_limit: boolean;
  has_forecast: boolean;
  baseline: { demand_units: number; on_time: number; late_value: number; plan_cost: number };
  on_time: RiskSpread; late_value: RiskSpread; plan_cost: RiskSpread;
  /** The average value late in the worst 5% of runs. */
  late_value_worst: number;
  below_95: number; below_90: number;
  histogram: { lo: number; hi: number; count: number }[];
  products: RiskProduct[]; causes: RiskCause[]; unpriced: string[];
}
