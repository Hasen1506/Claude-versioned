import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The server (`npm run dev` at the root, :3000) serves the built client itself. While working on pages,
// `npm run dev -w scp/web` beside it reloads them as they change, on :5173, and passes the API on.
export default defineConfig(({ mode }) => ({
  base: mode === "pages" ? "/sapinaxis-67/" : "/",
  plugins: [react()],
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
