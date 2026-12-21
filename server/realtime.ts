/**
 * Phase 8.2: Real-Time WebSocket Multiplayer & Live Planner Presence Server.
 *
 * Attaches to the Express HTTP server on port 3000 at `/ws/collab`.
 * - Server-authoritative room registry (isolated by company/dataset room ID)
 * - Presence awareness (`presence:state`, `user:joined`, `user:left`, `cursor:page`)
 * - Idempotent collaborative dataset & plan-ripple broadcasts (`dataset:updated`, `plan:rippled`)
 */
import type http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { getCompanyRecord, getUserFromToken } from "./state.ts";

export interface PresencePeer {
  clientId: string;
  name: string;
  color: string;
  page: string;
  room: string;
  joinedAt: string;
  lastSeen: number;
}

interface ClientSocket extends WebSocket {
  clientId?: string;
  room?: string;
  userEmail?: string | null;
  isAlive?: boolean;
}

function readTokenFromUpgrade(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === "scp_session") return decodeURIComponent(rest.join("="));
  }
  return null;
}

export function companyIdFromRoom(room: string): string | null {
  const candidate = room.startsWith("company:")
    ? room.slice(8)
    : room.startsWith("co:")
      ? room.slice(3)
      : room;
  return getCompanyRecord(candidate) ? candidate : null;
}

const PALETTE = ["#1D4ED8", "#047857", "#B45309", "#7C3AED", "#BE123C", "#0F766E"];

const rooms = new Map<string, Map<string, { peer: PresencePeer; ws: ClientSocket }>>();
const seenEvents = new Set<string>();
let totalBroadcasts = 0;

function pickColor(clientId: string): string {
  let h = 0;
  for (let i = 0; i < clientId.length; i++) h = (h * 31 + clientId.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoom(room: string, payload: unknown, excludeClientId?: string): void {
  const members = rooms.get(room);
  if (!members) return;
  const serialized = JSON.stringify(payload);
  for (const [cid, entry] of members.entries()) {
    if (excludeClientId && cid === excludeClientId) continue;
    if (entry.ws.readyState === WebSocket.OPEN) {
      entry.ws.send(serialized);
    }
  }
}

function presenceList(room: string): PresencePeer[] {
  const members = rooms.get(room);
  if (!members) return [];
  return [...members.values()].map((m) => m.peer);
}

function leaveRoom(ws: ClientSocket): void {
  if (!ws.room || !ws.clientId) return;
  const members = rooms.get(ws.room);
  if (!members) return;
  const existed = members.delete(ws.clientId);
  if (members.size === 0) rooms.delete(ws.room);
  if (existed) {
    broadcastRoom(ws.room, {
      type: "presence:state",
      room: ws.room,
      peers: presenceList(ws.room),
    });
  }
  ws.room = undefined;
}

export function attachRealtimeServer(httpServer: http.Server): WebSocketServer {
  const wss = new WebSocketServer({ server: httpServer, path: "/ws/collab", maxPayload: 64 * 1024 });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients as Set<ClientSocket>) {
      if (ws.isAlive === false) {
        leaveRoom(ws);
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  heartbeat.unref?.();

  wss.on("close", () => clearInterval(heartbeat));

  wss.on("connection", (rawWs, req) => {
    const ws = rawWs as ClientSocket;
    ws.isAlive = true;
    const authedUser = getUserFromToken(readTokenFromUpgrade(req));
    ws.userEmail = authedUser?.email ?? null;
    ws.on("pong", () => {
      ws.isAlive = true;
    });

    ws.on("message", (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = String(msg.type ?? "");

      if (type === "join") {
        const room = String(msg.room ?? "default").slice(0, 80);
        const cid = companyIdFromRoom(room);
        if (cid) {
          const rec = getCompanyRecord(cid);
          if (!ws.userEmail || !rec?.members.has(ws.userEmail)) {
            sendJson(ws, { type: "error", detail: "Unauthorized workspace room" });
            return;
          }
        }
        const clientId = String(msg.clientId ?? `p-${Math.random().toString(36).slice(2, 10)}`).slice(0, 48);
        const name = String(msg.name ?? "Planner").trim().slice(0, 48) || "Planner";
        const page = String(msg.page ?? "home").slice(0, 64);

        if (ws.room && ws.room !== room) leaveRoom(ws);
        ws.clientId = clientId;
        ws.room = room;

        let members = rooms.get(room);
        if (!members) {
          members = new Map();
          rooms.set(room, members);
        }
        const peer: PresencePeer = {
          clientId,
          name,
          color: pickColor(clientId),
          page,
          room,
          joinedAt: new Date().toISOString(),
          lastSeen: Date.now(),
        };
        members.set(clientId, { peer, ws });

        const peers = presenceList(room);
        sendJson(ws, { type: "presence:state", room, peers });
        broadcastRoom(room, { type: "presence:state", room, peers }, clientId);
        return;
      }

      if (!ws.room || !ws.clientId) return;

      if (type === "cursor:page") {
        const members = rooms.get(ws.room);
        const entry = members?.get(ws.clientId);
        if (entry) {
          entry.peer.page = String(msg.page ?? "home").slice(0, 64);
          entry.peer.lastSeen = Date.now();
          broadcastRoom(ws.room, {
            type: "presence:state",
            room: ws.room,
            peers: presenceList(ws.room),
          });
        }
        return;
      }

      if (type === "dataset:updated" || type === "plan:rippled") {
        const cid = companyIdFromRoom(ws.room);
        if (cid) {
          const rec = getCompanyRecord(cid);
          const role = ws.userEmail ? rec?.members.get(ws.userEmail)?.role : undefined;
          if (!role || role === "viewer") {
            sendJson(ws, { type: "error", detail: "Read-only viewers cannot broadcast dataset edits" });
            return;
          }
        }
        const eventId = String(msg.eventId ?? "");
        if (eventId) {
          if (seenEvents.has(eventId)) return; // Idempotency guard
          seenEvents.add(eventId);
          if (seenEvents.size > 1000) {
            const first = seenEvents.values().next().value;
            if (first) seenEvents.delete(first);
          }
        }
        totalBroadcasts += 1;
        broadcastRoom(
          ws.room,
          {
            type,
            eventId,
            room: ws.room,
            by: ws.clientId,
            byName: String(msg.byName ?? "Planner"),
            summary: String(msg.summary ?? "Updated plan data"),
            rev: msg.rev ?? null,
            at: new Date().toISOString(),
          },
          ws.clientId,
        );
      }
    });

    ws.on("close", () => leaveRoom(ws));
    ws.on("error", () => leaveRoom(ws));
  });

  return wss;
}

export function getRealtimeStats() {
  let activeClients = 0;
  const roomSummary: Record<string, number> = {};
  for (const [room, members] of rooms.entries()) {
    roomSummary[room] = members.size;
    activeClients += members.size;
  }
  return {
    rooms: rooms.size,
    active_clients: activeClients,
    broadcasts: totalBroadcasts,
    by_room: roomSummary,
  };
}
