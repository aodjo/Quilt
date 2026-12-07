import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { isDatabaseTableRowOrderMutation } from '../../../../worker/src/lib/database-types';
import type { DatabaseHistoryDirection } from '../../lib/databaseActionHistory';
import { notifyDatabaseRowPlacement } from '../../lib/databaseRowPlacement';
import { mutateDatabase, type DbData, type DbMutation } from '../../lib/api';
import { useDatabaseActionHistory, useDatabaseActionHistoryState, useDatabaseHistoryScope } from './useDatabaseActionHistory';

/** Records acknowledged cell mutations while keeping the surface's write ordering. */
export function useDatabaseRowHistory(
  sourceKey: string | undefined,
  mutate: (action: DbMutation) => Promise<DbData>,
  { databaseId, workspaceId, serializeWrites = true }: {
    databaseId?: string; workspaceId: string | null; serializeWrites?: boolean;
  },
) {
  const history = useDatabaseActionHistory();
  const flags = useDatabaseActionHistoryState(history);
  const scope = useDatabaseHistoryScope();
  const sender = useRef(mutate);
  useLayoutEffect(() => { sender.current = mutate; }, [mutate]);
  const session = useMemo(() => ({ active: false, queue: Promise.resolve(), pending: 0, seen: new Set<string>() }), [sourceKey]);
  useLayoutEffect(() => {
    session.active = true;
    return () => { session.active = false; };
  }, [session]);

  const record = useCallback((action: DbMutation): Promise<DbData> => {
    if (!sourceKey || !databaseId) return sender.current(action);
    const barrier = history.writeBarrier();
    if (action.type !== 'row.update' && action.type !== 'row.bulkUpdate' && action.type !== 'row.paste' &&
        !(isDatabaseTableRowOrderMutation(action) && action.historyId !== undefined)) {
      const write = barrier ? barrier.then(() => {
        if (!session.active) throw new DOMException('Database changed', 'AbortError');
        return sender.current(action);
      }) : sender.current(action);
      history.trackWrite(write);
      return write;
    }
    const id = action.historyId ?? (action.type === 'row.paste' ? action.requestId : crypto.randomUUID());
    const send = () => {
      if (!session.active) throw new DOMException('Database changed', 'AbortError');
      return sender.current({ ...action, historyId: id });
    };
    // Full database writes already share a transport queue. Linked views order writes here.
    const sent = !barrier && (!serializeWrites || !session.pending) ? send() : undefined;
    void sent?.catch(() => {});
    session.pending++;
    const write = session.queue.then(async () => {
      await barrier;
      const data = await (sent ?? send());
      const ack = data.rowHistory;
      if (session.active && ack?.id === id && ack.state === 'applied' && ack.changed && !session.seen.has(id)) {
        session.seen.add(id);
        let requestId: string | undefined;
        history.record(scope, {
          id: `${databaseId}:${id}`,
          apply: async (direction) => {
            requestId ??= crypto.randomUUID();
            const action: DbMutation = { type: 'row.history', historyId: id, direction, requestId };
            const next = await (session.active ? sender.current(action) : mutateDatabase(databaseId, action, workspaceId));
            const ack = next.rowHistory;
            if (ack?.id !== id || ack.state !== (direction === 'undo' ? 'undone' : 'applied'))
              throw new Error('Database history response did not match the request');
            requestId = undefined;
            if (workspaceId) notifyDatabaseRowPlacement(workspaceId, [databaseId]);
          },
        });
      }
      return data;
    }).finally(() => { session.pending--; });
    session.queue = write.then(() => {}, () => {});
    history.trackWrite(write);
    return write;
  }, [history, scope, databaseId, workspaceId, serializeWrites, session, sourceKey]);

  const run = (direction: DatabaseHistoryDirection) => sourceKey ? history.run(direction) : Promise.resolve(false);
  return { record, run, ...flags };
}
