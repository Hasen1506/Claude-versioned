/** The customer groups used while a company has made none of its own (shown as such on Promise dates). */
export const CUSTOMER_GROUPS = [
  { name: "Key accounts", priorities: [1, 2], customers: [] as string[], products: [] as string[], strategy: "win" as const, sort: "priority_date" as const },
  { name: "Standard", priorities: [3, 4, 5, 6], customers: [] as string[], products: [] as string[], strategy: "redistribute" as const, sort: "priority_date" as const },
  { name: "Low priority", priorities: [7, 8, 9], customers: [] as string[], products: [] as string[], strategy: "lose" as const, sort: "priority_date" as const },
];
