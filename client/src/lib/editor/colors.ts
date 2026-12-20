/**
 * Color constants for text and background styling.
 *
 * Provides color options for the format toolbar and color maps
 * for rendering styled content in both light and dark themes.
 */

/** Available text color options with display labels. */
export const TEXT_COLORS = [
  { value: 'default', labelKey: 'color.text.default' },
  { value: 'gray', labelKey: 'color.gray' },
  { value: 'brown', labelKey: 'color.brown' },
  { value: 'orange', labelKey: 'color.orange' },
  { value: 'yellow', labelKey: 'color.yellow' },
  { value: 'green', labelKey: 'color.green' },
  { value: 'blue', labelKey: 'color.blue' },
  { value: 'purple', labelKey: 'color.purple' },
  { value: 'pink', labelKey: 'color.pink' },
  { value: 'red', labelKey: 'color.red' },
];

/** Available background color options with display labels. */
export const BG_COLORS = [
  { value: 'default', labelKey: 'color.bg.default' },
  { value: 'gray', labelKey: 'color.gray' },
  { value: 'brown', labelKey: 'color.brown' },
  { value: 'orange', labelKey: 'color.orange' },
  { value: 'yellow', labelKey: 'color.yellow' },
  { value: 'green', labelKey: 'color.green' },
  { value: 'blue', labelKey: 'color.blue' },
  { value: 'purple', labelKey: 'color.purple' },
  { value: 'pink', labelKey: 'color.pink' },
];

/** Maps color names to CSS color values for text. */
export const COLOR_MAP: Record<string, string> = {
  default: 'currentColor',
  gray: '#9b9a97',
  brown: '#64473a',
  orange: '#d9730d',
  yellow: '#dfab01',
  green: '#0f7b6c',
  blue: '#0b6e99',
  purple: '#6940a5',
  pink: '#ad1a72',
  red: '#e03e3e',
};

/**
 * Maps color names to CSS background colors for light theme.
 *
 * Uses semi-transparent colors for subtle highlighting.
 */
export const BG_COLOR_MAP: Record<string, string> = {
  default: 'transparent',
  gray: 'rgba(160, 160, 160, 0.4)',
  brown: 'rgba(180, 130, 80, 0.4)',
  orange: 'rgba(255, 180, 100, 0.5)',
  yellow: 'rgba(255, 235, 60, 0.5)',
  green: 'rgba(100, 200, 130, 0.45)',
  blue: 'rgba(100, 180, 255, 0.45)',
  purple: 'rgba(180, 130, 220, 0.45)',
  pink: 'rgba(255, 130, 180, 0.45)',
};

/**
 * Maps color names to CSS background colors for dark theme.
 *
 * Uses more saturated colors for better visibility on dark backgrounds.
 */
export const BG_COLOR_MAP_DARK: Record<string, string> = {
  default: 'transparent',
  gray: 'rgba(140, 140, 140, 0.5)',
  brown: 'rgba(160, 110, 60, 0.55)',
  orange: 'rgba(220, 140, 50, 0.55)',
  yellow: 'rgba(200, 180, 40, 0.55)',
  green: 'rgba(60, 160, 100, 0.55)',
  blue: 'rgba(70, 140, 220, 0.55)',
  purple: 'rgba(150, 100, 200, 0.55)',
  pink: 'rgba(220, 100, 150, 0.55)',
};

// Shared by the text toolbar and the block menu. Only reuse palette entries.
let recentColor: { kind: 'textColor' | 'backgroundColor'; name: string } | undefined;

export function rememberColor(kind: 'textColor' | 'backgroundColor', name: string) {
  if (name !== 'default') recentColor = { kind, name };
}

export function lastColorStyle() {
  if (!recentColor) return;
  if (recentColor.kind === 'textColor') return { textColor: COLOR_MAP[recentColor.name] };
  const dark = document.documentElement.dataset.theme === 'dark' || document.body.dataset.theme === 'dark';
  return { backgroundColor: (dark ? BG_COLOR_MAP_DARK : BG_COLOR_MAP)[recentColor.name] };
}
