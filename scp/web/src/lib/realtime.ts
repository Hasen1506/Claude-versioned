/**
 * Who else has the open company in front of them, and word from the server when one of them saves. Only a company on
 * the server has this channel; an example or a company kept in this browser is nobody else's business.
 */
import { useEffect, useState } from "react";
import { API_ORIGIN, CLIENT_ID } from "../api/client";

export interface PeerInfo {
  clientId: string;
  name: string;
  color: string;
  page: string;
  room: string;
}

type Listener = () => void;

/** Derive the collab WebSocket URL from VITE_API_ORIGIN (when cross-origin) or the current page origin. */
export function collabUrl(apiOrigin = API_ORIGIN, locationHref?: string): string {
  const base = locationHref ?? (typeof window !== "undefined" ? window.location.href : "http://localhost/");
  const target = apiOrigin ? new URL(apiOrigin, base) : new URL(base);
  const proto = target.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${target.host}/ws/collab`;
}

class RealtimeCollabClient {
  private ws: WebSocket | null = null;
  private room: string | null = null;
  private page = "home";
  private reconnectTimer: number | null = null;
  private backoffMs = 1000;
  private readonly clientId = CLIENT_ID;
  private peers: PeerInfo[] = [];
  private saved: Listener = () => {};
  private connected = false;
  private listeners = new Set<Listener>();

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
      room: this.room,
    };
  }

  /** What to do when the server says somebody else saved the open company. */
  onSaved(fn: Listener): void { this.saved = fn; }

  connect(room: string, page: string): void {
    const changedRoom = this.room !== room;
    this.room = room;
    this.page = page || "home";

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (changedRoom) {
        this.send({ type: "join", room: this.room, clientId: this.clientId, page: this.page });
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
      const old = this.ws;
      this.ws = null;
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      try {
        old.close();
      } catch {
        /* ignore */
      }
    }
    this.emit();
  }

  updatePage(page: string): void {
    if (this.page === page) return;
    this.page = page;
    this.send({ type: "cursor:page", page });
  }

  private send(payload: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private openSocket(): void {
    if (typeof window === "undefined" || !this.room) return;
    const url = collabUrl();
    try {
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.connected = true;
        this.backoffMs = 1000;
        if (this.room) {
          this.send({ type: "join", room: this.room, clientId: this.clientId, page: this.page });
        }
        this.emit();
      };
      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        try {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          if (msg.type === "presence:state" && Array.isArray(msg.peers)) {
            this.peers = msg.peers as PeerInfo[];
            this.emit();
          } else if (msg.type === "dataset:updated") {
            this.saved();
          }
        } catch {
          /* ignore malformed frame */
        }
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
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
