import { useRef, type PointerEvent } from 'react';

export function DashboardResizeHandle({ axis, name, value, min, max, step, unitsPerPixel, onChange }: {
  axis: 'x' | 'y';
  name: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unitsPerPixel: (handle: HTMLElement) => number;
  onChange: (value: number) => void;
}) {
  const resize = useRef<{ id: number; coordinate: number; value: number; unitsPerPixel: number } | undefined>(undefined);
  const coordinate = (event: PointerEvent<HTMLDivElement>) => axis === 'x' ? event.clientX : event.clientY;
  const apply = (next: number) => onChange(Math.min(max, Math.max(min, Math.round(next))));
  const update = (event: PointerEvent<HTMLDivElement>) => {
    const current = resize.current;
    if (current?.id === event.pointerId)
      apply(current.value + (coordinate(event) - current.coordinate) * current.unitsPerPixel);
  };
  const finish = (handle: HTMLDivElement, pointerId: number, restore: boolean) => {
    const current = resize.current;
    if (!current || current.id !== pointerId) return;
    resize.current = undefined;
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
    if (restore) apply(current.value);
  };
  return <div className={`qdb-dashboard-resize qdb-dashboard-resize-${axis}`} tabIndex={0} role="separator"
    data-dashboard-resize={axis} aria-label={name} aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={value}
    onPointerDown={(event) => {
      if (!event.isPrimary || event.button !== 0) return;
      const handle = event.currentTarget;
      const scale = unitsPerPixel(handle);
      if (!Number.isFinite(scale) || !scale) return;
      event.preventDefault();
      resize.current = { id: event.pointerId, coordinate: coordinate(event), value, unitsPerPixel: scale };
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
    }}
    onPointerMove={update}
    onPointerUp={(event) => { update(event); finish(event.currentTarget, event.pointerId, false); }}
    onPointerCancel={(event) => finish(event.currentTarget, event.pointerId, true)}
    onLostPointerCapture={(event) => finish(event.currentTarget, event.pointerId, true)}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && resize.current) {
        event.preventDefault();
        event.stopPropagation();
        finish(event.currentTarget, resize.current.id, true);
        return;
      }
      const [decrease, increase] = axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
      if (![decrease, increase, 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      apply(event.key === 'Home' ? min : event.key === 'End' ? max : value + (event.key === decrease ? -step : step));
    }} />;
}
