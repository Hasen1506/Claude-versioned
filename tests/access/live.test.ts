/** The live channel tells a company's members, and nobody else, that their company was saved. */
import assert from "node:assert/strict";
import net from "node:net";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { call, origin, Person, start, stop, type Json } from "./app.ts";
import { plant } from "./plant.ts";

let owner: Person, planner: Person, stranger: Person, id: string;
before(async () => {
  await start();
  [owner, planner, stranger] = [await Person.new("Olga"), await Person.new("Pavel"), await Person.new("Stranger")];
  id = await owner.company(plant(), [[planner, "planner"]]);
});
after(stop);

class Line {
  heard: Json[] = []; closed = false; socket!: WebSocket;
  static async open(token = "", from = origin) {
    const l = new Line();
    l.socket = new WebSocket(`${origin.replace("http", "ws")}/ws/collab`, { origin: from, headers: token ? { authorization: `Bearer ${token}` } : {} });
    l.socket.on("message", (m) => l.heard.push(JSON.parse(String(m))));
    l.socket.on("close", () => { l.closed = true; });
    l.socket.on("error", () => { l.closed = true; });
    await new Promise((r) => { l.socket.once("open", r); l.socket.once("close", r); l.socket.once("error", r); });
    return l;
  }
  say(m: unknown) { this.socket.send(typeof m === "string" ? m : JSON.stringify(m)); }
  join(token: string, room = id, clientId = `c-${Math.random().toString(36).slice(2)}`) { this.say({ type: "join", room: room.includes(":") ? room : `co:${room}`, clientId, token, name: "Mallory", page: "home" }); }
  async wait(type: string, ms = 1500) { for (let t = 0; t < ms; t += 20) { const m = this.heard.find((x) => x.type === type); if (m) return m; await new Promise((r) => setTimeout(r, 20)); } return undefined; }
}
const quiet = () => new Promise((r) => setTimeout(r, 250));

test("members hear of a save; a stranger and a signed-out visitor hear nothing", async () => {
  const [a, b, c] = [await Line.open(planner.token), await Line.open(stranger.token), await Line.open()];
  a.join(planner.token); b.join(stranger.token); c.join("");
  await quiet();
  await owner.save(id, (ds: any) => { ds.products[0].price = 111; });
  assert.ok(await a.wait("dataset:updated"), JSON.stringify(a.heard));
  await quiet();
  for (const l of [b, c]) assert.ok(!l.heard.some((m) => m.type === "dataset:updated" || JSON.stringify(m).includes("Pavel")), JSON.stringify(l.heard));
  for (const l of [a, b, c]) l.socket.close();
});

test("names come from the accounts, and one person can't announce changes to another", async () => {
  const a = await Line.open(owner.token), b = await Line.open(planner.token);
  a.join(owner.token); b.join(planner.token);
  await quiet();
  assert.ok(!JSON.stringify(a.heard).includes("Mallory"));
  assert.ok(JSON.stringify(a.heard).includes("Pavel"));
  const had = a.heard.length;
  b.say({ type: "dataset:broadcast", room: `co:${id}`, summary: "All your orders are cancelled", rev: 99 });
  await quiet();
  assert.ok(!JSON.stringify(a.heard.slice(had)).includes("cancelled"));
  a.socket.close(); b.socket.close();
});

test("two visitors on the same example never meet", async () => {
  const a = await Line.open(), b = await Line.open();
  a.join("", "example:kitchenware_network"); b.join("", "example:kitchenware_network");
  await quiet();
  assert.ok(!JSON.stringify([a.heard, b.heard]).includes("Mallory"));
  a.socket.close(); b.socket.close();
});

test("a page of another site can't open the channel", async () => {
  const l = await Line.open(owner.token, "https://evil.example");
  if (!l.closed) { l.join(owner.token); await quiet(); }
  assert.ok(!l.heard.some((m) => JSON.stringify(m).includes("Olga")));
});

test("a broken message never takes the server down", async () => {
  const l = await Line.open(planner.token);
  for (const m of ["", "{", "null", "7", "[]", '{"type":null}', '{"type":"join"}', '{"type":"join","room":null}', '{"type":"join","room":{"a":1}}', '{"type":"cursor:page","page":[]}', '{"type":"__proto__"}', '{"type":{"toString":1}}', '{"type":"join","room":{"toString":1},"name":{"toString":1}}', "x".repeat(200_000)]) if (l.socket.readyState === 1) l.say(m);
  // a frame that isn't one: reserved bits set, no mask
  const { port } = new URL(origin);
  await new Promise<void>((done) => {
    const s = net.connect(Number(port), "127.0.0.1", () => s.write(`GET /ws/collab HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    s.once("data", () => s.write(Buffer.from([0xff, 0x7f, 1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9])));
    s.once("close", () => done()); s.on("error", () => done()); setTimeout(() => { s.destroy(); done(); }, 800);
  });
  await quiet();
  assert.equal((await call("GET", "/api/health")).status, 200);
  l.socket.close();
});

test("someone removed from the company stops hearing about it", async () => {
  const gone = await Person.new("Gone");
  await owner.invite(id, gone, "planner");
  const l = await Line.open(gone.token);
  l.join(gone.token);
  await quiet();
  await owner.do("DELETE", `/api/companies/${id}/members/${gone.email}`);
  const had = l.heard.length;
  await owner.save(id, (ds: any) => { ds.products[0].price = 222; });
  await quiet();
  assert.ok(!l.heard.slice(had).some((m) => m.type === "dataset:updated"), JSON.stringify(l.heard.slice(had)));
  l.socket.close();
});
