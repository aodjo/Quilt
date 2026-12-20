export function positionPropertyPopover(panel: HTMLElement, trigger: HTMLElement, maxHeight = 304) {
  const anchor = trigger.getBoundingClientRect();
  const below = innerHeight - anchor.bottom;
  const above = anchor.top;
  const openBelow = below >= 190 || below >= above;
  panel.style.setProperty('--qdb-popover-anchor', `${anchor.left}px`);
  panel.style.top = openBelow ? `${anchor.bottom + 6}px` : 'auto';
  panel.style.bottom = openBelow ? 'auto' : `${innerHeight - anchor.top + 6}px`;
  panel.style.maxHeight = `${Math.min(maxHeight, (openBelow ? below : above) - 14)}px`;
}
