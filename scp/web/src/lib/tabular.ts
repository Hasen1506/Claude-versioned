// Spreadsheet in, spreadsheet out: CSV/TSV text (typed, pasted or from a file) and Excel .xlsx files, read without any
// library. An .xlsx file is a zip of XML parts; the browser's DecompressionStream inflates them.

export type Grid = string[][];

/** RFC 4180 CSV, or tab-separated text when the first line has more tabs than commas (a paste from Excel). */
export function parseDelimited(text: string): Grid {
  const t = text.replace(/^﻿/, "");
  // Count separators only outside quoted fields. A title above the table has none, or a stray comma: a tab or a
  // semicolon decides at once, a comma when there are two or no later record says otherwise.
  let sep = "", quoted = false, n: Record<string, number> = {};
  const best = () => (["\t", ";", ","] as const).reduce((x, y) => ((n[y] ?? 0) > (n[x] ?? 0) ? y : x));
  for (let i = 0; i <= t.length; i++) {
    const c = t[i];
    if (c === '"') {
      if (quoted && t[i + 1] === '"') i++;
      else quoted = !quoted;
    } else if (i === t.length || (!quoted && (c === "\n" || c === "\r"))) {
      if ((n[best()] ?? 0) >= 2 || (n[best()] && best() !== ",")) { sep = best(); break; }
      if (!sep && n[best()]) sep = best();
      n = {};
    } else if (!quoted) n[c] = (n[c] ?? 0) + 1;
  }
  sep ||= ",";
  const rows: Grid = [];
  let row: string[] = [], cell = "", q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"' && t[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"' && cell === "") q = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && t[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return trim(rows);
}

// the row of the file each row of a grid came from, for grids that had empty rows taken out
const LINES = new WeakMap<Grid, number[]>();
export const lineOf = (grid: Grid, i: number): number => LINES.get(grid)?.[i] ?? i + 1;

function trim(rows: Grid, numbers?: number[]): Grid {
  const at: number[] = [];
  const out = rows.map((r) => r.map((c) => own(c.trim()))).filter((r, i) => r.some((c) => c !== "") && at.push(numbers?.[i] ?? i + 1));
  LINES.set(out, at);
  return out;
}
/** Our own downloads put an apostrophe before a cell that a spreadsheet would run as a formula: it is not part of it. */
const own = (c: string) => (/^'[=+@-]/.test(c) ? c.slice(1) : c);

/** Neutralize spreadsheet formula injection (CSV/Excel DDE) while keeping genuine negative numbers untouched. */
export function sanitizeCsvCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  const s = String(v);
  if (!s) return "";
  const first = s[0];
  if (first === "=" || first === "+" || first === "@" || first === "\t" || first === "\r") {
    return `'${s}`;
  }
  // Allow numeric negative values like "-12.5" or "-100", prefix non-numeric formula attempts like "-1+1" or "-cmd|..."
  if (first === "-" && !/^-\d+(\.\d+)?$/.test(s.trim())) {
    return `'${s}`;
  }
  return s;
}

