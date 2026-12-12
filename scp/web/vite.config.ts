import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In development the engine runs on :8000 (`uvicorn scp.api.app:app`); Vite proxies /api to it.
// In production the engine serves the built client itself (scp/web/dist).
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
  server: { host: "0.0.0.0", port: 3000, allowedHosts: true },
}));
