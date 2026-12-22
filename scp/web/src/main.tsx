import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/ibm-plex-mono/latin-500.css";
import "@fontsource/ibm-plex-mono/latin-700.css";
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/inter/latin-700.css";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-700.css";
import { App } from "./App";
import { applyFont, applyTheme, readFont, readTheme } from "./components/ui";
import { installKeyboard } from "./lib/keyboard";
import "./styles.css";
import { store } from "./state/store";

applyTheme(readTheme());
applyFont(readFont());
installKeyboard();

// Dynamic canonical & OpenGraph URL hydration for SEO
try {
  const canonicalUrl = window.location.origin + window.location.pathname;
  let link = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "canonical";
    document.head.appendChild(link);
  }
  link.href = canonicalUrl;
  let ogUrl = document.querySelector<HTMLMetaElement>('meta[property="og:url"]');
  if (!ogUrl) {
    ogUrl = document.createElement("meta");
    ogUrl.setAttribute("property", "og:url");
    document.head.appendChild(ogUrl);
  }
  ogUrl.content = canonicalUrl;
} catch {
  /* ignore in non-browser contexts */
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
