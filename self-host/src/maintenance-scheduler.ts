import { runScheduledMaintenance } from '../../worker/src/lib/scheduled-maintenance';
import type { Bindings } from '../../worker/src/types';

export function startMaintenanceScheduler(bindings: Bindings, intervalMs = 30_000) {
  let running: Promise<void> | undefined;
  const tick = () => {
    if (running) return;
    running = runScheduledMaintenance(bindings)
      .then(() => {})
      .catch((error: unknown) => {
        console.error('[maintenance scheduler]', error);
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
