// Accessible, theme-aware, iframe-safe confirmation dialog host (replaces blocked window.confirm).
import { useEffect, useRef, useState } from "react";
import { confirmController, type PendingConfirm } from "../lib/confirmController";

export { confirmAction } from "../lib/confirmController";

export function ConfirmDialogHost() {
  const [item, setItem] = useState<PendingConfirm | null>(() => confirmController.current());
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => confirmController.subscribe(setItem), []);

  useEffect(() => {
    if (!item) return;
    // For destructive actions focus Cancel by default to prevent accidental Enter confirmation.
    const target = item.tone === "danger" ? cancelBtnRef.current : confirmBtnRef.current;
    target?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        confirmController.respond(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [item]);

  if (!item) return null;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => { if (e.target === e.currentTarget) confirmController.respond(false); }}
      data-testid="confirm-dialog-backdrop"
    >
      <div
        className="modal-card confirm-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-msg"
        data-testid="confirm-dialog"
      >
        <div className="modal-head">
          <h2 id="confirm-dialog-title" className="modal-title">{item.title}</h2>
          <button
            type="button"
            className="btn sm ghost"
            aria-label="Close confirmation dialog"
            onClick={() => confirmController.respond(false)}
          >
            ✕
          </button>
        </div>
        <p id="confirm-dialog-msg" className="confirm-msg">{item.message}</p>
        <div className="modal-actions">
          <button
            ref={cancelBtnRef}
            type="button"
            className="btn"
            onClick={() => confirmController.respond(false)}
            data-testid="confirm-dialog-cancel"
          >
            {item.cancelLabel}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            className={`btn ${item.tone === "danger" ? "danger" : "primary"}`}
            onClick={() => confirmController.respond(true)}
            data-testid="confirm-dialog-accept"
          >
            {item.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
