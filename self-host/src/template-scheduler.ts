import { runDueDatabaseTemplates } from '../../worker/src/routes/databases';
import type { Bindings } from '../../worker/src/types';

export function startDatabaseTemplateScheduler(bindings: Bindings, intervalMs = 30_000) {
  let running: Promise<void> | undefined;
  const tick = () => {
    if (running) return;
    running = runDueDatabaseTemplates(bindings)
      .then(() => {})
      .catch((error: unknown) => {
        console.error('[template scheduler]', error);
      })
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
