/**
 * Phase 8.2: Browser WebSocket Client for Live Planner Presence & Collaborative Broadcasts.
 *
 * Connects to `/ws/collab` on the same origin, joins the active company/dataset room,
 * tracks active peers across tabs/sessions, and handles automatic reconnection safely.
 */
import { useEffect, useState } from "react";

export interface PeerInfo {
  clientId: string;
  name: string;
  color: string;
  page: string;
  room: string;
}

export interface RemoteNotice {
  id: string;
  byName: string;
  summary: string;
  at: string;
}

type Listener = () => void;

class RealtimeCollabClient {
  private ws: WebSocket | null = null;
  private room: string | null = null;
  private name = "Planner";
  private page = "home";
  private reconnectTimer: number | null = null;
  private backoffMs = 1000;
  private readonly clientId: string;
  private peers: PeerInfo[] = [];
  private notice: RemoteNotice | null = null;
  private connected = false;
  private listeners = new Set<Listener>();

  constructor() {
    const existing = typeof sessionStorage !== "undefined" ? sessionStorage.getItem("scp_collab_id") : null;
    this.clientId = existing || `pl-${Math.random().toString(36).slice(2, 9)}`;
    try {
      sessionStorage.setItem("scp_collab_id", this.clientId);
    } catch {
      /* ignore storage restrictions */
    }
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  snapshot() {
    return {
      clientId: this.clientId,
      connected: this.connected,
      peers: this.peers,
      notice: this.notice,
      room: this.room,
    };
  }

  dismissNotice(): void {
    this.notice = null;
    this.emit();
  }

  connect(room: string, name: string, page: string): void {
    const changedRoom = this.room !== room;
    this.room = room;
    this.name = name || "Planner";
    this.page = page || "home";

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (changedRoom) {
        this.send({ type: "join", room: this.room, clientId: this.clientId, name: this.name, page: this.page });
      } else {
        this.send({ type: "cursor:page", page: this.page });
      }
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) return;
    this.openSocket();
  }

  disconnect(): void {
    this.room = null;
    this.peers = [];
    this.connected = false;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
      this.ws = null;
    }
    this.emit();
  }

  updatePage(page: string): void {
    if (this.page === page) return;
    this.page = page;
    this.send({ type: "cursor:page", page });
  }

  broadcastEdit(summary: string, rev?: number | null): void {
    if (!this.room) return;
    this.send({
      type: "dataset:updated",
      eventId: `${this.clientId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      byName: this.name,
      summary,
      rev: rev ?? null,
    });
  }

  private send(payload: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private openSocket(): void {
    if (typeof window === "undefined" || !this.room) return;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${window.location.host}/ws/collab`;
    try {
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.onopen = () => {
        this.connected = true;
        this.backoffMs = 1000;
        if (this.room) {
          this.send({ type: "join", room: this.room, clientId: this.clientId, name: this.name, page: this.page });
        }
        this.emit();
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (msg.type === "presence:state" && Array.isArray(msg.peers)) {
            this.peers = msg.peers as PeerInfo[];
            this.emit();
          } else if (msg.type === "dataset:updated" || msg.type === "plan:rippled") {
            this.notice = {
              id: String(msg.eventId ?? Date.now()),
              byName: String(msg.byName ?? "Colleague"),
              summary: String(msg.summary ?? "Updated the plan"),
              at: String(msg.at ?? new Date().toISOString()),
            };
            this.emit();
          }
        } catch {
          /* ignore malformed frame */
        }
      };
      ws.onclose = () => {
        this.connected = false;
        this.ws = null;
        this.emit();
        if (this.room) {
          const delay = this.backoffMs;
          this.backoffMs = Math.min(15000, this.backoffMs * 1.8);
          this.reconnectTimer = window.setTimeout(() => this.openSocket(), delay);
        }
      };
      ws.onerror = () => {
        /* handled by onclose */
      };
    } catch {
      /* ignore */
    }
  }
}

export const collab = new RealtimeCollabClient();

export function useRealtimePresence() {
  const [snap, setSnap] = useState(() => collab.snapshot());
  useEffect(() => collab.subscribe(() => setSnap(collab.snapshot())), []);
  return snap;
}
