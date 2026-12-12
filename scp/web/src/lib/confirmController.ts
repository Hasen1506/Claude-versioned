/**
 * Pure FIFO confirmation queue controller (iframe-safe replacement for window.confirm).
 * Decoupled from React/DOM so queue ordering, resolution, and cancellation are unit-testable.
 */
export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "default";
}

export interface PendingConfirm extends Required<ConfirmOptions> {
  id: number;
}

interface InternalEntry {
  item: PendingConfirm;
  resolve: (accepted: boolean) => void;
}

export interface ConfirmController {
  ask(opts: string | ConfirmOptions): Promise<boolean>;
  current(): PendingConfirm | null;
  respond(accepted: boolean): void;
  subscribe(listener: (current: PendingConfirm | null) => void): () => void;
}

export function createConfirmController(): ConfirmController {
  let seq = 0;
  const queue: InternalEntry[] = [];
  const listeners = new Set<(current: PendingConfirm | null) => void>();

  const emit = () => {
    const head = queue[0]?.item ?? null;
    for (const fn of listeners) fn(head);
  };

  return {
    ask(opts: string | ConfirmOptions): Promise<boolean> {
      const norm: ConfirmOptions = typeof opts === "string" ? { message: opts } : opts;
      const item: PendingConfirm = {
        id: ++seq,
        title: norm.title ?? "Confirm action",
        message: norm.message,
        confirmLabel: norm.confirmLabel ?? (norm.tone === "danger" ? "Delete" : "Continue"),
        cancelLabel: norm.cancelLabel ?? "Cancel",
        tone: norm.tone ?? "default",
      };
      return new Promise<boolean>((resolve) => {
        queue.push({ item, resolve });
        if (queue.length === 1) emit();
      });
    },
    current(): PendingConfirm | null {
      return queue[0]?.item ?? null;
    },
    respond(accepted: boolean): void {
      const entry = queue.shift();
      if (!entry) return;
      emit();
      entry.resolve(accepted);
    },
    subscribe(listener: (current: PendingConfirm | null) => void): () => void {
      listeners.add(listener);
      listener(queue[0]?.item ?? null);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const confirmController = createConfirmController();

export function confirmAction(opts: string | ConfirmOptions): Promise<boolean> {
  return confirmController.ask(opts);
}
