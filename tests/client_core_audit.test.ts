import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import {
  colIndex,
  formatDownloadText,
  readXlsxWorkbook,
} from "../scp/web/src/lib/tabular.ts";
import { parseHash, safeDecode } from "../scp/web/src/lib/router.ts";
import {
  exactMoney,
  exactPrice,
  hasMoney,
  money,
  moneyDigits,
  qty,
  unitMoney,
  wholeParts,
} from "../scp/web/src/lib/format.ts";
import { buildExecutiveDigest } from "../scp/web/src/lib/workspaceMode.ts";
import { collabUrl } from "../scp/web/src/lib/realtime.ts";
import { auditHistoryQuality } from "../scp/web/src/lib/dataClean.ts";
import {
  clearBankDetails,
  loadBankDetails,
  saveBankDetails,
} from "../scp/web/src/lib/msmeModel.ts";
import { icInvoiceDocument } from "../scp/web/src/lib/icinvoicedoc.ts";
import type { Dataset, FinanceResult, IcInvoiceRow, PlanResult } from "../scp/web/src/api/types.ts";

/** Build a minimal valid single-entry ZIP buffer for testing zip reader hardening. */
function makeZip(opts: {
  name: string;
  data: Buffer;
  method?: number;
  uncompSize?: number;
  compSizeOverride?: number;
  offsetOverride?: number;
}): ArrayBuffer {
  const nameBuf = Buffer.from(opts.name, "utf8");
  const method = opts.method ?? 8;
  const compressed = method === 8 ? zlib.deflateRawSync(opts.data) : opts.data;
  const compSize = opts.compSizeOverride ?? compressed.length;
  const uncompSize = opts.uncompSize ?? opts.data.length;

  const lfh = Buffer.alloc(30 + nameBuf.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0, 6);
  lfh.writeUInt16LE(method, 8);
  lfh.writeUInt32LE(compSize, 18);
  lfh.writeUInt32LE(uncompSize, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  lfh.writeUInt16LE(0, 28);
  nameBuf.copy(lfh, 30);

  const cdOffset = lfh.length + compressed.length;
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0, 8);
  cd.writeUInt16LE(method, 10);
  cd.writeUInt32LE(compSize, 20);
  cd.writeUInt32LE(uncompSize, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt16LE(0, 30);
  cd.writeUInt16LE(0, 32);
  cd.writeUInt32LE(opts.offsetOverride ?? 0, 42);
  nameBuf.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  const all = Buffer.concat([lfh, compressed, cd, eocd]);
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength);
}

