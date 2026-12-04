import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import type { DbData, DbMutation } from '../../lib/api';

type Direction = 'undo' | 'redo';
type Entry = { id: string; requestId?: string };

type History = {
  sourceKey: string | undefined;
  active: boolean;
  queue: Promise<unknown>;
  pending: number;
  deferred: number;
  undo: Entry[];
  redo: Entry[];
  seen: Set<string>;
};

const emptyFlags = { canUndo: false, canRedo: false, busy: false };

/** Keeps server-acknowledged operations for one mounted database and actor. */
export function useDatabaseRowHistory(
  sourceKey: string | undefined,
  mutate: (action: DbMutation) => Promise<DbData>,
  { serializeWrites = true }: { serializeWrites?: boolean } = {},
) {
  const history = useMemo<History>(() => ({
    sourceKey,
    active: false,
    queue: Promise.resolve(),
    pending: 0,
    deferred: 0,
    undo: [],
    redo: [],
    seen: new Set(),
  }), [sourceKey]);
  const [snapshot, setSnapshot] = useState<{ history: History; flags: typeof emptyFlags }>();

  useLayoutEffect(() => {
    history.active = true;
    return () => { history.active = false; };
  }, [history]);

  const publish = useCallback(() => {
    if (!history.active) return;
    setSnapshot({ history, flags: {
      canUndo: history.undo.length > 0,
      canRedo: history.redo.length > 0,
      busy: history.pending > 0,
    } });
  }, [history]);

  const schedule = useCallback(<Result,>(operation: () => Promise<Result>): Promise<Result> => {
    history.pending += 1;
    publish();
    const next = history.queue.then(operation).finally(() => {
      history.pending -= 1;
      publish();
    });
    history.queue = next.catch(() => undefined);
    return next;
  }, [history, publish]);

  const record = useCallback((action: DbMutation): Promise<DbData> => {
    if (!history.sourceKey || (action.type !== 'row.update' && action.type !== 'row.bulkUpdate' && action.type !== 'row.paste')) {
      return mutate(action);
    }
    const historyId = action.historyId ?? (action.type === 'row.paste' ? action.requestId : crypto.randomUUID());
    const send = async () => {
      if (!history.active) throw new DOMException('Database changed', 'AbortError');
      return mutate({ ...action, historyId });
    };
    // The full database already orders accepted writes in its transport queue. Send to that
    // queue immediately unless this edit needs to follow a reversal we have yet to dispatch.
    const canSend = !history.deferred && (!serializeWrites || !history.pending);
    const sent = canSend ? send() : undefined;
    if (!sent) history.deferred += 1;
    void sent?.catch(() => {});
    return schedule(async () => {
      const inFlight = sent ?? send();
      if (!sent) history.deferred -= 1;
      const data = await inFlight;
      const acknowledgment = data.rowHistory;
      if (history.active && acknowledgment?.id === historyId && acknowledgment.state === 'applied'
        && acknowledgment.changed && !history.seen.has(historyId)) {
        history.seen.add(historyId);
        history.undo.push({ id: historyId });
        history.redo.length = 0;
      }
      return data;
    });
  }, [history, mutate, schedule, serializeWrites]);

  const run = useCallback((direction: Direction): Promise<DbData | undefined> => {
    if (!history.sourceKey || !history.active) return Promise.resolve(undefined);
    history.deferred += 1;
    return schedule(async () => {
      try {
        if (!history.active) return undefined;
        const stack = history[direction];
        const entry = stack.at(-1);
        if (!entry) return undefined;
        const requestId = entry.requestId ??= crypto.randomUUID();
        const data = await mutate({ type: 'row.history', historyId: entry.id, direction, requestId });
        if (!history.active) return data;
        const acknowledgment = data.rowHistory;
        if (acknowledgment?.id !== entry.id || acknowledgment.state !== (direction === 'undo' ? 'undone' : 'applied')) {
          throw new Error('Database history response did not match the request');
        }
        stack.pop();
        const opposite = direction === 'undo' ? 'redo' : 'undo';
        history[opposite].push({ id: entry.id });
        return data;
      } finally {
        history.deferred -= 1;
      }
    });
  }, [history, mutate, schedule]);

  const flags = snapshot?.history === history ? snapshot.flags : emptyFlags;
  return { record, run, ...flags };
}
