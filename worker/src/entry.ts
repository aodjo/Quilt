// Keep the Cloudflare-only runtime out of the Node HTTP adapter.
import app from './index';
import { directUpdates, runDirectUpdate } from './lib/cloudflare-release';
import { workerUpdates } from './lib/worker-update';
import { attachmentBucket } from './attachment';
import type { Bindings } from './types';
export { DocumentRoom } from './document-room';
export { Attachment } from './attachment';

type Runtime = { QUILT_CLOUDFLARE?: string } & Omit<Bindings, 'BUCKET'> & (
  { BUCKET: R2Bucket } | { ATTACHMENTS: DurableObjectNamespace }
);

function bindings({ QUILT_CLOUDFLARE, ...env }: Runtime): Bindings {
  const runtime = 'BUCKET' in env ? env : { ...env, BUCKET: attachmentBucket(env.ATTACHMENTS) };
  return { ...runtime, SERVER_UPDATES: QUILT_CLOUDFLARE ? directUpdates(env.DB) : workerUpdates(runtime) };
}

export default {
  fetch(request: Request, env: Runtime, ctx: ExecutionContext) {
    return app.fetch(request, bindings(env), ctx);
  },
  async scheduled(controller: ScheduledController, env: Runtime) {
    await app.scheduled(controller, bindings(env));
    if (env.QUILT_CLOUDFLARE) await runDirectUpdate(env.DB, env.QUILT_CLOUDFLARE);
  },
};
