/** What the link on a Tally computer sends. The XML is written here after Tally's own examples; no Tally was asked. */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, Person, start, stop, type Json } from "./app.ts";
import { plant } from "./plant.ts";

let owner: Person;
before(async () => { await start(); owner = await Person.new("Owner"); });
after(stop);

const wrap = (inside: string) => `<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>${inside}</COLLECTION></DATA></BODY></ENVELOPE>`;
const stock = (...rows: [name: string, closing: string][]) => wrap(rows.map(([name, q]) => `<STOCKITEM NAME="${name}" RESERVEDNAME=""><BASEUNITS TYPE="String">Nos</BASEUNITS><CLOSINGBALANCE TYPE="Quantity"> ${q}</CLOSINGBALANCE></STOCKITEM>`).join(""));
const sale = (date: string, customer: string, lines: [item: string, qty: string][], more = "", type = "Sales") => `<VOUCHER VCHTYPE="${type}"><DATE TYPE="Date">${date}</DATE><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>7</VOUCHERNUMBER>
  <PARTYLEDGERNAME TYPE="String">${customer}</PARTYLEDGERNAME>${more}${lines.map(([i, q]) => `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>${i}</STOCKITEMNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><ACTUALQTY> ${q}</ACTUALQTY><BILLEDQTY> ${q}</BILLEDQTY></ALLINVENTORYENTRIES.LIST>`).join("")}</VOUCHER>`;

/** A company with a planner's key, and a way to send as the link does. */
async function company(change: (ds: Json) => void = () => {}) {
  const ds = plant() as Json;
  change(ds);
  const id = await owner.company(ds as never), key = (await owner.do("POST", `/api/companies/${id}/keys`, { name: "Tally", role: "planner" })).body.token as string;
  const send = (b: Json, k = key) => call("POST", `/api/companies/${id}/erp/tally`, { place: "PLANT", others: "", from: "2026-01-01", to: "2026-01-05", stock: "", sales: "", ...b }, { "x-api-key": k });
  const now = async () => (await owner.do("GET", `/api/companies/${id}`)).body.dataset as Json;
  const onHand = async () => Object.fromEntries((await now()).location_products.map((x: Json) => [x.product, x.on_hand]));
  const sold = async () => ((await now()).history ?? []).map((h: Json) => [h.date, h.location, h.product, h.qty]).sort();
  return { id, send, now, onHand, sold };
}
const item = (r: { body: Json }, ref: RegExp) => r.body.message.items.find((x: Json) => ref.test(x.ref));

