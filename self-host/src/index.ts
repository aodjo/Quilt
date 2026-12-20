import { dockerUpdates } from './server-update';
import { serve } from '@hono/node-server';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Server } from 'node:http';
import { createHost } from './app';
import { resolveSessionSecret } from './session-secret';
import { SqliteDatabase, FileBucket } from './storage';
import { startMaintenanceScheduler } from './maintenance-scheduler';

const data = resolve(process.env.DATA_DIR || './data');
mkdirSync(data, { recursive: true, mode: 0o700 });
const sessionSecret = resolveSessionSecret(data, process.env.SESSION_SECRET);
const db = new SqliteDatabase(
  resolve(data, 'quilt.sqlite'),
  resolve(process.env.MIGRATIONS_DIR || '../worker/migrations'),
);
const host = createHost(
  db,
  new FileBucket(resolve(data, 'uploads')),
  {
    SESSION_SECRET: sessionSecret,
    SERVER_UPDATES: process.env.QUILT_SERVER_VERSION && process.send
      ? dockerUpdates(data, process.env.QUILT_SERVER_VERSION, process.env.QUILT_UPDATE_REPOSITORY ?? '')
      : undefined,
    GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET,
    ADMIN_EMAIL: process.env.ADMIN_EMAIL,
    SSO_ALLOWED_DOMAINS: process.env.SSO_ALLOWED_DOMAINS,
    FORM_EMAIL_FROM: process.env.FORM_EMAIL_FROM,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    PUBLIC_ORIGIN: process.env.PUBLIC_ORIGIN || 'http://localhost:8788',
    NODE_ENV: process.env.NODE_ENV || 'production',
  },
  resolve(process.env.CLIENT_DIR || '../client/dist'),
);
const server = serve(
  {
    fetch: host.fetch,
    hostname: process.env.HOST || '0.0.0.0',
    port: Number(process.env.PORT || 8788),
  },
  (info) => {
    console.log(`Quilt listening on ${info.address}:${info.port}`);
    if (process.env.QUILT_SERVER_VERSION) process.send?.('ready');
  },
);
host.rooms.attach(server as Server, host.bindings.PUBLIC_ORIGIN!);
const stopMaintenanceScheduler = startMaintenanceScheduler(host.bindings);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    const stopped = Promise.all([host.rooms.close(), stopMaintenanceScheduler()]);
    server.close(() => {
      void stopped.then(() => {
        db.close();
        process.exit(0);
      });
    });
    setTimeout(() => process.exit(1), 10000).unref();
  });
