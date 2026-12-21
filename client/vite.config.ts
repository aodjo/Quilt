import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import notes from './release-notes.json';
import pkg from './package.json';

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'quilt-license',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'LICENSE.txt',
          source: readFileSync(new URL('../LICENSE', import.meta.url)),
        });
      },
    },
    {
      name: 'quilt-update-manifest',
      generateBundle(_, bundle) {
        const entry = Object.values(bundle).find(file => file.type === 'chunk' && file.isEntry);
        if (!entry || entry.type !== 'chunk') this.error('Missing Quilt entry point');
        const assets = [entry.fileName, ...(entry.viteMetadata?.importedCss ?? [])];
        this.emitFile({
          type: 'asset',
          fileName: 'version.json',
          source: JSON.stringify({ version: pkg.version, assets, builtAt: new Date().toISOString(), notes }),
        });
      },
    },
  ],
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
