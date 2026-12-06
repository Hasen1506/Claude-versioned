import { useEffect, useMemo, useRef, useState } from "react";
import { go } from "../lib/router";
import {
  buildCommandItems,
  searchCommandItems,
  setWorkspaceMode,
  useWorkspaceMode,
  type CommandItem,
} from "../lib/workspaceMode";
import { store, useStore } from "../state/store";

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ds = useStore((s) => s.dataset);
  const [mode] = useWorkspaceMode();
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const allItems = useMemo(() => buildCommandItems(ds, mode), [ds, mode]);
  const results = useMemo(() => searchCommandItems(allItems, q, 14), [allItems, q]);

  useEffect(() => {
    if (open) {
      setQ("");
      setIdx(0);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  useEffect(() => {
    setIdx((prev) => (results.length ? Math.min(prev, results.length - 1) : 0));
  }, [results.length]);

  const execute = (item: CommandItem) => {
    onClose();
    if (item.action === "plan_all") {
      void store.planAll();
      return;
    }
    if (item.action === "mode_msme") {
      setWorkspaceMode("msme");
      go("msme");
      return;
    }
    if (item.action === "mode_executive") {
      setWorkspaceMode("executive");
      go("home");
      return;
    }
    if (item.action === "mode_guided") {
      setWorkspaceMode("guided");
      go("home");
      return;
    }
    if (item.action === "mode_expert") {
      setWorkspaceMode("expert");
      return;
    }
    if (item.route) {
      go(...item.route.split("/"));
    }
  };

  if (!open) return null;

  return (
    <div
      className="cmdk-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Quick command palette"
      data-testid="command-palette"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="cmdk-modal">
        <div className="cmdk-head">
          <input
            ref={inputRef}
            className="cmdk-input"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Jump to any page, SKU, plant, master table, or action…"
            aria-label="Search commands, products, and pages"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setIdx((i) => (results.length ? (i + 1) % results.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setIdx((i) => (results.length ? (i - 1 + results.length) % results.length : 0));
              } else if (e.key === "Enter" && results[idx]) {
                e.preventDefault();
                execute(results[idx]);
              }
            }}
          />
          <button className="btn sm ghost" type="button" onClick={onClose} aria-label="Close palette">
            Esc
          </button>
        </div>

        <div className="cmdk-list" role="listbox">
          {results.length === 0 ? (
            <div className="cmdk-empty">No matching pages, products, or actions for “{q}”.</div>
          ) : (
            results.map((item, i) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={i === idx}
                className={`cmdk-row ${i === idx ? "active" : ""}`}
                onMouseEnter={() => setIdx(i)}
                onClick={() => execute(item)}
              >
                <span className="cmdk-row-main">
                  <span className="cmdk-title">{item.title}</span>
                  <span className="cmdk-sub">{item.subtitle}</span>
                </span>
                <span className="cmdk-group">{item.group}</span>
              </button>
            ))
          )}
        </div>

        <div className="cmdk-foot">
          <span>↑↓ Navigate</span>
          <span>·</span>
          <span>↵ Open</span>
          <span>·</span>
          <span>Esc Close</span>
          <span className="spacer" />
          <span className="mono">{results.length} matches</span>
        </div>
      </div>
    </div>
  );
}
