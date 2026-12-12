// In-app document preview & print modal (iframe-safe replacement for blocked window.open popups).
import { useEffect, useRef, useState } from "react";
import { download } from "../lib/tabular";

export interface PrintDocumentRequest {
  title: string;
  filename: string;
  html: string;
}

type Listener = (doc: PrintDocumentRequest | null) => void;
const listeners = new Set<Listener>();
let activeDoc: PrintDocumentRequest | null = null;

function emit() {
  for (const fn of listeners) fn(activeDoc);
}

export function openPrintPreview(doc: PrintDocumentRequest): void {
  activeDoc = doc;
  emit();
}

export function closePrintPreview(): void {
  activeDoc = null;
  emit();
}

export function PrintPreviewHost() {
  const [doc, setDoc] = useState<PrintDocumentRequest | null>(() => activeDoc);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    listeners.add(setDoc);
    return () => { listeners.delete(setDoc); };
  }, []);

  useEffect(() => {
    if (!doc) return;
    closeBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closePrintPreview();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [doc]);

  if (!doc) return null;

  const triggerPrint = () => {
    try {
      const win = frameRef.current?.contentWindow;
      if (win) {
        win.focus();
        win.print();
        return;
      }
    } catch {
      // Fallback to direct HTML download if browser print is restricted
    }
    download(doc.filename, doc.html, "text/html");
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => { if (e.target === e.currentTarget) closePrintPreview(); }}
      data-testid="print-preview-backdrop"
    >
      <div
        className="modal-card print-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="print-preview-title"
        data-testid="print-preview-modal"
      >
        <div className="modal-head">
          <h2 id="print-preview-title" className="modal-title">{doc.title}</h2>
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn sm primary" onClick={triggerPrint} data-testid="print-preview-print">
              Print / Save PDF
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={() => download(doc.filename, doc.html, "text/html")}
              data-testid="print-preview-download"
            >
              Download HTML
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className="btn sm ghost"
              aria-label="Close document preview"
              onClick={closePrintPreview}
            >
              ✕
            </button>
          </div>
        </div>
        <iframe
          ref={frameRef}
          className="print-modal-frame"
          title={doc.title}
          srcDoc={doc.html}
          sandbox="allow-modals allow-same-origin"
        />
      </div>
    </div>
  );
}