/** WCAG 2.1 relative luminance and contrast ratio from #RRGGBB hex tokens. */
function contrastRatio(fgHex: string, bgHex: string): number {
  const lum = (hex: string) => {
    const clean = hex.trim().replace(/^#/, "");
    const n = parseInt(clean, 16);
    const chan = (v: number) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * chan((n >> 16) & 255) + 0.7152 * chan((n >> 8) & 255) + 0.0722 * chan(n & 255);
  };
  const [l1, l2] = [lum(fgHex), lum(bgHex)].sort((a, b) => b - a);
  return (l1 + 0.05) / (l2 + 0.05);
}

function parseCssThemeTokens(css: string, selectorStart: string): Record<string, string> {
  const start = css.indexOf(selectorStart);
  assert.ok(start >= 0, `theme selector not found: ${selectorStart}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  const body = css.slice(open + 1, close);
  const tokens: Record<string, string> = {};
  for (const m of body.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})/g)) {
    tokens[m[1]] = m[2].toLowerCase();
  }
  return tokens;
}

// ---- UX-7: tabular.ts zip bomb cap, bounds, method validation, colIndex ----------------------------
test("UX-7: readXlsxWorkbook blocks zip bomb stream exceeding maxEntryBytes even with spoofed header size", async () => {
  const payload = Buffer.from("<sst>" + "A".repeat(200_000) + "</sst>", "utf8");
  // Spoof uncompressed header size as 100 bytes so only streaming byte-counting catches it.
  const zip = makeZip({ name: "xl/sharedStrings.xml", data: payload, method: 8, uncompSize: 100 });
  await assert.rejects(
    () => readXlsxWorkbook(zip, { maxEntryBytes: 16_384, maxTotalBytes: 32_768 }),
    /maximum safe size/i,
  );
});

test("UX-7: readXlsxWorkbook rejects unsupported compression methods and out-of-bounds zip offsets", async () => {
  const badMethod = makeZip({ name: "xl/sharedStrings.xml", data: Buffer.from("<sst/>"), method: 9 });
  await assert.rejects(() => readXlsxWorkbook(badMethod), /compression method/i);

  const badOffset = makeZip({
    name: "xl/sharedStrings.xml",
    data: Buffer.from("<sst/>"),
    method: 0,
    offsetOverride: 99999,
  });
  await assert.rejects(() => readXlsxWorkbook(badOffset), /local file header/i);
});

test("UX-7: colIndex parses valid OOXML refs and rejects huge, lowercase, or malformed refs", () => {
  assert.equal(colIndex("A1"), 0);
  assert.equal(colIndex("Z1"), 25);
  assert.equal(colIndex("AA10"), 26);
  assert.equal(colIndex("XFD1"), 16_383);
  assert.throws(() => colIndex("XFE1"), /maximum column/i);
  assert.throws(() => colIndex("ZZZZZ1"), /maximum column/i);
  assert.throws(() => colIndex("a1"), /Invalid/i);
  assert.throws(() => colIndex("@1"), /Invalid/i);
  assert.throws(() => colIndex("!1"), /Invalid/i);
  assert.throws(() => colIndex("A0"), /Invalid/i);
  assert.throws(() => colIndex(""), /Invalid/i);
});

// ---- UX-15: BOM only for text/csv ------------------------------------------------------------------
test("UX-15: formatDownloadText prepends UTF-8 BOM only for text/csv", () => {
  assert.equal(formatDownloadText("a,b\n1,2"), "\uFEFFa,b\n1,2");
  assert.equal(formatDownloadText("a,b\n1,2", "text/csv"), "\uFEFFa,b\n1,2");
  assert.equal(formatDownloadText('{"ok":true}', "application/json"), '{"ok":true}');
  assert.equal(formatDownloadText("<ENVELOPE/>", "application/xml"), "<ENVELOPE/>");
  assert.equal(formatDownloadText("<ENVELOPE/>", "text/xml"), "<ENVELOPE/>");
});

// ---- UX-8: router safe decode ----------------------------------------------------------------------
test("UX-8: safeDecode and parseHash survive malformed percent escapes without throwing", () => {
  assert.equal(safeDecode("100%"), "100%");
  assert.equal(safeDecode("%E0%A4%A"), "%E0%A4%A");
  assert.equal(safeDecode("SKU%201"), "SKU 1");
  assert.deepEqual(parseHash("#/data/products/100%"), ["data", "products", "100%"]);
  assert.deepEqual(parseHash("#/portal/abc%2Fdef"), ["portal", "abc/def"]);
  assert.deepEqual(parseHash(""), []);
});

// ---- UX-21: format.ts currency minor units, locale, non-finite guards, negative wholeParts ---------
test("UX-21: formatters match currency minor units & grouping and guard non-finite numbers", () => {
  assert.equal(moneyDigits("JPY"), 0);
  assert.equal(moneyDigits("KWD"), 3);
  assert.equal(moneyDigits("INR"), 2);
  assert.equal(moneyDigits("USD"), 2);

  assert.equal(exactMoney(123456.78, "INR"), "₹1,23,456.78");
  assert.equal(exactMoney(123456.78, "USD"), "$123,456.78");
  assert.equal(exactMoney(1234.6, "JPY"), "JPY 1,235");
  assert.equal(exactMoney(1.234, "KWD"), "KWD 1.234");
  assert.equal(exactMoney(-0.001, "INR"), "₹0.00");
  assert.equal(exactPrice(1.234, "KWD"), "KWD 1.234");
  assert.equal(exactMoney(Infinity, "USD"), "—");
  assert.equal(exactMoney(-Infinity, "INR"), "—");
  assert.equal(exactMoney(NaN, "EUR"), "—");
  assert.equal(money(Infinity, "USD"), "—");
  assert.equal(unitMoney(-Infinity, "USD"), "—");
  assert.equal(qty(Infinity), "—");
  assert.equal(hasMoney(0.001, "KWD"), true);
  assert.equal(hasMoney(0.001, "INR"), false);
  assert.equal(hasMoney(0.4, "JPY"), false);
  assert.equal(hasMoney(0.6, "JPY"), true);
});

test("UX-21: wholeParts handles negative numbers, negative residuals, and non-finite inputs", () => {
  const neg = wholeParts([-1.4, -1.6], -3);
  assert.deepEqual(neg, [-1, -2]);
  assert.equal(neg.reduce((a, b) => a + b, 0), -3);

  const down = wholeParts([1.2, 1.2, 1.2], 2);
  assert.equal(down.reduce((a, b) => a + b, 0), 2);

  const bigLeft = wholeParts([1.1, 1.1], 5);
  assert.equal(bigLeft.reduce((a, b) => a + b, 0), 5);

  assert.deepEqual(wholeParts([], 5), []);
  assert.deepEqual(wholeParts([NaN, Infinity, 1.5], 2), [0, 0, 2]);
});

test("UX-21: icInvoiceDocument splits CGST/SGST using currency minor units (KWD 3 decimals, JPY 0 decimals)", () => {
  const kwdInv = {
    id: "IC-1",
    kind: "invoice",
    date: "2026-01-10",
    split: "cgst_sgst",
    seller_name: "A",
    buyer_name: "B",
    ship_from_name: "P1",
    ship_to_name: "P2",
    net: 10,
    tax: 1.005,
    cgst: 0.503,
    sgst: 0.502,
    total: 11.005,
    lines: [{
      product: "P",
      product_name: "Part",
      order: "O1",
      qty: 1,
      unit: "EA",
      price: 10,
      net: 10,
      tax_rate: 0.1,
      tax: 1.005,
    }],
  } as unknown as IcInvoiceRow;
  const html = icInvoiceDocument(kwdInv, { settings: { currency: "KWD" } } as unknown as Dataset);
  assert.ok(html.includes("KWD 0.503"), "expected 3-decimal CGST KWD 0.503");
  assert.ok(html.includes("KWD 0.502"), "expected 3-decimal SGST KWD 0.502");

  const jpyInv = {
    ...kwdInv,
    net: 1000,
    tax: 101,
    cgst: 51,
    sgst: 50,
    total: 1101,
    lines: [{ ...kwdInv.lines[0], price: 1000, net: 1000, tax: 101 }],
  } as unknown as IcInvoiceRow;
  const jpyHtml = icInvoiceDocument(jpyInv, { settings: { currency: "JPY" } } as unknown as Dataset);
  assert.ok(jpyHtml.includes("JPY 51"), "expected 0-decimal CGST JPY 51");
  assert.ok(jpyHtml.includes("JPY 50"), "expected 0-decimal SGST JPY 50");
  assert.ok(!jpyHtml.includes("JPY 50.5"), "must not emit fractional yen");
});

// ---- UX-5: workspaceMode.ts missing bucket values != 0 ---------------------------------------------
test("UX-5: buildExecutiveDigest does not coerce missing inventory bucket values to 0", () => {
  const ds = { locations: [], products: [], demand: [] } as unknown as Dataset;
  const plan = { ok: true, kpis: { independent_demand: 10, inventory_value_avg: 777 }, resources: [], exceptions: [] } as unknown as PlanResult;
  const allMissingFin = {
    ok: true,
    inventory: { buckets: [{ value: null }, { value: undefined }] },
    serve: [],
  } as unknown as FinanceResult;
  assert.equal(buildExecutiveDigest(ds, plan, allMissingFin, null).inventoryValue, 777);
  assert.equal(buildExecutiveDigest(ds, null, allMissingFin, null).inventoryValue, null);

  const partialFin = {
    ok: true,
    inventory: { buckets: [{ value: 100 }, { value: null }, { value: 200 }] },
    serve: [],
  } as unknown as FinanceResult;
  // Average of valid values [100, 200] is 150, not 300/3 = 100.
  assert.equal(buildExecutiveDigest(ds, plan, partialFin, null).inventoryValue, 150);
});

// ---- UX-6: realtime WS origin derivation -----------------------------------------------------------
test("UX-6: collabUrl derives ws/wss URL from VITE_API_ORIGIN when set", () => {
  assert.equal(collabUrl("https://api.example.com", "https://app.example.com/#/home"), "wss://api.example.com/ws/collab");
  assert.equal(collabUrl("http://localhost:3000", "http://localhost:5173/"), "ws://localhost:3000/ws/collab");
  assert.equal(collabUrl("", "https://app.example.com/#/home"), "wss://app.example.com/ws/collab");
});

// ---- UX-19b: dataClean.ts transparent issue counts & formula ---------------------------------------
test("UX-19b: auditHistoryQuality exposes issueCount and transparent unweighted healthFormula", () => {
  const ds = {
    history: [
      { location: "D1", product: "P1", date: "2026-01-05", qty: 10, promo: false, stockout: false, lost_qty: 0, from_journal: false },
      { location: "D1", product: "P1", date: "2026-01-12", qty: -2, promo: false, stockout: false, lost_qty: 0, from_journal: false },
      { location: "D1", product: "P1", date: "2026-01-19", qty: 12, promo: false, stockout: false, lost_qty: 0, from_journal: false },
      { location: "D1", product: "P1", date: "2026-01-26", qty: 11, promo: false, stockout: false, lost_qty: 0, from_journal: false },
    ],
  } as unknown as Dataset;
  const report = auditHistoryQuality(ds);
  assert.equal(report.negativeCount, 1);
  assert.equal(report.issueCount, 1);
  // Unweighted: 1 issue across 4 rows => round((1 - 1/4) * 100) = 75
  assert.equal(report.healthScore, 75);
  assert.ok(report.healthFormula.includes("missing + duplicate + negative + stockout + outlier"));
});

// ---- UX-20: msmeModel bank credential isolation & sign-out clearing --------------------------------
test("UX-20: loadBankDetails refuses legacy auto-adoption and clearBankDetails wipes user + legacy keys", () => {
  const mem = new Map<string, string>();
  const orig = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return mem.size; },
      key: (i: number) => [...mem.keys()][i] ?? null,
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
      clear: () => { mem.clear(); },
    },
  });
  try {
    mem.set("scp.bank_prefs.v1:acme", JSON.stringify({ bankName: "Legacy Bank", accountNo: "999", ifsc: "LEG0001", upiId: "legacy@upi" }));
    const fromUserA = loadBankDetails("Acme", "co1:userA");
    assert.equal(fromUserA.accountNo, "", "must not auto-adopt legacy unnamespaced bank details");
    assert.ok(mem.has("scp.bank_prefs.v1:acme"), "legacy key must not be silently migrated");

    saveBankDetails("Acme", { bankName: "Bank A", accountNo: "111", ifsc: "A0001", upiId: "a@upi", footerNote: "" }, "co1:userA");
    saveBankDetails("Acme", { bankName: "Bank B", accountNo: "222", ifsc: "B0001", upiId: "b@upi", footerNote: "" }, "co1:userB");
    clearBankDetails("userA");

    assert.equal(loadBankDetails("Acme", "co1:userA").accountNo, "");
    assert.equal(mem.has("scp.bank_prefs.v1:acme"), false);
    assert.equal(loadBankDetails("Acme", "co1:userB").accountNo, "222");
  } finally {
    if (orig) Object.defineProperty(globalThis, "localStorage", orig);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

// ---- UX-22: WCAG AA >= 4.5:1 contrast computed from CSS hex tokens ---------------------------------
test("UX-22: light themes meet WCAG AA >= 4.5:1 for status text on --surface-3", () => {
  const css = fs.readFileSync(path.resolve("scp/web/src/styles/themes.css"), "utf8");
  for (const [label, sel] of [
    ["mono", ':root, :root[data-theme="mono"]'],
    ["classic", ':root[data-theme="classic"]'],
    ["sepia", ':root[data-theme="sepia"]'],
  ] as const) {
    const t = parseCssThemeTokens(css, sel);
    const bg = t["--surface-3"];
    assert.ok(bg, `${label} missing --surface-3`);
    for (const fgKey of ["--good-text", "--warning-text", "--critical-text", "--accent-text", "--text-3"] as const) {
      const fg = t[fgKey];
      assert.ok(fg, `${label} missing ${fgKey}`);
      const cr = contrastRatio(fg, bg);
      assert.ok(cr >= 4.5, `${label} ${fgKey} (${fg}) on --surface-3 (${bg}) contrast ${cr.toFixed(2)}:1 < 4.5:1`);
    }
  }
});