test("Tally's closing stock becomes the stock here, found by name, and a dry run saves nothing", async () => {
  const c = await company(), b = { stock: stock(["mixer ", "1,045 Nos"], ["Blender", "20 Pcs"], ["MOTOR", ""], ["Paint &amp; Brush", "3 Ltr"]) };
  const dry = await c.send({ ...b, dry_run: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.match(dry.body.message.summary, /nothing saved/);
  assert.deepEqual(await c.onHand(), { MIXER: 50, BLENDER: 20, MOTOR: 0 });
  const r = await c.send(b);
  assert.deepEqual([r.body.message.status, item(r, /MIXER/).message, item(r, /BLENDER/).status], ["applied", "1,045 on hand: +995 posted", "unchanged"]);
  assert.match(item(r, /other items/).message, /Paint & Brush/);
  assert.deepEqual(await c.onHand(), { MIXER: 1045, BLENDER: 20, MOTOR: 0 });
});

test("an amount that can't be right is refused and the rest is taken: below 0, another unit, two units at once", async () => {
  const c = await company(), r = await c.send({ stock: stock(["Mixer", "(-)5 Nos"], ["Blender", "2 Box"], ["Motor", "7 Nos"]) });
  assert.equal(r.body.message.status, "partly");
  assert.match(item(r, /BLENDER/).message, /counts it in Box, and here/);
  assert.equal(item(r, /MIXER/).status, "refused");
  const s = await c.send({ stock: stock(["Mixer", "-5 Nos"], ["Blender", "2 Box 5 Nos"]) });
  assert.match(item(s, /MIXER/).message, /below 0/);
  assert.match(item(s, /BLENDER/).message, /not one number/);
  assert.match(item(s, /not in Tally/).message, /Motor/, "a product Tally doesn't have is said, and is not read as 0");
  assert.deepEqual(await c.onHand(), { MIXER: 50, BLENDER: 20, MOTOR: 7 });
});

test("sales are added up by day, customer and product, and sending them again changes nothing", async () => {
  const c = await company(), sales = wrap(
    sale("20260102", "Shop", [["Mixer", "3 Nos"], ["Blender", "1 Nos"]]) + sale("20260102", "SHOP", [["Mixer", "4 Nos"]]) + sale("20260103", "Walk-in", [["Mixer", "2 Nos"]])
    + sale("20260103", "Shop", [["Mixer", "9 Nos"]], "<ISCANCELLED>Yes</ISCANCELLED>") + sale("20260103", "Shop", [["Mixer", "9 Nos"]], "<ISOPTIONAL>Yes</ISOPTIONAL>")
    + sale("20260103", "Shop", [["Mixer", "9 Nos"]], "", "Sales Order") + sale("20251231", "Shop", [["Mixer", "9 Nos"]]));
  const first = await c.send({ sales });
  assert.match(item(first, /Customers not here/).message, /Walk-in/);
  // 3 + 4 mixers to the shop on the 2nd; the cancelled sale leaves 0 on the 3rd; the optional one, the order and last year's are no sales of these days
  const shop = [["2026-01-02", "SHOP", "BLENDER", 1], ["2026-01-02", "SHOP", "MIXER", 7], ["2026-01-03", "SHOP", "MIXER", 0]];
  assert.deepEqual(await c.sold(), shop);
  const again = await c.send({ sales, others: "OTHER" });
  assert.deepEqual([again.body.message.status, item(again, /2026-01-02: MIXER/).status], ["applied", "unchanged"]);
  assert.deepEqual(await c.sold(), [...shop.slice(0, 2), ["2026-01-03", "OTHER", "MIXER", 2], shop[2]]);
});

test("a sale deleted in Tally afterwards is 0 here", async () => {
  const c = await company(), one = sale("20260102", "Shop", [["Mixer", "3 Nos"]]), two = sale("20260103", "Shop", [["Mixer", "5 Nos"]]);
  await c.send({ sales: wrap(one + two) });
  await c.send({ sales: wrap(two) });
  assert.deepEqual(await c.sold(), [["2026-01-02", "SHOP", "MIXER", 0], ["2026-01-03", "SHOP", "MIXER", 5]]);
});

test("no sale is counted twice: not within an uploaded week, and not where the delivery is posted here", async () => {
  const c = await company((ds) => { ds.history = [["2025-12-15", 30], ["2025-12-22", 30]].map(([date, qty]) => ({ location: "SHOP", product: "MIXER", date, qty }))
    .concat({ location: "SHOP", product: "MIXER", date: "2026-01-02", qty: 6, from_journal: true } as never); });
  // the uploaded week of 22 December lasts to the 28th, so Tally's days count from the 29th
  const r = await c.send({ from: "2025-12-20", sales: wrap(sale("20251228", "Shop", [["Mixer", "4 Nos"]]) + sale("20251229", "Shop", [["Mixer", "5 Nos"]]) + sale("20260102", "Shop", [["Mixer", "6 Nos"]])) });
  assert.match(item(r, /Earlier sales/).message, /before 2025-12-29/);
  assert.equal(item(r, /posted here/).status, "unchanged");
  assert.deepEqual((await c.sold()).map((x: unknown[]) => [x[0], x[3]]), [["2025-12-15", 30], ["2025-12-22", 30], ["2025-12-29", 5], ["2026-01-02", 6]]);
});

test("an answer that is no list is refused in words, and a viewer's key sends nothing", async () => {
  const c = await company(), no = async (b: Json) => { const r = await c.send(b); assert.equal(r.status, 422, JSON.stringify(r.body)); return r.body.detail as string; };
  assert.match(await no({ stock: "<ENVELOPE><BODY><DATA><LINEERROR>Could not find Company &apos;X&apos;</LINEERROR></DATA></BODY></ENVELOPE>" }), /Could not find Company 'X'/);
  assert.match(await no({ stock: "<RESPONSE>Unknown Request, cannot be processed</RESPONSE>" }), /Unknown Request/);
  assert.match(await no({ stock: wrap("") }), /no stock items/);
  assert.match(await no({ stock: stock(["Something else", "1 Nos"]) }), /Something else/);
  assert.match(await no({ stock: stock(["Mixer", "1 Nos"]), place: "SHOP" }), /no place/);
  assert.match(await no({}), /neither stock nor sales/);
  const viewer = (await owner.do("POST", `/api/companies/${c.id}/keys`, { name: "Look", role: "viewer" })).body.token;
  assert.equal((await c.send({ stock: stock(["Mixer", "1 Nos"]) }, viewer)).status, 403);
  assert.deepEqual(await c.onHand(), { MIXER: 50, BLENDER: 20, MOTOR: 0 });
});

test("non-Tally daily history and unmatched windows are not wiped, and non-sale vouchers/ambiguity/hex entities are handled safely", async () => {
  const c = await company((ds) => {
    ds.history = [{ location: "SHOP", product: "MIXER", date: "2026-01-02", qty: 9, period_days: 1, from_journal: false }];
    ds.locations.push({ id: "CUST_A", type: "customer", name: "Same Co" }, { id: "CUST_B", type: "customer", name: "Same Co" });
  });
  // Unmatched item alone must not wipe existing rows (even Tally ones), and CSV daily row must survive full Tally sync too.
  await c.send({ sales: wrap(sale("20260103", "Shop", [["Unknown", "2 Nos"]])) });
  assert.deepEqual(await c.sold(), [["2026-01-02", "SHOP", "MIXER", 9]]);
  // Non-sale voucher types (Delivery Note, Credit Note, Stock Journal) sent directly are ignored server-side.
  const filtered = await c.send({
    others: "OTHER",
    sales: wrap(
      sale("20260103", "Shop", [["Mixer", "2 Nos"]], "", "Delivery Note")
      + sale("20260103", "Shop", [["Mixer", "3 Nos"]], "", "Credit Note")
      + sale("20260103", "Shop", [["Mixer", "4 Nos"]], "", "Stock Journal")
      + sale("20260103", "Same Co", [["Mixer", "5 Nos"]], "", "Sales")
      + sale("20260104", "Shop", [["Blender", "1 Nos"]], "", "Sales"),
    ),
  });
  assert.match(item(filtered, /Ambiguous customers/).message, /Same Co/, "ambiguous customer must not fall back to others");
  assert.deepEqual(await c.sold(), [["2026-01-02", "SHOP", "MIXER", 9], ["2026-01-04", "SHOP", "BLENDER", 1]]);
  // Even a clean complete Tally window leaves non-Tally daily rows untouched.
  await c.send({ sales: wrap(sale("20260104", "Shop", [["Blender", "1 Nos"]], "", "Sales")) });
  assert.deepEqual(await c.sold(), [["2026-01-02", "SHOP", "MIXER", 9], ["2026-01-04", "SHOP", "BLENDER", 1]]);
  // Hex entities, whitespace entity spacing, and duplicate stock item alias collision.
  const hex = await c.send({
    stock: wrap('<STOCKITEM NAME="Mixer"><CLOSINGBALANCE> 52 Nos</CLOSINGBALANCE></STOCKITEM><STOCKITEM NAME="MIXER"><CLOSINGBALANCE> 55 Nos</CLOSINGBALANCE></STOCKITEM><STOCKITEM NAME="Tea&#10;Cup &#x20B9;"><CLOSINGBALANCE> 1 Nos</CLOSINGBALANCE></STOCKITEM>'),
  });
  assert.match(item(hex, /Stock of MIXER/).message, /both match MIXER/);
  assert.match(item(hex, /other items/).message, /Tea Cup ₹/);
});