export function toCsv(rows: (string | number | null | undefined)[][]): string {
  const esc = (v: string | number | null | undefined) => {
    const s = sanitizeCsvCell(v);
    return /[",;\t\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(esc).join(",")).join("\r\n") + "\r\n";
}

/** Prepend UTF-8 BOM only for CSV so Excel detects UTF-8 without breaking JSON or XML parsers. */
export function formatDownloadText(text: string, type = "text/csv"): string {
  return type === "text/csv" ? "\uFEFF" + text : text;
}

/** Save text as a file (the browser's download). */
export function download(name: string, text: string, type = "text/csv") {
  const url = URL.createObjectURL(new Blob([formatDownloadText(text, type)], { type: `${type};charset=utf-8` }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// ---- xlsx --------------------------------------------------------------------------------------------------------------
export const MAX_ZIP_ENTRIES = 10_000;
export const MAX_ENTRY_COMPRESSED_BYTES = 20 * 1024 * 1024;
export const MAX_ENTRY_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
export const MAX_WORKBOOK_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
export const MAX_XLSX_COL_INDEX = 16_383; // Excel XFD (0-indexed)

interface ZipEntry { name: string; method: number; size: number; uncompSize: number; offset: number }

function zipEntries(buf: ArrayBuffer, maxEntryUncompressed = MAX_ENTRY_UNCOMPRESSED_BYTES): ZipEntry[] {
  const v = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0 || eocd + 22 > buf.byteLength) throw new Error("This is not an Excel (.xlsx) file.");
  const count = v.getUint16(eocd + 10, true);
  if (count > MAX_ZIP_ENTRIES) throw new Error("This .xlsx file contains too many zip entries.");
  let p = v.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const out: ZipEntry[] = [];
  for (let n = 0; n < count; n++) {
    if (p < 0 || p + 46 > buf.byteLength) throw new Error("Corrupted .xlsx zip directory.");
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true);
    const size = v.getUint32(p + 20, true);
    const uncompSize = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true), extra = v.getUint16(p + 30, true), comment = v.getUint16(p + 32, true);
    const offset = v.getUint32(p + 42, true);
    if (method !== 0 && method !== 8) throw new Error(`Unsupported .xlsx zip compression method (${method}).`);
    if (size > MAX_ENTRY_COMPRESSED_BYTES) throw new Error("An .xlsx entry exceeds the maximum compressed size.");
    if (uncompSize > maxEntryUncompressed) throw new Error("An .xlsx entry exceeds the maximum uncompressed size.");
    if (p + 46 + nameLen + extra + comment > buf.byteLength) throw new Error("Corrupted .xlsx zip entry header.");
    out.push({ name: dec.decode(new Uint8Array(buf, p + 46, nameLen)), method, size, uncompSize, offset });
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

async function zipRead(buf: ArrayBuffer, e: ZipEntry, maxBytes = MAX_ENTRY_UNCOMPRESSED_BYTES): Promise<{ text: string; bytes: number }> {
  const v = new DataView(buf);
  if (e.offset < 0 || e.offset + 30 > buf.byteLength || v.getUint32(e.offset, true) !== 0x04034b50) {
    throw new Error("Corrupted .xlsx local file header.");
  }
  const nameLen = v.getUint16(e.offset + 26, true), extra = v.getUint16(e.offset + 28, true);
  const start = e.offset + 30 + nameLen + extra;
  if (start < 0 || e.size < 0 || start + e.size > buf.byteLength) {
    throw new Error("Corrupted .xlsx zip entry bounds.");
  }
  const data = new Uint8Array(buf, start, e.size);
  if (e.method === 0) {
    if (data.byteLength > maxBytes) throw new Error("This .xlsx entry expands past the maximum safe size.");
    return { text: new TextDecoder().decode(data), bytes: data.byteLength };
  }
  if (e.method !== 8) throw new Error(`Unsupported .xlsx zip compression method (${e.method}).`);
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("This .xlsx entry expands past the maximum safe size.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const ch of chunks) {
    out.set(ch, pos);
    pos += ch.byteLength;
  }
  return { text: new TextDecoder().decode(out), bytes: total };
}

/** Convert an OOXML cell reference (e.g. "AB12") to a 0-based column index. Rejects invalid, lowercase, or oversized refs (>16383). */
export function colIndex(ref: string): number {
  const m = /^([A-Z]+)(?:[1-9]\d*)?$/.exec(ref.trim());
  if (!m) throw new Error(`Invalid spreadsheet cell reference "${ref}".`);
  let n = 0;
  for (const ch of m[1]) {
    n = n * 26 + (ch.charCodeAt(0) - 64);
    if (n - 1 > MAX_XLSX_COL_INDEX) throw new Error(`Spreadsheet cell reference "${ref}" exceeds maximum column limit.`);
  }
  return n - 1;
}

export interface WorkbookSheet {
  name: string;
  grid: Grid;
}

/** Read ALL worksheets of an .xlsx workbook (for Universal Multi-Sheet ERP Onboarding). */
export async function readXlsxWorkbook(
  buf: ArrayBuffer,
  limits?: { maxEntryBytes?: number; maxTotalBytes?: number },
): Promise<WorkbookSheet[]> {
  const maxEntryBytes = limits?.maxEntryBytes ?? MAX_ENTRY_UNCOMPRESSED_BYTES;
  const maxTotalBytes = limits?.maxTotalBytes ?? MAX_WORKBOOK_UNCOMPRESSED_BYTES;
  let totalInflated = 0;
  const entries = zipEntries(buf, maxEntryBytes);
  const get = (name: string) => entries.find((e) => e.name === name);
  const readEntry = async (e: ZipEntry) => {
    const remaining = maxTotalBytes - totalInflated;
    if (remaining <= 0) throw new Error("This .xlsx workbook expands past the maximum safe size.");
    const res = await zipRead(buf, e, Math.min(maxEntryBytes, remaining));
    totalInflated += res.bytes;
    return res.text;
  };
  const parse = (s: string) => new DOMParser().parseFromString(s, "application/xml");
  const shared: string[] = [];
  const ss = get("xl/sharedStrings.xml");
  if (ss) for (const si of Array.from(parse(await readEntry(ss)).getElementsByTagName("si")))
    shared.push(Array.from(si.getElementsByTagName("t")).map((t) => t.textContent ?? "").join(""));

  const dateStyles = new Set<number>(), percentStyles = new Set<number>();
  const st = get("xl/styles.xml");
  if (st) {
    const doc = parse(await readEntry(st));
    const custom = new Map<number, string>();
    for (const f of Array.from(doc.getElementsByTagName("numFmt"))) custom.set(Number(f.getAttribute("numFmtId")), f.getAttribute("formatCode") ?? "");
    const xfs = doc.getElementsByTagName("cellXfs")[0];
    Array.from(xfs?.getElementsByTagName("xf") ?? []).forEach((xf, i) => {
      const id = Number(xf.getAttribute("numFmtId"));
      const code = custom.get(id) ?? "";
      if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47) || /[dy]/i.test(code.replace(/\[[^\]]*\]|"[^"]*"/g, ""))) dateStyles.add(i);
      else if (id === 9 || id === 10 || /%/.test(code)) percentStyles.add(i);
    });
  }

  let date1904 = false;
  const targets: { name: string; path: string }[] = [];
  const wb = get("xl/workbook.xml"), rels = get("xl/_rels/workbook.xml.rels");
  if (wb && rels) {
    const book = parse(await readEntry(wb));
    date1904 = ["1", "true"].includes(book.getElementsByTagName("workbookPr")[0]?.getAttribute("date1904") ?? "");
    const relList = Array.from(parse(await readEntry(rels)).getElementsByTagName("Relationship"));
    for (const sh of Array.from(book.getElementsByTagName("sheet"))) {
      const name = sh.getAttribute("name") ?? `Sheet ${targets.length + 1}`;
      const rid = sh.getAttribute("r:id") ?? sh.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id");
      const rel = relList.find((r) => r.getAttribute("Id") === rid);
      const target = rel?.getAttribute("Target");
      if (target) {
        const rawPath = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
        const parts: string[] = [];
        for (const part of rawPath.split("/")) {
          if (part === "..") parts.pop();
          else if (part && part !== ".") parts.push(part);
        }
        targets.push({ name, path: parts.join("/") });
      }
    }
  }
  if (!targets.length) targets.push({ name: "Sheet1", path: "xl/worksheets/sheet1.xml" });

  const outSheets: WorkbookSheet[] = [];
  for (const t of targets) {
    const sheet = get(t.path);
    if (!sheet) continue;
    const doc = parse(await readEntry(sheet));
    const rows: Grid = [], numbers: number[] = [];
    for (const r of Array.from(doc.getElementsByTagName("row"))) {
      numbers.push(Number(r.getAttribute("r")) || (numbers.at(-1) ?? 0) + 1);
      const out: string[] = [];
      for (const c of Array.from(r.getElementsByTagName("c"))) {
        const ref = c.getAttribute("r") ?? "";
        const i = ref ? colIndex(ref) : out.length;
        if (i < 0 || i > MAX_XLSX_COL_INDEX) throw new Error(`Spreadsheet column index out of bounds (${i}).`);
        const type = c.getAttribute("t"), s = Number(c.getAttribute("s") ?? -1);
        const raw = c.getElementsByTagName("v")[0]?.textContent ?? "";
        let val = raw;
        if (type === "s") val = shared[Number(raw)] ?? "";
        else if (type === "inlineStr") val = Array.from(c.getElementsByTagName("t")).map((x) => x.textContent ?? "").join("");
        else if (type === "b") val = raw === "1" ? "TRUE" : "FALSE";
        else if (raw !== "" && dateStyles.has(s)) val = excelDate(Number(raw), date1904);
        else if (raw !== "" && percentStyles.has(s) && !type) val = `${+(Number(raw) * 100).toFixed(8)}%`;   // shown as 4 %, stored as 0.04
        while (out.length < i) out.push("");
        out[i] = val;
      }
      rows.push(out);
    }
    const grid = trim(rows, numbers);
    if (grid.length > 0) outSheets.push({ name: t.name, grid });
  }
  if (!outSheets.length) throw new Error("The workbook has no worksheet.");
  return outSheets;
}

/** The first worksheet of an .xlsx file as text cells. Dates come out as YYYY-MM-DD when the cell is formatted as a date. */
export async function readXlsx(buf: ArrayBuffer): Promise<Grid> {
  const sheets = await readXlsxWorkbook(buf);
  return sheets[0].grid;
}

/** Excel's serial day number (1900 system) → YYYY-MM-DD. */
export function excelDate(serial: number, date1904 = false): string {
  const ms = Math.round((serial + (date1904 ? 1462 : serial < 60 ? 1 : 0) - 25569) * 86400 * 1000);
  return new Date(ms).toISOString().slice(0, 10);
}

/** Read a file the user chose: .xlsx through the zip reader, anything else as delimited text. */
export async function readFile(f: File): Promise<Grid> {
  if (/\.xlsx$/i.test(f.name)) return readXlsx(await f.arrayBuffer());
  if (/\.xls$/i.test(f.name)) throw new Error("Old .xls files can't be read. In Excel, use Save As → Excel Workbook (.xlsx) or CSV.");
  return parseDelimited(await f.text());
}
