import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { HEADLINE, LEAD, PLANS, QUESTIONS } from "./src/lib/frontText.ts";

/** The first page's words in the HTML itself: for search engines and link previews that run no scripts, and on screen
 *  before the app has loaded. The page shows the same words from the same file, in the same places. */
function frontWords() {
  const text = (s: string) =>
    s.replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  const data = [
    { "@context": "https://schema.org", "@type": "SoftwareApplication", name: "SAPINAXIS 67", applicationCategory: "BusinessApplication", operatingSystem: "Web",
      description: LEAD, featureList: PLANS.map(([what]) => what) },
    { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: QUESTIONS.map(([ask, answer]) => ({ "@type": "Question", name: ask, acceptedAnswer: { "@type": "Answer", text: answer } })) },
  ];
  const words = `<div class="front lb"><header class="front-bar"><div class="front-in"></div></header><main><div class="front-in lb-top"><div><h1>${text(HEADLINE)}</h1><p class="front-lead">${text(LEAD)}</p></div></div>
    <div class="front-in lb-s"><h2>What it plans</h2>${PLANS.map(([what, how]) => `<h3>${text(what)}</h3><p>${text(how)}</p>`).join("")}<h2>Questions</h2>${QUESTIONS.map(([ask, answer]) => `<h3>${text(ask)}</h3><p>${text(answer)}</p>`).join("")}</div></main></div>`;
  return { name: "front-words", transformIndexHtml: (html: string) => html.replace("<!--front:data-->", `<script type="application/ld+json">${JSON.stringify(data).replaceAll("<", "\\u003c")}</script>`).replace("<!--front:words-->", words) };
}

// The server (`npm run dev` at the root, :3000) serves the built client itself. While working on pages,
// `npm run dev -w scp/web` beside it reloads them as they change, on :5173, and passes the API on.
export default defineConfig(({ mode }) => ({
  base: mode === "pages" ? "/sapinaxis-67/" : "/",
  plugins: [react(), frontWords()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/firebase/") || id.includes("node_modules/@firebase/")) {
            return "vendor-firebase";
          }
          if (id.includes("node_modules/react/") || id.includes("node_modules/react-dom/") || id.includes("node_modules/scheduler/")) {
            return "vendor-react";
          }
        },
      },
    },
  },
  server: { port: 5173, proxy: { "/api": "http://localhost:3000", "/ws": { target: "ws://localhost:3000", ws: true } } },
}));
