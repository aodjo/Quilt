import { useEffect, useState } from 'react';

/** Relative date rules follow the reader's calendar even when the view remains open. */
export function useDatabaseDayClock(active: boolean) {
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!active) return;
    let timer: number;
    const schedule = () => {
      window.clearTimeout(timer);
      const now = new Date();
      const tomorrow = new Date(now);
      tomorrow.setHours(24, 0, 0, 1);
      timer = window.setTimeout(tick, tomorrow.getTime() - now.getTime());
    };
    const tick = () => {
      refresh((version) => version + 1);
      schedule();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick();
    };
    schedule();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', tick);
    };
  }, [active]);
}
