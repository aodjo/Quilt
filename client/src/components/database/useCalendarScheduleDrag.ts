import { useRef, useState, type DragEvent } from 'react';

const calendarUnscheduledDrag = 'application/x-quilt-calendar-unscheduled';

export function useCalendarScheduleDrag() {
  const source = useRef<{ scope: string; rowId: string }>(undefined);
  const [highlight, setHighlight] = useState<{ scope: string; day: string }>();

  const clear = () => {
    source.current = undefined;
    setHighlight(undefined);
  };

  return {
    start: (event: DragEvent<HTMLButtonElement>, scope: string, rowId: string) => {
      source.current = { scope, rowId };
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(calendarUnscheduledDrag, rowId);
    },
    clear,
    isHighlighted: (scope: string, day: string) => highlight?.scope === scope && highlight.day === day,
    leave: (event: DragEvent<HTMLDivElement>, scope: string, day: string) => {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      setHighlight((current) => current?.scope === scope && current.day === day ? undefined : current);
    },
    receive: (event: DragEvent<HTMLDivElement>, scope: string, day: string, place: (selectedId: string) => void) => {
      const active = source.current;
      if (!active || active.scope !== scope || !event.dataTransfer.types.includes(calendarUnscheduledDrag)) return false;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      if (event.type === 'dragover') setHighlight((current) => current?.scope === scope && current.day === day ? current : { scope, day });
      else {
        const selectedId = event.dataTransfer.getData(calendarUnscheduledDrag);
        clear();
        if (selectedId === active.rowId) place(selectedId);
      }
      return true;
    },
  };
}
