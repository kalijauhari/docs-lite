import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const RELAY = process.env['RELAY_URL'] ?? 'http://127.0.0.1:3001';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Listen on every interface (IPv4 and IPv6) so http://127.0.0.1:5173 works as well as localhost.
    host: true,
    // The browser always talks to the Vite origin; /ws is proxied to the relay (ws: true upgrades it).
    proxy: { '/ws': { target: RELAY, ws: true, changeOrigin: true } },
  },
});
