// The one reader of a spreadsheet's cells and headings. Files dropped on the start page, a table's upload and the
// scheduled imports all read a number, a date and a unit here, so the same cell means the same thing everywhere.
// What can be read two ways is not read: the caller asks, or leaves the row out and says so.

const MONEY = "rs\\.?|inr|usd|us\\$|eur|gbp|aed|₹|\\$|€|£";
const LEADS = new RegExp(`^(?:${MONEY})\\s*`, "i"), TRAILS = new RegExp(`\\s*(?:/-|${MONEY})$`, "i");

/** A number as people type it: "Rs.2,450", "1,23,456", "₹640/-", "(25)", "25-", "1.234,56". Null when it isn't one. */
export function readNumber(text: string): number | null {
  let s = text.trim().replace(LEADS, "").replace(TRAILS, "").replace(/\/-$/, "").replace(/[\s\u00a0]/g, "");
  let sign = 1;
  if (/^\(.*\)$/.test(s)) { sign = -1; s = s.slice(1, -1); }
  if (/^-/.test(s)) { sign = -sign; s = s.slice(1).replace(LEADS, ""); } else if (/-$/.test(s)) { sign = -sign; s = s.slice(0, -1); }
  s = s.replace(/^\+/, "");
  if (/^[1-9]\d{0,2}(,\d{2,3})*,\d{3}(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  else if (/^\d{1,3}(\.\d{3})+,\d+$/.test(s) || /^\d{1,3}(\.\d{3}){2,}$/.test(s) || /^\d+,\d+$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  if (!/^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return null;
  return s === "0" ? 0 : sign * Number(s);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const FULL = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthOf = (s: string): number => {
  const w = s.toLowerCase();
  return w === "sept" ? 9 : MONTHS.includes(w) ? MONTHS.indexOf(w) + 1 : FULL.indexOf(w) + 1;
};
export function isoDate(y: number, m: number, d: number): string | null {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null;
}
const year = (s: string) => (s.length === 2 ? 2000 + +s : +s);

/** A day: 2026-12-28, 28/12/2026, 28.12.26, 28-Dec-26, 28 December 2026, Dec 28, 2026, 20261228 or Excel's day number. */
export function readDate(text: string, dayFirst: boolean): string | null {
  const s = text.trim().replace(/^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*[ ,]+/i, "");
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/.exec(s) ?? /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return isoDate(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?: \d{1,2}:\d{2}.*)?$/.exec(s);
  if (m) return dayFirst ? isoDate(year(m[3]), +m[2], +m[1]) : isoDate(year(m[3]), +m[1], +m[2]);
  m = /^(\d{1,2})(?:st|nd|rd|th)?[ ./-]*([A-Za-z]{3,})\.?[ ,./-]*(\d{4}|\d{2})$/.exec(s);
  if (m && monthOf(m[2])) return isoDate(year(m[3]), monthOf(m[2]), +m[1]);
  m = /^([A-Za-z]{3,})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})$/.exec(s);
  if (m && monthOf(m[1])) return isoDate(+m[3], monthOf(m[1]), +m[2]);
  if (/^\d{5}(\.\d+)?$/.test(s)) return new Date(Math.floor(Number(s) - 25569) * 864e5).toISOString().slice(0, 10);
  return null;
}

/** A month or a week instead of a day: "Oct 2026", "October-26", "2026-10", "10/2026", "2026-W41", "W41 2026". The
 *  quantity is then a total over that period. */
export function readPeriod(text: string): { start: string; days: number } | null {
  const s = text.trim();
  const month = (y: number, m: number) => (m < 1 || m > 12 || y < 1900 ? null : { start: isoDate(y, m, 1)!, days: new Date(Date.UTC(y, m, 0)).getUTCDate() });
  let m = /^([A-Za-z]{3,})\.?[ \-/',]*(\d{4}|\d{2})$/.exec(s);
  if (m && monthOf(m[1])) return month(year(m[2]), monthOf(m[1]));
  m = /^(\d{4})[-/.](\d{1,2})$/.exec(s);
  if (m) return month(+m[1], +m[2]);
  m = /^(\d{1,2})[-/.](\d{4})$/.exec(s);
  if (m) return month(+m[2], +m[1]);
  const w = /^(\d{4})[- ]?W(\d{1,2})$/i.exec(s), v = /^W(?:eek)?\s*(\d{1,2})[ \-/,]+(\d{4})$/i.exec(s);
  if (!w && !v) return null;
  const [y, n] = w ? [+w[1], +w[2]] : [+v![2], +v![1]];
  if (n < 1 || n > 53) return null;
  const jan4 = Date.UTC(y, 0, 4), monday = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * 864e5 + (n - 1) * 7 * 864e5;
  return { start: new Date(monday).toISOString().slice(0, 10), days: 7 };
}

// ---- units ---------------------------------------------------------------------------------------------------------
/** What a unit measures, and how many of the smallest one it holds. A pack has no size of its own: it has to be told. */
export interface Unit { of: "piece" | "pack" | "mass" | "volume" | "length" | "time" | "money" | "percent"; name: string; size: number }
const UNITS: [Unit["of"], string, number, string][] = [
  ["piece", "EA", 1, "ea each pc pcs piece pieces no nos number numbers unit units"], ["piece", "pair", 2, "pair pairs prs"],
  ["piece", "dozen", 12, "dozen dozens doz dz dzn"], ["piece", "gross", 144, "gross grs"], ["piece", "thousand", 1000, "000 000s thousand thousands"],
  ["pack", "carton", 0, "ctn ctns carton cartons cartoon"], ["pack", "box", 0, "box boxes bx"], ["pack", "case", 0, "case cases cs"], ["pack", "pack", 0, "pack packs packet packets pkt pkts pk"],
  ["pack", "pallet", 0, "pallet pallets plt"], ["pack", "bag", 0, "bag bags"], ["pack", "drum", 0, "drum drums"], ["pack", "roll", 0, "roll rolls"], ["pack", "bundle", 0, "bundle bundles bdl"], ["pack", "crate", 0, "crate crates"],
  ["mass", "g", 1, "g gm gms gram grams"], ["mass", "kg", 1000, "kg kgs kilo kilos kilogram kilograms"], ["mass", "quintal", 1e5, "quintal quintals qtl"], ["mass", "t", 1e6, "t mt ton tons tonne tonnes"],
  ["volume", "ml", 1, "ml millilitre millilitres"], ["volume", "L", 1000, "l ltr ltrs litre litres liter liters"], ["volume", "kL", 1e6, "kl kilolitre kilolitres"],
  ["length", "mm", 1, "mm"], ["length", "cm", 10, "cm"], ["length", "m", 1000, "m mtr mtrs metre metres meter meters"],
  ["time", "minutes", 1 / 1440, "min mins minute minutes"], ["time", "hours", 1 / 24, "h hr hrs hour hours"], ["time", "days", 1, "d day days"], ["time", "weeks", 7, "wk wks week weeks"], ["time", "months", 30, "month months mth mths"],
  ["money", "INR", 1, "rs inr ₹ rupee rupees"], ["money", "USD", 1, "usd $ us$ dollar dollars"], ["money", "EUR", 1, "eur € euro euros"], ["money", "GBP", 1, "gbp £"], ["money", "AED", 1, "aed dirham dirhams"],
  ["percent", "%", 1, "% pct percent percentage"],
];
const BY_WORD = new Map<string, Unit>(UNITS.flatMap(([of, name, size, words]) => words.split(" ").map((w): [string, Unit] => [w, { of, name, size }])));
export const readUnit = (text: string): Unit | null => BY_WORD.get(text.trim().toLowerCase().replace(/^['’]/, "").replace(/\.$/, "").replace(/s\.$/, "s")) ?? null;

/** How many of `to` one `from` holds: 12 for a dozen in pieces, 0.001 for a gram in kilograms. Null when no rule says. */
export function unitsIn(from: string, to: string): number | null {
  if (from.trim().toLowerCase() === to.trim().toLowerCase()) return 1;
  const a = readUnit(from), b = readUnit(to);
  if (!a || !b || a.of !== b.of) return null;
  return a.name === b.name ? 1 : a.size && b.size ? a.size / b.size : null;
}

// ---- headings ------------------------------------------------------------------------------------------------------
export const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export interface Heading {
  /** Every letter and digit of it, and the same without its unit: "Lead Time (Weeks)" is leadtimeweeks and leadtime. */
  full: string; key: string;
  words: string[];
  unit: Unit | null;
  /** What it is counted for: "Qty per 100 kg" is per 100 kg, "Price per dozen" per dozen. */
  per: { qty: number; unit: Unit | null; word: string } | null;
}
// words that are a unit only when set apart: "Item No" is not a number of pieces
const SHORT = new Set(["no", "nos", "number", "numbers", "min", "g", "t", "l", "m", "h", "d", "k", "cs", "mt", "each", "gross"]);

/** What a column's heading says: its name, and the unit its cells are in. */
export function readHeading(text: string): Heading {
  let unit: Unit | null = null, per: Heading["per"] = null, rest = text.trim().replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ");
  const counted = (s: string) => {
    const m = /(?:^|\s|\/)\s*(?:per|\/|for|for each|for every)?\s*(\d[\d,.]*)?\s*([a-z]+)?\s*(?:batch|lot)?\s*$/i.exec(s);
    return m && (m[1] || m[2]) ? { qty: m[1] ? readNumber(m[1]) ?? 1 : 1, unit: m[2] ? readUnit(m[2]) : null, word: (m[2] ?? "").toLowerCase() } : null;
  };
  const one = (s: string) => {
    const t = s.trim().toLowerCase().replace(/^in\s+/, "");
    const slash = /^(.+?)\s*(?:\/|\bper\b)\s*(.+)$/.exec(t);
    if (slash) { const u = readUnit(slash[1]); if (u) unit ??= u; per ??= counted(slash[2]); return !!u; }
    const p = /^(?:per|for)\s+(.+)$/.exec(t);
    if (p) { per ??= counted(p[1]); return true; }
    const u = readUnit(t);
    if (u) unit ??= u;
    return !!u;
  };
  rest = rest.replace(/[([]([^)\]]*)[)\]]/g, (_, inside: string) => { one(inside); return " "; });
  if (/%/.test(rest)) { unit ??= readUnit("%"); rest = rest.replace(/%/g, " "); }
  rest = rest.replace(/₹|€|£|\bus\$|\$/gi, (c) => { unit ??= readUnit(c); return " "; });
  const p = /^(.*\S)\s*(?:\/|\bper\b)\s*(\S.*)$/i.exec(rest);
  if (p && !/\d\s*\/\s*\d/.test(rest)) { per ??= counted(p[2]); if (per) rest = p[1]; }
  let words = rest.toLowerCase().split(/[^a-z0-9₹$€£]+/).filter(Boolean);
  const whole = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.length > 1) {
    const last = words.at(-1)!, u = readUnit(last), apart = words.at(-2) === "in";
    if (u && (apart || !SHORT.has(last))) { unit ??= u; words = words.slice(0, apart ? -2 : -1); }
    const first = words[0], f = words.length > 1 ? readUnit(first) : null;
    if (f?.of === "money") { unit ??= f; words = words.slice(1); }
  }
  return { full: plain(text), key: words.join("").replace(/[^a-z0-9]/g, ""), words: whole, unit, per };
}

/** How many a recipe's title says it makes: "RECIPE - for 100 kg batch", "Batch size: 250 L", "BOM per 12 nos". */
export function readBatch(title: string): Batch | null {
  // "Recipe per kg (batch size 500 kg)": the quantities are for 1 kg, whatever is cooked at a time. And "Recipe per dozen"
  const one = readUnit(/\bper\s+([a-z]+)\b/i.exec(title)?.[1] ?? "");
  if (one && COUNTED.has(one.of)) return { qty: 1, unit: one };
  const said = /\b(?:for|per|makes|making|yields?|output|basis|(?:batch|lot)(?:\s+(?:size|qty|quantity|weight|of))?|(?:base|std|standard)\s+(?:qty|quantity|batch))\s*[:=\u2013-]?\s*(?:of\s+|each\s+|every\s+)?(\d[\d,.]*)\s*([a-z]+)\b/gi;
  // "for 500 ml bottle" is a size, unless what follows says it isn't
  const ends = /^\s*(?:batch|lot|mix|output|yield|product|finished|of\b|[^\sa-z0-9]|(?:dt|dtd|dated|date|as on|wef|rev|ref)\b|$)/i;
  const text = title.replace(/(\d\s*[a-z]+\s*)[([]/gi, "$1; ").replace(/[_()[\]]/g, " "), found = [said, /\b(\d[\d,.]*)\s*([a-z]+)\s+(?:batch|lot|mix)\b/gi].flatMap((re) => [...text.matchAll(re)]);
  for (const m of found) {
    const qty = readNumber(m[1].replace(/[.,]$/, "")), unit = readUnit(m[2]);
    if (qty && qty > 0 && unit && COUNTED.has(unit.of) && ends.test(text.slice(m.index + m[0].length))) return { qty, unit };
  }
  // "For 100 pumps", "for 10 sets": so many of whatever it is called
  for (const m of found) {
    const qty = readNumber(m[1].replace(/[.,]$/, "")), word = m[2].toLowerCase();
    // "for 2 nos motor" can be a recipe of two or a panel for two motors, which no name settles: it is asked
    if (qty && qty > 1 && Number.isInteger(qty) && readUnit(word)?.of === "piece") {
      const rest = text.slice(m.index + m[0].length);
      return { qty, unit: readUnit("EA")!, word: `${word} ${/^\s*([a-z0-9]*)/i.exec(rest)![1].toLowerCase()}`, ...(PIECES.test(word) && ONLY_BOM.test(text.slice(0, m.index)) ? { of: rest.trim() } : {}) };
    }
    if (qty && qty > 1 && Number.isInteger(qty) && word.length > 2 && !readUnit(word) && !NO_THING.test(word)) return { qty, unit: readUnit("EA")!, word, called: `${word}${text.slice(m.index + m[0].length).split(/\b(?:for|with|of|in|to|by|w)\b|[^\sa-z0-9]/i)[0]}` };
  }
  // "Batch Size: 50": of whatever the product is counted in
  const b = /\b(?:(?:batch|lot)\s+(?:size|qty|quantity|of)|(?:base|std|standard)\s+(?:qty|quantity|batch))\s*[:=\u2013-]?\s*(\d[\d,]*(?:\.\d+)?)\s*(?=$|[^\sa-z0-9%.,]|(?:dt|dtd|dated|date|as on|wef|rev|ref)\b)/i.exec(text), size = b && readNumber(b[1]);
  if (size && size > 1) return { qty: size, unit: readUnit("EA")!, bare: true };
  // "BOM - 100 nos", and "PUMP - 100 Nos" when it is about the pump
  const m = /^(.*?)[\s:=\u2013-]*(?<![\d.,])(\d[\d,]*)\s*(nos|pcs|pieces|units)\s*\.?\s*$/i.exec(text), qty = m && readNumber(m[2]);
  if (!m || !qty || qty < 2) return null;
  const of = m[1].replace(BOM, " ").trim();
  return !of && m[1].trim() ? { qty, unit: readUnit("EA")! } : /[a-z]{2}/i.test(of) ? { qty, unit: readUnit("EA")!, word: `${m[3].toLowerCase()} ${of}`, of, last: true } : null;
}
const BOM = /\b(?:bom|bill of materials?|recipe|formula|(?:parts?|materials?)(?: list)?)\b/gi, ONLY_BOM = /^\W*(?:(?:bom|bill of materials?|recipe|formula|(?:parts?|materials?)(?: list)?|(?:batch|lot)(?: size| qty| quantity)?)\W*)?$/i, PIECES = /^(nos|pcs|pieces|units)$/i;
/** How many a recipe's title says it makes. `word` is what it calls them when that is no unit: "100 pumps". */
export interface Batch {
  qty: number; unit: Unit; word?: string;
  /** That word and what follows it: "control panels". */
  called?: string;
  /** What the count is of, by the title's own words: "100 nos pump". `last`: the count stands after it, "PUMP - 100 Nos". */
  of?: string; last?: boolean;
  /** "Batch Size: 50" names no unit: it is the product's own. */
  bare?: boolean;
}
const COUNTED = new Set<Unit["of"]>(["piece", "pack", "mass", "volume", "length"]);
// a size, a time or a version, not a number of things made
const NO_THING = /^(phase|pole|poles|stage|way|core|ply|star|speed|inch|inches|watt|watts|volt|volts|amp|amps|rpm|bar|bhp|kva|people|persons|shifts?|years?|quarters?|revision|rev|version|batch|batches|lots?|orders?|customers?|and|the|to|or|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)$/;
const WHITE = /^(black|white|blue|red|green|grey|gray|brown|yellow|silver|gold|golden|ivory|cream|large|medium|small|mini|big|new|old|assembly|assy|model|type|series|single|double|deluxe|premium|standard|std|nos|pcs|pieces|units)$/;
/** What a product is, by its name: a "Motor Control Panel" is a panel and a "Panel for 2 motors" too, a "Ceiling Fan 48 inch White" is a fan. */
const headOf = (name: string): string => {
  const words = name.toLowerCase().split(/\b(?:for|with|of|in|to|by|w)\b|[,;([/]|\s\d/)[0].split(/[^a-z]+/).filter((w) => w.length > 2);
  return words.filter((w) => !WHITE.test(w) && !readUnit(w)).at(-1) ?? "";
};
const stemOf = (word: string) => word.replace(/(?<=[sxzh])es$|s$/, "").replace(/ie$/, "y");
/** Do the title's words name this product (its code, then its name), and not only something in it? "2 nos motor" over a
 *  "Motor Control Panel" is what the panel is for, perhaps. */
const namesIt = (words: string, name: string) => {
  const at = words.toLowerCase(), code = name.trim().split(/\s+/)[0].toLowerCase(), called = name.trim().slice(code.length).trim() || name, head = headOf(called);
  if (!head || !/[a-z]{3}/.test(at.replace(/\b(nos|pcs|pieces|units)\b/g, "")) || (at.split(/\s+/).includes(code) && (/\d/.test(code) || code === called.toLowerCase() || !called.toLowerCase().split(/[^a-z0-9]+/).includes(code)))) return true;
  return at.split(/[^a-z0-9]+/).some((w) => w.length > 2 && stemOf(w) === stemOf(head));
};
/** Is that word this product's own name? "pumps" is, of a "Pump 5 HP", and "3 phase" is not how many of a "3 phase motor". */
const callsIt = (batch: Batch, name: string) => {
  const stem = (batch.word ?? "").replace(/(?<=[sxzh])es$|s$/, "").replace(/ie$/, "y"), at = name.toLowerCase();
  return !batch.word || /^sets?$/.test(batch.word) || (new RegExp(`\\b${stem}`).test(at) && !new RegExp(`\\b${batch.qty}[ -]*${stem}`).test(at) && namesIt(batch.called ?? batch.word, name));
};
/** Does the title count this product by its name? Not when the count is in the name itself: a "Strip of 10 pcs". */
export const countsIt = (batch: Batch, name: string) => {
  const at = name.toLowerCase();
  return !!batch.of && !new RegExp(`(?<!\\d)${batch.qty}[ -]*(?:nos|pcs|pieces|units)`).test(at) && (at.includes(batch.of.toLowerCase()) || batch.of.toLowerCase().split(/[^a-z0-9]+/).some((w) => w.length > 2 && new RegExp(`\\b${w.replace(/(?<=[sxzh])es$|s$/, "").replace(/ie$/, "y")}`).test(at)));
};
/** Is the recipe surely for as many as its title says? "100 nos pump" can be a set for a hundred: it is not when every
 *  part goes in by the hundred. A set or a pack of 24 has 24 in it itself. */
export const surely = (batch: Batch, name: string, parts: number[]) =>
  batch.of === undefined ? callsIt(batch, name) : countsIt(batch, name) && namesIt(batch.of, name) && !/\b(sets?|kits?|packs?|box|combo|assorted)\b/i.test(`${name} ${batch.of}`) && parts.length > 0 && parts.every((q) => q > 0 && Number.isInteger(+(q / batch.qty).toFixed(6)));
/** The title among these, nearest first, that says how much of this product is made. One that counts another product of the file is not about it. */
export function titleOf(titles: string[], name: string, others: () => string[]): { title: string; batch: Batch } | null {
  let maybe: { title: string; batch: Batch } | null = null;
  for (const title of titles) {
    const batch = readBatch(title);
    if (!batch) continue;
    if (!batch.last || countsIt(batch, name)) return { title, batch };
    // another one of the file, by all its words: a "Table Fan" beside it is not the title's "Ceiling Fan"
    const words = (batch.of ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
    if (!others().some((x) => countsIt(batch, x) && words.every((w) => new RegExp(`\\b${stemOf(w)}`).test(x.toLowerCase())))) maybe ??= { title, batch };
  }
  return maybe;
}
/** How many of `to` one `from` holds, roughly: a litre of most things weighs about a kilogram. Only to see whether a recipe can be right. */
export const roughly = (from: string, to: string): number | null => {
  const exact = unitsIn(from, to);
  if (exact !== null) return exact;
  const a = readUnit(from)?.of, b = readUnit(to)?.of;
  return a === "mass" && b === "volume" ? unitsIn(from, "kg")! * unitsIn("L", to)! : a === "volume" && b === "mass" ? unitsIn(from, "L")! * unitsIn("kg", to)! : null;
};

/** A recipe that puts this many times as much into something as comes out is one for a larger quantity, unless they say so. */
export const FAR_MORE = 3;
/** What a recipe with this much in it can make, going by its title: no more than goes in, but for some water nobody lists. */
export const titleFits = (inside: number, makes: number) => (inside > FAR_MORE * makes || inside * FAR_MORE < makes ? "no" : inside < 0.6 * makes ? "ask" : "yes");

const WORTH = /^(value|values|amount|amt|revenue|turnover|worth|valuation)$/, PRICED = /^(price|cost|rate|mrp|cogs)$/;
/** A heading of money for the whole row ("Stock Value (Rs)", "Sales Amount"), which is neither a quantity nor a price. */
export const isWorth = (h: Heading) => h.words.some((w) => WORTH.test(w)) || (h.words.includes("total") && h.words.some((w) => PRICED.test(w)));
/** Can this column hold a quantity? Not when it is money, a time, or a share. */
export const canCount = (h: Heading) => !isWorth(h) && !h.words.some((w) => PRICED.test(w) || /^(days|day|code|name|type|group|category|person|office|status|date|age|cover|uom)$/.test(w)) && !["money", "time", "percent"].includes(h.unit?.of ?? "");

// ---- totals --------------------------------------------------------------------------------------------------------
const OF_WHAT = "(?:qty|quantity|stocks?|value|amount|amt|pcs|nos|units?|pieces|items?|products?|skus?|balance|closing|opening|on hand|sales|orders?|kgs?|rs|inr|in|of|no|count|[cb]\\s*/?\\s*f|(?:carried|brought)(?: forward| over| down)?)(?![a-z])|[:=.()-]|\\d[\\d,.]*";
const TOTAL = new RegExp(`^(?:(?:g|gr|grand|sub|net|overall|all|final|report|sum)\\b[.]?|(?:${OF_WHAT})\\s)?[\\s-]*(?:sum[\\s-]*)?totals?(?![a-z])(?:\\s*(?:${OF_WHAT}))*\\s*$`, "i");
export const isTotalHeading = (text: string) => TOTAL.test(text.trim()) || /\btotals?$|^(?:grand |sub[- ]?)?totals?\b/i.test(text.trim()) || /^(average|avg)$/i.test(text.trim());
// "Page Total" and "Factory Total" name what is added up, never an item; "Overall" and "Colgate Total" can be a product's name, so there the numbers decide
const PART = "(?:page|sheet|report|table|section|factory|plant|works|unit|warehouse|depot|dc|godown|branch|store|shop|site|location|place|region|zone|area|city|state|country|department|dept|line|machine|shift|group|sub[ -]?group|category|family|type|brand|customer|party|dealer|supplier|vendor|company|channel|day|week|month|quarter|year|running|cumulative)s?";
const PART_TOTAL = new RegExp(`^(?:${PART}|this|the|all)(?:[ -]+(?:${PART}|wise))*[ -]+(?:sub[ -]?|grand )?totals?[ :.=-]*$|^(?:sub[ -]?|grand )?totals?[ :-]+(?:for|of|by|in|at|per)[ :-]+(?:the |this |all |each )*(?:${PART})$|^sums?[ :.=-]*$|^sum (?:of|for) (?:the |all |above|rows)`, "i");
const ONE_WORD = /^(?:(?:(?:g|gr|grand|sub)[ .-]+)?tot|[cb]\/f|overall|all together|altogether|summary|combined)[ :.=-]*$/i;
// "Tot." and "C/F" with the unit beside them are no items either; an "Overall" counted in pieces can be one
const TOT = /^(?:(?:(?:g|gr|grand|sub)[ .-]+)?tot|[cb]\/f)[ :.=-]*$/i;
const MAYBE_TOTAL = /\S\s+totals?[ :.=-]*$|^(?:sub[ -]?|grand )?totals?[ :-]+(?:for|of|by|in|at|per)\s/i;
/** A row that adds up the ones above: "Total" with nothing but numbers beside it, or "MG-750 Total" under MG-750's rows.
 *  "Total" alone is no item, place or customer either, whatever else stands in the row: `names` says which columns hold
 *  which of them, and a row with "Total" as its item's name but a code of its own is an item. `sum`: whether one of its
 *  numbers is what the rows above add up to. "Overall" with nothing but numbers beside it is a total whatever they add
 *  up to, unless `product` knows one of that name: then the sum decides. */
export function isTotalRow(cells: string[], above: (value: string, column: number) => boolean, names: number[][] = [], sum: () => boolean = () => false, product: (name: string) => boolean = () => false): boolean {
  // "Overall" with a place beside it is a product of that name, even when its number is what the others add up to
  const alone = cells.filter((c) => /[a-z0-9]/i.test(c) && readNumber(c) === null).length <= 1;
  const only = alone && cells.some((c) => readNumber(c) !== null);
  const counted = cells.some((c) => readNumber(c) !== null) && cells.filter((c) => /[a-z0-9]/i.test(c) && readNumber(c) === null && !readUnit(c)).length <= 1;
  // what a list of products names is an item, whatever its number adds up to
  const total = (cell: string) => { const c = cell.replace(/^[\s*_=~#]+|[\s*_=~#]+$/g, ""); return TOTAL.test(c) || PART_TOTAL.test(c) || (only && ONE_WORD.test(c) && !product(cell.trim())) || (counted && TOT.test(c) && !product(cell.trim())) || (((MAYBE_TOTAL.test(c) && !product(cell.trim())) || (alone && ONE_WORD.test(c))) && sum()); };
  if (names.some((cols) => { const said = cols.map((i) => (cells[i] ?? "").trim()).filter(Boolean); return said.length > 0 && said.every(total); })) return true;
  const filled = cells.map((c, i) => [c.trim(), i] as const).filter(([c]) => c);
  const at = filled.find(([c, i]) => total(c) || (/\S\s+total$/i.test(c) && above(c.replace(/\s+total$/i, "").trim(), i)));
  return !!at && filled.every(([c, i]) => i === at[1] || readNumber(c) !== null || !/[a-z0-9]/i.test(c));
}

/** A share of a whole. Under a heading that says percent, 0.5 is half a percent. Without one, a number up to 1 can be
 *  read both ways, unless the column has bigger ones: null then. */
export function readShare(text: string, percent: boolean): number | null | "unclear" {
  const n = readNumber(text.replace(/%\s*$/, ""));
  if (n === null) return null;
  return n === 0 ? 0 : percent || /%\s*$/.test(text) || Math.abs(n) > 1 ? n / 100 : "unclear";
}
