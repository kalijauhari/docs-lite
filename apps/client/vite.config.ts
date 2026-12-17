import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const RELAY = process.env['RELAY_URL'] ?? 'http://127.0.0.1:3001';

// The dev server is loopback-only by default. Opt in to LAN exposure (e.g. to open the demo from a phone or a
// second machine) with DEV_HOST=true (all interfaces) or DEV_HOST=<address>. Vite's dev server has known
// advisories (see docs/notes.md), so do that only on a network you trust.
const devHost = process.env['DEV_HOST'];
const host: string | boolean =
  devHost === undefined || devHost === '' ? '127.0.0.1' : devHost === 'true' || devHost === '1' ? true : devHost;

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    host,
    // The browser always talks to the Vite origin; /ws is proxied to the relay (ws: true upgrades it).
    proxy: { '/ws': { target: RELAY, ws: true, changeOrigin: true } },
  },
});
