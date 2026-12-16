import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// GateKeeper V2 frontend (resource management). Served by src/gatekeeper/core/server/main.ts when GATEKEEPER_UI=v2, never by
// a standalone Vite server, so the API, session cookie and CSP come from the same origin. External scripts only (strict CSP).
export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, modulePreload: { polyfill: false } },
});
