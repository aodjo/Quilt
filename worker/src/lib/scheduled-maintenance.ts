import { sweepExpiredTrash } from '../db/trash-retention';
import { runDueDatabaseTemplates } from '../routes/databases';
import type { Bindings } from '../types';
import { sendPendingFormEmails } from './database-form-email';
import { discardExpiredFormUploads } from '../db/database-form-files';
import { prunePageAnalytics } from '../db/page-analytics';

export async function runScheduledMaintenance(env: Bindings, now = Date.now()) {
  const results = await Promise.allSettled([
    runDueDatabaseTemplates(env, now),
    sweepExpiredTrash(env.DB, now),
    sendPendingFormEmails(env, now),
    discardExpiredFormUploads(env.DB, env.BUCKET, now),
    prunePageAnalytics(env.DB, now),
  ]);
  const failed = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
  if (failed.length) throw new AggregateError(failed, 'Scheduled maintenance failed');
}
