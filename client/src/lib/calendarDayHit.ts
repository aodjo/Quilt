export function calendarCellAtPoint(element: Element, clientX: number, clientY: number) {
  const calendar = element.closest('.qdb-calendar');
  if (!calendar) return undefined;
  return document.elementsFromPoint(clientX, clientY).find((hit): hit is HTMLElement =>
    hit instanceof HTMLElement && hit.matches('.qdb-day[data-calendar-date]') &&
    hit.closest('.qdb-calendar') === calendar);
}

export function calendarDayAtPoint(element: Element, clientX: number, clientY: number) {
  return calendarCellAtPoint(element, clientX, clientY)?.dataset.calendarDate;
}
