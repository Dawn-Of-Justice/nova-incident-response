import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `npm run dev` proxies the API to a backend whose dashboard listener is on 127.0.0.1:8080
// (locally, or an SSH tunnel to the VM). The build is plain static files in dist/.
const backend = process.env.DASHBOARD_BACKEND ?? "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [react()],
  server: { proxy: { "/api": backend, "/healthz": backend } },
  build: { outDir: "dist", sourcemap: false },
});
