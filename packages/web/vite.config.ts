import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    // `npm run dev -w @pied/web` talks to a daemon started separately. The
    // daemon only accepts same-origin browser connections, so dev mode proxies
    // through this server rather than hitting 4517 directly.
    proxy: {
      '/session': 'http://127.0.0.1:4517',
      '/health': 'http://127.0.0.1:4517',
      '/ws': { target: 'ws://127.0.0.1:4517', ws: true },
    },
  },
});
