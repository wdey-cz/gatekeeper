import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Served by src/sm1/server/main.ts (never by a standalone Vite dev server), so the API, session cookie
// and CSP all come from the same origin. The build emits external scripts only (strict CSP compatible).
export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, modulePreload: { polyfill: false } },
});
