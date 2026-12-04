import { useRef, useState, type MouseEvent, type PointerEvent, type RefObject } from 'react';

export type DependencyChange = (
  predecessorId: string,
  successorId: string,
  enabled: boolean,
) => Promise<unknown>;

export interface DependencyPoint {
  x: number;
  y: number;
}

interface DependencyPlacement {
  rowId: string;
  placementId: string;
}

export interface ConnectionDraft {
  predecessor: DependencyPlacement;
  successor?: DependencyPlacement;
  pointer?: DependencyPoint;
}

interface ConnectionGesture extends DependencyPoint {
  id: number;
  moved: boolean;
}

export function useTimelineDependencies(
  chart: RefObject<HTMLDivElement | null>,
  change: DependencyChange | undefined,
  saveFailed: string,
) {
  const [draft, setDraft] = useState<ConnectionDraft>();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const gesture = useRef<ConnectionGesture>(null);
  const skipClick = useRef(false);
  const pending = useRef(false);

  const cancel = () => {
    gesture.current = null;
    setDraft(undefined);
  };

  const submit = async (predecessorId: string, successorId: string, enabled: boolean) => {
    if (!change || pending.current || predecessorId === successorId) return;
    cancel();
    pending.current = true;
    setSaving(true);
    setError('');
    try {
      await change(predecessorId, successorId, enabled);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : saveFailed);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const targetAt = (clientX: number, clientY: number) => {
    const entry = document.elementFromPoint(clientX, clientY)?.closest('.qdb-timeline-entry');
    if (!entry || !chart.current?.contains(entry)) return;
    const bar = entry.querySelector<HTMLElement>('.qdb-timeline-bar');
    const rowId = bar?.dataset.rowId;
    const placementId = bar?.dataset.placementId;
    if (rowId && placementId) return { rowId, placementId };
  };

  const finish = (predecessorId: string, successorId: string | undefined) => {
    if (!successorId || predecessorId === successorId) return;
    void submit(predecessorId, successorId, true);
  };

  const sourceEvents = (predecessor: DependencyPlacement) => ({
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0 || !event.isPrimary) return;
      skipClick.current = false;
      gesture.current = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        moved: false,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
      const active = gesture.current;
      if (!active || active.id !== event.pointerId || !chart.current) return;
      const { clientX, clientY } = event;
      if (!active.moved && Math.hypot(clientX - active.x, clientY - active.y) < 4) return;
      active.moved = true;
      const bounds = chart.current.getBoundingClientRect();
      const successor = targetAt(clientX, clientY);
      setDraft({
        predecessor,
        successor: successor?.rowId !== predecessor.rowId ? successor : undefined,
        pointer: { x: clientX - bounds.left, y: clientY - bounds.top },
      });
    },
    onPointerUp: (event: PointerEvent<HTMLButtonElement>) => {
      const active = gesture.current;
      if (!active || active.id !== event.pointerId) return;
      gesture.current = null;
      if (!active.moved) return;
      skipClick.current = true;
      cancel();
      finish(predecessor.rowId, targetAt(event.clientX, event.clientY)?.rowId);
    },
    onLostPointerCapture: (event: PointerEvent<HTMLButtonElement>) => {
      if (gesture.current?.id === event.pointerId) cancel();
    },
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      const ignore = skipClick.current && event.detail !== 0;
      skipClick.current = false;
      if (ignore) return;
      setError('');
      setDraft((current) =>
        current?.predecessor.placementId === predecessor.placementId ? undefined : { predecessor },
      );
    },
  });

  return {
    draft: change ? draft : undefined,
    error,
    saving,
    sourceEvents,
    finish,
    cancel,
    remove: (predecessorId: string, successorId: string) =>
      void submit(predecessorId, successorId, false),
  };
}
