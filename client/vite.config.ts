import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import pkg from './package.json';

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  server: {
    port: 5173,
    // The Worker, not the retired Express server on 3001. `wrangler dev` also
    // serves the built client, but proxying to it keeps hot reload while still
    // hitting the real API — which is the only backend now.
    proxy: {
      '/api': { target: 'http://127.0.0.1:8788', ws: true },
      '/uploads': 'http://127.0.0.1:8788',
    },
  },
});
