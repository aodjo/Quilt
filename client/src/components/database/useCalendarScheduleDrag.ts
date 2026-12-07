import { useRef, useState, type DragEvent } from 'react';

const calendarRowDrag = 'application/x-quilt-calendar-row';

export interface CalendarEventSource { day: string; value: string }
type CalendarRowSource = { scope: string; rowId: string; scheduled?: CalendarEventSource };

export function useCalendarScheduleDrag() {
  const source = useRef<CalendarRowSource>(undefined);
  const [highlight, setHighlight] = useState<{ scope: string; day: string }>();

  const clear = () => {
    source.current = undefined;
    setHighlight(undefined);
  };

  return {
    start: (event: DragEvent<HTMLButtonElement>, scope: string, rowId: string, scheduled?: CalendarEventSource) => {
      source.current = { scope, rowId, scheduled };
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(calendarRowDrag, rowId);
    },
    clear,
    isHighlighted: (scope: string, day: string) => highlight?.scope === scope && highlight.day === day,
    leave: (event: DragEvent<HTMLDivElement>, scope: string, day?: string) => {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      setHighlight((current) => current?.scope === scope && (day === undefined || current.day === day) ? undefined : current);
    },
    receive: (event: DragEvent<HTMLDivElement>, scope: string, day: string, place: (selectedId: string, scheduled?: CalendarEventSource) => void) => {
      const active = source.current;
      if (!active || active.scope !== scope || !event.dataTransfer.types.includes(calendarRowDrag)) return false;
      event.preventDefault();
      event.stopPropagation();
      if (active.scheduled?.day === day) {
        event.dataTransfer.dropEffect = 'none';
        setHighlight(undefined);
        if (event.type === 'drop') clear();
        return true;
      }
      event.dataTransfer.dropEffect = 'move';
      if (event.type === 'dragover') setHighlight((current) => current?.scope === scope && current.day === day ? current : { scope, day });
      else {
        const selectedId = event.dataTransfer.getData(calendarRowDrag);
        clear();
        if (selectedId === active.rowId) place(selectedId, active.scheduled);
      }
      return true;
    },
  };
}
