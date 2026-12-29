/**
 * The live channel (`/ws/collab`): who else has this company open, on which page, and that somebody saved a change.
 * Only a company's members are let into its room, under the name of their account; what is told about a change comes from
 * the server's own save, never from another browser.
 */
import type http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { requireSignIn, sessionOf } from "./accounts.ts";
import { companyFor, getCompany, onCommit, type Actor, type Company } from "./company/records.ts";
import { clientIp, cookie, sameSite, trustsProxyHost, type TrustFn } from "./api/request.ts";
import { saved } from "./files.ts";

export interface PresencePeer { clientId: string; name: string; color: string; page: string; room: string; joinedAt: string; lastSeen: number }
interface Client { ws: WebSocket; token: string | null; alive: boolean; company: string | null; peer: PresencePeer | null; msgWindow: number; msgCount: number }

const PALETTE = ["#1D4ED8", "#047857", "#B45309", "#7C3AED", "#BE123C", "#0F766E"];
const PER_ADDRESS = 60;
const MSG_WINDOW_MS = 10_000;
const MSG_MAX_PER_WINDOW = 30;
const MSG_CLOSE_PER_WINDOW = 120;
const PRESENCE_COALESCE_MS = 50;
const clients = new Set<Client>();
const pendingPresence = new Map<string, NodeJS.Timeout>();
let told = 0;

const colorOf = (id: string) => PALETTE[[...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % PALETTE.length];
const send = (c: Client, payload: unknown) => { if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(payload)); };
const inCompany = (id: string) => [...clients].filter((c) => c.company === id && c.peer);
const word = (x: unknown, max: number, otherwise: string) => (typeof x === "string" ? x.trim().slice(0, max) : "") || otherwise;
const tokenOf = (req: http.IncomingMessage) => /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? cookie(req.headers.cookie, "scp_session");

/** A room is a company: `co:<id>`, `company:<id>` or the id alone. */
export function companyIdFromRoom(room: string): string | null {
  const id = room.replace(/^(co|company):/, "");
  return getCompany(id) ? id : null;
}

function flushPresence(id: string) {
  pendingPresence.delete(id);
  const there = inCompany(id);
  if (!there.length) return;
  const peers = there.map((x) => x.peer);
  for (const c of there) send(c, { type: "presence:state", room: c.peer!.room, peers });
}
function presence(id: string) {
  if (pendingPresence.has(id)) return;
  const timer = setTimeout(() => flushPresence(id), PRESENCE_COALESCE_MS);
  timer.unref();
  pendingPresence.set(id, timer);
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
    if (!nameIn(c, c.company)) {
      leave(c);
      send(c, { type: "error", detail: "Sign in again to stay on this company's live channel." });
      c.ws.close(4401, "Unauthorized");
      return;
    }
    const nextPage = word(msg.page, 64, "home");
    const changed = c.peer.page !== nextPage;
    Object.assign(c.peer, { page: nextPage, lastSeen: Date.now() });
    if (changed) presence(c.company);
  }
}

/** The others hear of a change once it is kept for good. */
onCommit((company, actor, summary) => { void saved().then(() => tell(company, actor, summary), () => {}); });
function tell(company: Company, actor: Actor, summary: string) {
  const others = inCompany(company.id).filter((c) => c.peer!.clientId !== actor.client && nameIn(c, company.id));
  if (others.length) told++;
  for (const c of others) send(c, { type: "dataset:updated", eventId: `${company.id}:${company.revision}`, room: c.peer!.room, by: actor.client, byName: actor.name, summary, rev: company.revision, at: company.updated_at });
}

export function attachRealtimeServer(httpServer: http.Server, trustFn?: TrustFn): WebSocketServer {
  const from = new Map<string, number>();
  const ipOf = (req: http.IncomingMessage) => clientIp(req, trustFn);
  const wss = new WebSocketServer({
    server: httpServer,
    path: "/ws/collab",
    maxPayload: 64 * 1024,
    // another site's page would arrive with this browser's sign-in; reject unauthenticated upgrades when sign-in is required
    verifyClient: ({ req }: { req: http.IncomingMessage }, cb: (result: boolean, code?: number, name?: string) => void) => {
      if (!sameSite(req.headers, trustsProxyHost(req, trustFn))) return cb(false, 403, "Forbidden");
      if (requireSignIn() && !sessionOf(tokenOf(req))?.user) return cb(false, 401, "Unauthorized");
      if ((from.get(ipOf(req)) ?? 0) >= PER_ADDRESS) return cb(false, 429, "Too Many Requests");
      return cb(true);
    },
  });

  const beat = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      c.ws.ping();
      if (c.company && !nameIn(c, c.company)) { leave(c); c.ws.close(4401, "Unauthorized"); }   // signed out, or no longer a member
    }
  }, 30_000);
  beat.unref();
  wss.on("close", () => {
    clearInterval(beat);
    for (const timer of pendingPresence.values()) clearTimeout(timer);
    pendingPresence.clear();
  });

  wss.on("connection", (ws, req) => {
    const token = tokenOf(req), ip = ipOf(req);
    const c: Client = { ws, token, alive: true, company: null, peer: null, msgWindow: Date.now(), msgCount: 0 };
    clients.add(c);
    from.set(ip, (from.get(ip) ?? 0) + 1);
    ws.on("pong", () => { c.alive = true; });
    ws.on("message", (raw) => {
      const now = Date.now();
      if (now - c.msgWindow >= MSG_WINDOW_MS) { c.msgWindow = now; c.msgCount = 0; }
      if (++c.msgCount > MSG_CLOSE_PER_WINDOW) { ws.close(1008, "Rate limit exceeded"); return; }
      if (c.msgCount > MSG_MAX_PER_WINDOW) return;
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
export function closeRealtime(): void {
  for (const timer of pendingPresence.values()) clearTimeout(timer);
  pendingPresence.clear();
  for (const c of clients) c.ws.close(1012, "The server is restarting");
}
