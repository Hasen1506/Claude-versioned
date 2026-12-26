// The bar over the pages people see before they are in the app: the landing page and sign-in.
import type { ReactNode } from "react";

export function FrontHeader({ children }: { children?: ReactNode }) {
  return (
    <header className="front-bar"><div className="front-in">
      <a className="front-brand" href="#/" aria-label="SAPINAXIS 67 home">
        <svg width="30" height="30" viewBox="0 0 32 32" aria-hidden><path d="M2 25H11L21 7H30" fill="none" stroke="currentColor" strokeWidth="4.8" /></svg>
        SAPINAXIS 67
      </a>
      <nav aria-label="Main">{children}</nav>
    </div></header>
  );
}
