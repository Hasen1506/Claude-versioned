// What a what-if change says on its button, in the comparison and in the name of a version kept from it. `name` puts
// names in place of ids where a person reads it.

interface Change {
  kind?: string; pct: number; days: number; start?: string | null; products?: string[] | null;
  supplier: string; resource: string; location?: string | null; customer: string; currency: string;
}

export function chipLabel(raw: unknown, name: (id: string) => string = (id) => id): string {
  const c = (raw ?? {}) as Change;
  const by = (v: number | string) => `${Number(v) > 0 ? "+" : Number(v) < 0 ? "−" : ""}${Math.abs(Number(v))}`;
  const days = (v: number) => `${v} ${Math.abs(v) === 1 ? "day" : "days"}`;
  const only = (ids?: string[] | null) => (ids?.length ? ` for ${ids.map(name).join(", ")}` : "");
  switch (c.kind) {
    case "demand": return `Demand ${by(c.pct)}%${only(c.products)}`;
    case "supplier_out": return `${name(c.supplier)} can't deliver`;
    case "lead_time": return `${c.supplier ? name(c.supplier) : "Suppliers"} ${days(Math.abs(c.days))} ${c.days < 0 ? "faster" : "slower"}`;
    case "add_shift": return `One more shift on ${name(c.resource)}`;
    case "lane_delay": return `Transport ${c.location ? `through ${name(c.location)} ` : ""}${days(c.days)} slower`;
    case "machine_down": return `${name(c.resource)} stopped for ${days(c.days)}${c.start ? ` from ${c.start}` : ""}`;
    case "customer_price": return `Prices ${by(c.pct)}% for ${name(c.customer)}`;
    case "safety_days": return `${days(c.days)} of safety stock${only(c.products)}`;
    case "fx": return `${c.currency.toUpperCase()} ${by(c.pct)}%`;
    case "supplier_price": return `Purchase prices ${by(c.pct)}%${c.supplier ? ` at ${name(c.supplier)}` : ""}${only(c.products)}`;
    default: return "Change";
  }
}
