import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type UIEvent } from 'react';

const WEEKS_PER_MONTH_WINDOW = 6;
const MAX_WEEKS = 30;
const EDGE_GAP = 180;

export function shiftCalendarDays(day: Date, offset: number) {
  const shifted = new Date(day);
  shifted.setDate(shifted.getDate() + offset);
  return shifted;
}

export function calendarWeekStart(day: Date, weekStartsOn: number) {
  const midnight = new Date(day.getFullYear(), day.getMonth(), day.getDate());
  return shiftCalendarDays(midnight, -((midnight.getDay() - weekStartsOn + 7) % 7));
}

const firstOfMonth = (day: Date) => new Date(day.getFullYear(), day.getMonth(), 1);
const weekDate = (key: string) => new Date(`${key}T00:00:00`);

export function useCalendarMonthScroll(enabled: boolean, anchor: Date, weekStartsOn: number, viewId: string) {
  const navigation = useMemo(() => {
    const month = firstOfMonth(anchor);
    return { month, first: calendarWeekStart(month, weekStartsOn) };
  }, [enabled, anchor, weekStartsOn, viewId]);
  type Navigation = typeof navigation;
  const [range, setRange] = useState<{ navigation: Navigation; firstWeek: number; weekCount: number }>();
  const [heading, setHeading] = useState<{ navigation: Navigation; month: Date }>();
  const scroll = useRef<HTMLDivElement>(null);
  const pending = useRef<{ week: string; offset: number; wheelOffset: number }>(undefined);
  const interactive = useRef(false);
  const lastScroll = useRef(0);
  const firstWeek = range?.navigation === navigation ? range.firstWeek : 0;
  const weekCount = range?.navigation === navigation ? range.weekCount : WEEKS_PER_MONTH_WINDOW;
  const month = heading?.navigation === navigation ? heading.month : navigation.month;

  const setVisibleMonth = (week: string) => {
    const top = weekDate(week);
    // A week crossing months belongs to the month containing its midpoint.
    const next = top.getTime() === navigation.first.getTime() ? navigation.month : firstOfMonth(shiftCalendarDays(top, 3));
    setHeading((current) => current?.navigation === navigation && current.month.getTime() === next.getTime()
      ? current : { navigation, month: next });
  };
  const topOfWeeks = (element: HTMLDivElement) =>
    element.querySelector(':scope > .qdb-calendar-week')?.getBoundingClientRect().bottom ??
    element.getBoundingClientRect().top;
  const visibleWeek = (element: HTMLDivElement) => {
    const top = topOfWeeks(element);
    return [...element.querySelectorAll<HTMLElement>('[data-calendar-week]')]
      .find((row) => row.getBoundingClientRect().bottom > top + 1);
  };
  const extend = (element: HTMLDivElement, direction: -1 | 1, wheelOffset = 0) => {
    if (pending.current) return;
    const row = visibleWeek(element);
    const week = row?.dataset.calendarWeek;
    if (!week || !row) return;
    // The same week may move when rows are prepended or trimmed.
    pending.current = { week, offset: row.getBoundingClientRect().top - topOfWeeks(element), wheelOffset };
    setRange({
      navigation,
      firstWeek: direction < 0 ? firstWeek - WEEKS_PER_MONTH_WINDOW : firstWeek + Math.max(0, weekCount + WEEKS_PER_MONTH_WINDOW - MAX_WEEKS),
      weekCount: Math.min(MAX_WEEKS, weekCount + WEEKS_PER_MONTH_WINDOW),
    });
  };

  useLayoutEffect(() => {
    interactive.current = false;
    pending.current = undefined;
    lastScroll.current = 0;
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [navigation]);

  useLayoutEffect(() => {
    const element = scroll.current;
    const restore = pending.current;
    if (!element || !restore) return;
    pending.current = undefined;
    const row = element.querySelector<HTMLElement>(`[data-calendar-week="${restore.week}"]`);
    if (row) {
      element.scrollTop += row.getBoundingClientRect().top - topOfWeeks(element) - restore.offset + restore.wheelOffset;
      lastScroll.current = element.scrollTop;
      const week = visibleWeek(element)?.dataset.calendarWeek;
      if (week) setVisibleMonth(week);
    }
  }, [firstWeek, weekCount]);

  const activate = () => {
    if (interactive.current) return;
    interactive.current = true;
    lastScroll.current = scroll.current?.scrollTop ?? 0;
  };
  const atEdge = (element: HTMLDivElement, direction: -1 | 1, threshold: number) =>
    direction < 0 ? element.scrollTop <= threshold : element.scrollHeight - element.clientHeight - element.scrollTop <= threshold;
  const handleWheel = useEffectEvent((event: WheelEvent) => {
    const element = scroll.current;
    if (!element || !event.deltaY || Math.abs(event.deltaY) < Math.abs(event.deltaX) || event.ctrlKey) return;
    activate();
    const direction = event.deltaY < 0 ? -1 : 1;
    if (!atEdge(element, direction, 1)) return;
    event.preventDefault();
    const scale = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientHeight : 1;
    extend(element, direction, direction * Math.min(Math.abs(event.deltaY) * scale, element.clientHeight));
  });

  useEffect(() => {
    const element = scroll.current;
    if (!enabled || !element) return;
    const wheel = (event: WheelEvent) => handleWheel(event);
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [enabled, navigation]);

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    if (!enabled || !interactive.current || pending.current) return;
    const element = event.currentTarget;
    const offset = element.scrollTop - lastScroll.current;
    lastScroll.current = element.scrollTop;
    const week = visibleWeek(element)?.dataset.calendarWeek;
    if (week) setVisibleMonth(week);
    if (offset !== 0 && atEdge(element, offset < 0 ? -1 : 1, EDGE_GAP))
      extend(element, offset < 0 ? -1 : 1);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!enabled || event.target !== event.currentTarget) return;
    const direction = ['ArrowUp', 'PageUp', 'Home'].includes(event.key) ? -1 :
      ['ArrowDown', 'PageDown', 'End'].includes(event.key) ? 1 : 0;
    if (!direction) return;
    activate();
    const element = event.currentTarget;
    if (!atEdge(element, direction, 1)) return;
    event.preventDefault();
    extend(element, direction, direction * (event.key.startsWith('Arrow') ? 40 : element.clientHeight));
  };

  return {
    scroll, month, firstDay: shiftCalendarDays(navigation.first, firstWeek * 7), dayCount: weekCount * 7,
    onScroll, onKeyDown, activate,
  };
}
