// Keep the Cloudflare-only runtime out of the Node HTTP adapter.
import app from './index';
import { workerUpdates } from './lib/worker-update';
import { attachmentBucket } from './attachment';
import type { Bindings } from './types';
export { DocumentRoom } from './document-room';
export { Attachment } from './attachment';

type Runtime = Omit<Bindings, 'BUCKET'> & (
  { BUCKET: R2Bucket } | { ATTACHMENTS: DurableObjectNamespace }
);

function bindings(env: Runtime): Bindings {
  const runtime = 'BUCKET' in env ? env : { ...env, BUCKET: attachmentBucket(env.ATTACHMENTS) };
  return { ...runtime, SERVER_UPDATES: workerUpdates(runtime) };
}

export default {
  fetch(request: Request, env: Runtime, ctx: ExecutionContext) {
    return app.fetch(request, bindings(env), ctx);
  },
  scheduled(controller: ScheduledController, env: Runtime) {
    return app.scheduled(controller, bindings(env));
  },
};
