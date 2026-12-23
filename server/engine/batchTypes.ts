/** The batch list the server gives and the client shows. */
export interface BatchRow {
  product: string; batch: string; supplier_batch: string; made_on: string | null; expires_on: string | null; days_left: number | null; expired: boolean; qty: number; value: number;
  at: { location: string; stock_type: string; qty: number; value: number }[];
  came: { date: string; qty: number; location: string; order: string | null; from: string | null }[];
  used: { order: string; product: string | null; date: string; qty: number; batches: string[] }[];
  customers: { customer: string; order: string; date: string; qty: number; product: string; batch: string }[];
}
export interface BatchView { as_of: string; currency: string; rows: BatchRow[]; unused: { location: string; product: string; qty: number; value: number }[] }
