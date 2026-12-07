import { useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';

interface Schedule {
  label: string;
  first: number;
  last: number;
  center: number;
  preview: (time: number) => CSSProperties;
  save: (time: number) => void;
}

interface Props {
  documentDrop?: boolean;
  schedule?: Schedule;
  children: ReactNode;
}

export function TimelineTrack({ documentDrop, schedule, children }: Props) {
  const [previewTime, setPreviewTime] = useState<number>();
  const pointer = useRef<{ id: number; time: number }>(null);
  const available = documentDrop ? undefined : schedule;
  const pointerTime = (event: PointerEvent<HTMLDivElement>, window: Schedule) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (!width) return window.center;
    const fraction = Math.max(0, Math.min(1, (event.clientX - left) / width));
    return window.first + fraction * (window.last - window.first);
  };
  const clearPointer = (event: PointerEvent<HTMLDivElement>) => {
    if (pointer.current?.id !== event.pointerId) return;
    pointer.current = null;
    setPreviewTime(undefined);
  };
  const saveAtFocus = () => {
    if (!available || pointer.current) return;
    available.save(previewTime ?? available.center);
    setPreviewTime(undefined);
  };

  return <div className="qdb-timeline-track" data-document-drop={documentDrop || undefined}
    data-schedulable={!!available || undefined}
    role={available ? 'button' : undefined} tabIndex={available ? 0 : undefined} aria-label={available?.label}
    onPointerDown={available ? (event) => {
      if (event.button !== 0 || pointer.current) return;
      const time = pointerTime(event, available);
      pointer.current = { id: event.pointerId, time };
      setPreviewTime(time);
      event.currentTarget.setPointerCapture(event.pointerId);
    } : undefined}
    onPointerMove={available ? (event) => {
      if (!pointer.current && !event.buttons) setPreviewTime(pointerTime(event, available));
    } : undefined}
    onPointerUp={available ? (event) => {
      const current = pointer.current;
      if (current?.id !== event.pointerId) return;
      clearPointer(event);
      available.save(current.time);
    } : undefined}
    onPointerLeave={available ? () => { if (!pointer.current) setPreviewTime(undefined); } : undefined}
    onPointerCancel={clearPointer}
    onLostPointerCapture={clearPointer}
    onFocus={available ? (event) => {
      if (event.currentTarget.matches(':focus-visible')) setPreviewTime(available.center);
    } : undefined}
    onBlur={available ? () => { if (!pointer.current) setPreviewTime(undefined); } : undefined}
    onClick={available ? (event) => { if (event.detail === 0) saveAtFocus(); } : undefined}
    onKeyDown={available ? (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      if (!event.repeat) saveAtFocus();
    } : undefined}>
    {available && previewTime !== undefined && <span className="qdb-timeline-schedule-preview"
      style={available.preview(previewTime)} aria-hidden="true" />}
    {children}
  </div>;
}
