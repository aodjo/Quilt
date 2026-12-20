import { build } from 'esbuild';
await build({
  entryPoints: ['src/index.ts', 'src/supervisor.ts', 'src/recover-trash.ts'],
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  external: ['ws', '@hono/node-server', '@hono/node-server/*'],
  sourcemap: true,
});
