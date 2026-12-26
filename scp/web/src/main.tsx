import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/plus-jakarta-sans";
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import { App } from "./App";
import { applyFont, applyTheme, readFont, readTheme } from "./components/ui";
import { installKeyboard } from "./lib/keyboard";
import { restoreRows } from "./lib/keys";
import "./styles.css";
import { store } from "./state/store";

applyTheme(readTheme());
applyFont(readFont());
installKeyboard();
restoreRows();

// One address for search engines, unless the server, told its public one, has written it already.
if (!document.querySelector('link[rel="canonical"]')) {
  const at = window.location.origin + window.location.pathname;
  document.head.append(Object.assign(document.createElement("link"), { rel: "canonical", href: at }));
  const url = document.createElement("meta");
  url.setAttribute("property", "og:url");
  url.content = at;
  document.head.append(url);
}

// For diagnosing a large company in a test browser: `localStorage["scp.debug"] = "1"` puts the state in reach.
try {
  if (localStorage.getItem("scp.debug")) (window as unknown as { scpState: () => unknown }).scpState = () => store.get();
} catch {
  /* no storage */
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
