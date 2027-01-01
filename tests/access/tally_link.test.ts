/** The program on the Tally computer, run as it is, between a stand-in for Tally and the real app. Needs PowerShell (`pwsh`, or PWSH=…). */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { Person, origin, start, stop, type Json } from "./app.ts";
import { plant } from "./plant.ts";

const PWSH = process.env.PWSH || "pwsh", env = { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: "1", POWERSHELL_TELEMETRY_OPTOUT: "1" };
const skip = spawnSync(PWSH, ["-NoProfile", "-Command", "exit 0"], { env }).status === 0 ? false : "PowerShell is not on this computer";
const SCRIPT = path.resolve(import.meta.dirname, "../../scp/web/public/tally-link.ps1");

const asked: string[] = [];
const today = () => { const d = new Date(); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`; };
const wrap = (inside: string) => `<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>1</STATUS></HEADER><BODY><DATA><COLLECTION>${inside}</COLLECTION></DATA></BODY></ENVELOPE>`;
/** Answers as Tally does, by what is asked: in UTF-8 with a control sign and one letter of an older alphabet in it. */
const tally = http.createServer((req, res) => {
  const parts: Buffer[] = [];
  req.on("data", (p) => parts.push(p)).on("end", () => {
    const q = Buffer.concat(parts).toString("utf8");
    asked.push(q);
    const type = /<COLLECTION [^>]*><TYPE>(\w+)</.exec(q)?.[1];
    const text = type === "Company" ? wrap('<COMPANY NAME="Kumar &amp; Sons" RESERVEDNAME=""><NAME>Kumar &amp; Sons</NAME></COMPANY>')
      : type === "StockItem" ? wrap('<STOCKITEM NAME="Mixer"><CLOSINGBALANCE> 61 Nos</CLOSINGBALANCE></STOCKITEM><STOCKITEM NAME="Caf\xe9 cup&#4;"><CLOSINGBALANCE> 2 Nos</CLOSINGBALANCE></STOCKITEM>')
      : wrap(`<VOUCHER><DATE>${today()}</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><PARTYLEDGERNAME>Shop</PARTYLEDGERNAME><ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Mixer</STOCKITEMNAME><ACTUALQTY> 4 Nos</ACTUALQTY></ALLINVENTORYENTRIES.LIST></VOUCHER>`);
    res.setHeader("content-type", "text/xml");
    res.end(Buffer.from(text, "latin1"));
  });
});

let owner: Person, id: string, key: string, home: string, port: number;
before(async () => {
  await start();
  owner = await Person.new("Owner");
  id = await owner.company(plant());
  key = (await owner.do("POST", `/api/companies/${id}/keys`, { name: "Tally", role: "planner" })).body.token;
  await new Promise<void>((done) => tally.listen(0, "127.0.0.1", done));
  port = (tally.address() as AddressInfo).port;
  home = mkdtempSync(path.join(os.tmpdir(), "tally-link-"));
});
after(async () => { tally.close(); rmSync(home, { recursive: true, force: true }); await stop(); });

const run = (args: string[], file = SCRIPT, input = "") => new Promise<{ code: number | null; out: string }>((done) => {
  const p = spawn(PWSH, ["-NoProfile", "-File", file, ...args], { env: { ...env, LOCALAPPDATA: home } });
  let out = "";
  p.stdout.on("data", (x) => (out += x)); p.stderr.on("data", (x) => (out += x));
  p.stdin.end(input);
  p.on("close", (code) => done({ code, out }));
});
const log = () => readFileSync(path.join(home, "TallyLink", "log.txt"), "utf8");
const settings = (o: Json = {}) => {
  const secret = spawnSync(PWSH, ["-NoProfile", "-Command", "ConvertFrom-SecureString (ConvertTo-SecureString $env:K -AsPlainText -Force)"], { env: { ...env, K: o.key ?? key } }).stdout.toString().trim();
  mkdirSync(path.join(home, "TallyLink"), { recursive: true });
  writeFileSync(path.join(home, "TallyLink", "settings.json"), JSON.stringify({ address: `${origin}/api/companies/${id}/erp/tally`, place: "PLANT", others: "", tally: `http://127.0.0.1:${port}`, tally_company: "Kumar & Sons", sales_days: 35, ...o, key: secret }));
};
const here = async () => { const ds = (await owner.do("GET", `/api/companies/${id}`)).body.dataset; return [ds.location_products[0].on_hand, (ds.history ?? []).map((h: Json) => [h.location, h.product, h.qty])]; };

test("every hour it reads the named company's stock and sales, only ever asks, and the app has them", { skip }, async () => {
  settings();
  const r = await run(["-Run"]);
  assert.equal(r.code, 0, `${r.out}\n${existsSync(path.join(home, "TallyLink", "log.txt")) ? log() : ""}`);
  assert.deepEqual(await here(), [61, [["SHOP", "MIXER", 4]]]);
  assert.match(log(), /taken/);
  assert.equal(asked.length, 2);
  for (const q of asked) {
    assert.match(q, /<TALLYREQUEST>Export<\/TALLYREQUEST>/);
    assert.match(q, /<SVCURRENTCOMPANY>Kumar &amp; Sons<\/SVCURRENTCOMPANY>/);
    assert.equal((q.match(/<(\w+)/g) ?? []).length, (q.match(/<\/\w+/g) ?? []).length, "every tag is closed");
  }
  const said = (await owner.do("GET", `/api/companies/${id}/messages`)).body;
  assert.ok(JSON.stringify(said).includes("Café cup"), "an older letter arrives as it was written");
});

test("when Tally is shut, or the key was withdrawn, it says so in its log and changes nothing", { skip }, async () => {
  const was = await here();
  settings({ tally: "http://127.0.0.1:9" });
  assert.equal((await run(["-Run"])).code, 1);
  assert.match(log(), /Tally does not answer/);
  settings({ key: "scp_ak_gone" });
  assert.equal((await run(["-Run"])).code, 1);
  assert.match(log(), /The app did not take it/);
  assert.deepEqual(await here(), was);
  assert.ok(!log().includes(key), "the key is never written down");
});
