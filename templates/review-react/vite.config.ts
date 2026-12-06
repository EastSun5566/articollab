import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// server/server.ts runs Vite as middleware in development and serves dist/ after `npm run build`.
export default defineConfig({
  plugins: [react()],
  // React, Tiptap with ProseMirror, and Articollab make one chunk of about 800 KB (240 KB gzipped).
  build: { chunkSizeWarningLimit: 1000 },
});
