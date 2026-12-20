import { useLayoutEffect, type RefObject } from 'react';
import type { DbRow } from '../../lib/api';

interface DatabasePeekSection {
  id: string;
  rows: readonly DbRow[];
}

export interface DatabasePeekOrder {
  sections: readonly DatabasePeekSection[];
  preferredSection?: RefObject<string | undefined>;
}

export function useDatabasePeekOrder(ref: RefObject<DatabasePeekOrder | undefined> | undefined, order: DatabasePeekOrder) {
  useLayoutEffect(() => {
    if (!ref) return;
    ref.current = order;
    return () => {
      if (ref.current === order) ref.current = undefined;
    };
  }, [ref, order]);
}
