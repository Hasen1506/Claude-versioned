import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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

  // Synchronous focus immediately on open so early keystrokes are never dropped
  useLayoutEffect(() => {
    if (open) {
      setQ("");
      setIdx(0);
      inputRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    setIdx((prev) => (results.length ? Math.min(prev, results.length - 1) : 0));
  }, [results.length]);

  useEffect(() => {
    if (!open) return;
    const onWinKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onWinKey, true);
    return () => window.removeEventListener("keydown", onWinKey, true);
  }, [open, onClose]);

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
      go("home");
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
        if (e.target === e.currentTarget) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      onClick={(e) => {
        e.stopPropagation();
      }}
    >
      <div
        className="cmdk-modal"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cmdk-head">
          <input
            ref={inputRef}
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls="cmdk-listbox"
            aria-activedescendant={results[idx] ? `cmdk-opt-${results[idx].id}` : undefined}
            className="cmdk-input"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setIdx(0);
            }}
            placeholder="Jump to any page, SKU, plant, master table, or action…"
            aria-label="Search commands, products, and pages"
            data-testid="cmdk-input"
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setIdx((i) => {
                  const next = results.length ? (i + 1) % results.length : 0;
                  if (results[next]) document.getElementById(`cmdk-opt-${results[next].id}`)?.scrollIntoView({ block: "nearest" });
                  return next;
                });
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setIdx((i) => {
                  const next = results.length ? (i - 1 + results.length) % results.length : 0;
                  if (results[next]) document.getElementById(`cmdk-opt-${results[next].id}`)?.scrollIntoView({ block: "nearest" });
                  return next;
                });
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

        <div id="cmdk-listbox" className="cmdk-list" role="listbox">
          {results.length === 0 ? (
            <div className="cmdk-empty">No matching pages, products, or actions for “{q}”.</div>
          ) : (
            results.map((item, i) => (
              <button
                key={item.id}
                id={`cmdk-opt-${item.id}`}
                type="button"
                role="option"
                aria-selected={i === idx}
                data-testid={`cmdk-item-${item.id}`}
                className={`cmdk-row ${i === idx ? "active" : ""}`}
                onMouseEnter={() => setIdx(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  execute(item);
                }}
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
