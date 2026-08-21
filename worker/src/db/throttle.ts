/**
 * Login throttling.
 *
 * Ports the fixed-window limiter the Express app put in front of /login. It
 * lives in D1 rather than in memory because a Worker isolate is per-colo and
 * short-lived: an in-memory Map would reset constantly and count separately in
 * every location, which is no defence against credential stuffing. The Workers
 * rate limiting binding only offers 10s/60s windows and also counts per colo,
 * so it cannot express "10 attempts per 15 minutes, globally" either.
 */
import { toInt } from './util';

/** Raw login_attempts row. */
interface AttemptRow {
  count: number;
  window_start: number;
  locked_until: number;
}

/** Rows older than this are swept on the next failure for the same key. */
const STALE_ATTEMPT_MS = 24 * 60 * 60 * 1000;

/** Whether the caller is locked out, and for how much longer. */
export interface ThrottleState {
  locked: boolean;
  retryAfterMs: number;
}

/** Not locked. */
const UNLOCKED: ThrottleState = { locked: false, retryAfterMs: 0 };

/**
 * Records one failed login attempt and reports whether the key is now locked.
 *
 * Fixed window, matching the Express limiter: the window starts at the first
 * failure and the key is locked once the attempt count passes maxAttempts,
 * until that window ends. A successful login clears the row
 * (see clearLoginFailures), so honest users never accumulate.
 *
 * @param db D1 binding.
 * @param key Throttle key, usually client IP plus the attempted username.
 * @param windowMs Window length in milliseconds.
 * @param maxAttempts Failures allowed inside one window.
 * @return Lock state after recording this failure.
 */
export async function recordLoginFailure(
  db: D1Database,
  key: string,
  windowMs: number,
  maxAttempts: number,
): Promise<ThrottleState> {
  if (!key) return UNLOCKED;

  const now = Date.now();
  const window = Math.max(1000, toInt(windowMs, 15 * 60 * 1000));
  const max = Math.max(1, toInt(maxAttempts, 10));

  const row = await db
    .prepare('SELECT count, window_start, locked_until FROM login_attempts WHERE attempt_key = ?')
    .bind(key)
    .first<AttemptRow>();

  const lockedUntil = toInt(row?.locked_until, 0);
  if (row && lockedUntil > now) {
    // Already locked: do not extend the window on every further attempt, or a
    // determined attacker could keep a legitimate user locked out forever.
    return { locked: true, retryAfterMs: lockedUntil - now };
  }

  const windowStart = toInt(row?.window_start, 0);
  const inWindow = !!row && now - windowStart < window;
  const nextStart = inWindow ? windowStart : now;
  const nextCount = inWindow ? toInt(row?.count, 0) + 1 : 1;
  const locked = nextCount > max;
  const nextLockedUntil = locked ? nextStart + window : 0;

  await db.batch([
    db
      .prepare(`
        INSERT INTO login_attempts(attempt_key, count, window_start, locked_until)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(attempt_key) DO UPDATE SET
          count = excluded.count,
          window_start = excluded.window_start,
          locked_until = excluded.locked_until
      `)
      .bind(key, nextCount, nextStart, nextLockedUntil),
    // Opportunistic sweep so abandoned keys cannot accumulate forever; indexed
    // on window_start and far enough back that it can never evict a live window.
    db.prepare('DELETE FROM login_attempts WHERE window_start <= ?').bind(now - STALE_ATTEMPT_MS),
  ]);

  return locked ? { locked: true, retryAfterMs: Math.max(0, nextLockedUntil - now) } : UNLOCKED;
}

/**
 * Clears the failure record for a key after a successful login.
 *
 * @param db D1 binding.
 * @param key Throttle key.
 * @return Nothing.
 */
export async function clearLoginFailures(db: D1Database, key: string): Promise<void> {
  if (!key) return;
  await db.prepare('DELETE FROM login_attempts WHERE attempt_key = ?').bind(key).run();
}

/**
 * Reports whether a key is currently locked, without recording an attempt.
 *
 * Called before the password is even checked, so a locked-out client cannot
 * keep the Worker doing bcrypt work for it.
 *
 * @param db D1 binding.
 * @param key Throttle key.
 * @return Lock state.
 */
export async function isLoginLocked(db: D1Database, key: string): Promise<ThrottleState> {
  if (!key) return UNLOCKED;

  const row = await db
    .prepare('SELECT count, window_start, locked_until FROM login_attempts WHERE attempt_key = ?')
    .bind(key)
    .first<AttemptRow>();
  if (!row) return UNLOCKED;

  const now = Date.now();
  const lockedUntil = toInt(row.locked_until, 0);
  if (lockedUntil > now) return { locked: true, retryAfterMs: lockedUntil - now };
  return UNLOCKED;
}
