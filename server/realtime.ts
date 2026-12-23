/**
 * The live channel (`/ws/collab`): who else has this company open, on which page, and that somebody saved a change.
 * Only a company's members are let into its room, under the name of their account; what is told about a change comes from
 * the server's own save, never from another browser.
 */
import type http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { sessionOf } from "./accounts.ts";
import { companyFor, getCompany, onCommit, type Actor, type Company } from "./company/records.ts";
import { cookie, sameSite } from "./api/request.ts";
import { saved } from "./files.ts";

export interface PresencePeer { clientId: string; name: string; color: string; page: string; room: string; joinedAt: string; lastSeen: number }
interface Client { ws: WebSocket; token: string | null; alive: boolean; company: string | null; peer: PresencePeer | null }

const PALETTE = ["#1D4ED8", "#047857", "#B45309", "#7C3AED", "#BE123C", "#0F766E"];
const PER_ADDRESS = 60;
const clients = new Set<Client>();
let told = 0;

const colorOf = (id: string) => PALETTE[[...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % PALETTE.length];
const send = (c: Client, payload: unknown) => { if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(payload)); };
const inCompany = (id: string) => [...clients].filter((c) => c.company === id && c.peer);
const word = (x: unknown, max: number, otherwise: string) => (typeof x === "string" ? x.trim().slice(0, max) : "") || otherwise;

/** A room is a company: `co:<id>`, `company:<id>` or the id alone. */
export function companyIdFromRoom(room: string): string | null {
  const id = room.replace(/^(co|company):/, "");
  return getCompany(id) ? id : null;
}

function presence(id: string) {
  const there = inCompany(id);
  for (const c of there) send(c, { type: "presence:state", room: c.peer!.room, peers: there.map((x) => x.peer) });
}
function leave(c: Client) {
  const id = c.company;
  Object.assign(c, { company: null, peer: null });
  if (id) presence(id);
}
/** The member's name while they are signed in and still belong to the company. */
function nameIn(c: Client, id: string): string | null {
  const user = sessionOf(c.token)?.user;
  try { return user ? companyFor(id, user).actor.name : null; } catch { return null; }
}

function heard(c: Client, msg: Record<string, unknown>) {
  if (msg.type === "join") {
    const room = word(msg.room, 100, ""), id = companyIdFromRoom(room), name = id && nameIn(c, id);
    if (c.company && c.company !== id) leave(c);
    if (!id || !name) return send(c, { type: "error", detail: "Only a company's members can join its live channel." });
    const clientId = word(msg.clientId, 64, "window"), now = Date.now();
    c.company = id;
    c.peer = { clientId, name, color: colorOf(clientId), page: word(msg.page, 64, "home"), room, joinedAt: new Date(now).toISOString(), lastSeen: now };
    return presence(id);
  }
  if (msg.type === "cursor:page" && c.company && c.peer) {
    Object.assign(c.peer, { page: word(msg.page, 64, "home"), lastSeen: Date.now() });
    presence(c.company);
  }
}

/** The others hear of a change once it is kept for good. */
onCommit((company, actor, summary) => { void saved().then(() => tell(company, actor, summary), () => {}); });
function tell(company: Company, actor: Actor, summary: string) {
  const others = inCompany(company.id).filter((c) => c.peer!.clientId !== actor.client && nameIn(c, company.id));
  if (others.length) told++;
  for (const c of others) send(c, { type: "dataset:updated", eventId: `${company.id}:${company.revision}`, room: c.peer!.room, by: actor.client, byName: actor.name, summary, rev: company.revision, at: company.updated_at });
}

export function attachRealtimeServer(httpServer: http.Server): WebSocketServer {
  const from = new Map<string, number>();
  const ipOf = (req: http.IncomingMessage) => String(req.headers["x-forwarded-for"] ?? "").split(",").pop()!.trim() || req.socket.remoteAddress || "";
  const wss = new WebSocketServer({ server: httpServer, path: "/ws/collab", maxPayload: 64 * 1024,
    // another site's page would arrive with this browser's sign-in
    verifyClient: ({ req }: { req: http.IncomingMessage }) => sameSite(req.headers) && (from.get(ipOf(req)) ?? 0) < PER_ADDRESS });

  const beat = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      c.ws.ping();
      if (c.company && !nameIn(c, c.company)) leave(c);   // signed out, or no longer a member
    }
  }, 30_000);
  beat.unref();
  wss.on("close", () => clearInterval(beat));

  wss.on("connection", (ws, req) => {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? cookie(req.headers.cookie, "scp_session"), ip = ipOf(req);
    const c: Client = { ws, token, alive: true, company: null, peer: null };
    clients.add(c);
    from.set(ip, (from.get(ip) ?? 0) + 1);
    ws.on("pong", () => { c.alive = true; });
    ws.on("message", (raw) => {
      let msg: unknown;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg !== null && typeof msg === "object" && !Array.isArray(msg)) heard(c, msg as Record<string, unknown>);
    });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      clients.delete(c);
      const left = (from.get(ip) ?? 1) - 1;
      if (left > 0) from.set(ip, left); else from.delete(ip);
      leave(c);
    });
  });
  return wss;
}

export const getRealtimeStats = () => ({ rooms: new Set([...clients].map((c) => c.company).filter(Boolean)).size, active_clients: clients.size, broadcasts: told });

/** The server is stopping: "come back later", which every browser does by itself. */
export function closeRealtime(): void { for (const c of clients) c.ws.close(1012, "The server is restarting"); }
